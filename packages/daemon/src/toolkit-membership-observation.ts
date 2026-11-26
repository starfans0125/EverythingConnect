import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { DaemonRequestError } from "./request-error.js";
import type { RecordedMember } from "./toolkit-installations.js";

const tracking = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='toolkit_member_edits'").get();
interface MemberBeforeEdit {
  id: string; digest: string | null; added: number | null; origin: string | null;
  currentId: string | null; currentDigest: string | null; currentAdded: number | null; currentOrigin: string | null;
}

export function observedMemberEdits(db: DatabaseSync, id: string): Iterable<MemberBeforeEdit> {
  if (!tracking(db)) return [];
  return db.prepare(`SELECT e.package_id AS id,e.digest,e.added,e.origin_id AS origin,
    m.package_id AS currentId,m.digest AS currentDigest,m.added AS currentAdded,m.origin_id AS currentOrigin
    FROM toolkit_member_edits e LEFT JOIN toolkit_members m ON m.installation_id=e.installation_id AND m.package_id=e.package_id
    WHERE e.installation_id=? ORDER BY e.package_id COLLATE BINARY`).iterate(id) as unknown as Iterable<MemberBeforeEdit>;
}

/** Merge unchanged members and the captured pre-edit rows in original receipt order. */
export function reconstructedMembers(db: DatabaseSync, id: string): Iterable<RecordedMember> {
  return db.prepare(`SELECT m.package_id COLLATE BINARY AS id,m.digest,m.added,m.origin_id AS origin FROM toolkit_members m
    WHERE m.installation_id=? AND NOT EXISTS(SELECT 1 FROM toolkit_member_edits e WHERE e.installation_id=m.installation_id AND e.package_id=m.package_id)
    UNION ALL
    SELECT e.package_id COLLATE BINARY AS id,e.digest,e.added,e.origin_id AS origin FROM toolkit_member_edits e
    WHERE e.installation_id=? AND e.package_id<>'' AND e.digest IS NOT NULL ORDER BY id`).iterate(id,id) as unknown as Iterable<RecordedMember>;
}
const active = (row: "OLD" | "NEW") => `EXISTS (SELECT 1 FROM toolkit_installations WHERE id=${row}.installation_id AND status='active')`;
const rememberOld = `INSERT OR IGNORE INTO toolkit_member_edits SELECT OLD.installation_id,OLD.package_id,OLD.digest,OLD.added,OLD.origin_id WHERE ${active("OLD")};`;
const rememberNew = `INSERT OR IGNORE INTO toolkit_member_edits SELECT NEW.installation_id,NEW.package_id,NULL,NULL,NULL WHERE ${active("NEW")}
  AND NOT EXISTS (SELECT 1 FROM toolkit_member_edits WHERE installation_id=NEW.installation_id AND package_id='');`;
const clearRestored = `DELETE FROM toolkit_member_edits WHERE installation_id=NEW.installation_id AND package_id=NEW.package_id
  AND package_id COLLATE BINARY=NEW.package_id AND digest=NEW.digest AND added=NEW.added AND origin_id IS NEW.origin_id;`;
const clearAbsent = `DELETE FROM toolkit_member_edits WHERE installation_id=OLD.installation_id AND package_id=OLD.package_id AND digest IS NULL
  AND NOT EXISTS (SELECT 1 FROM toolkit_members WHERE installation_id=OLD.installation_id AND package_id=OLD.package_id);`;

/** Preserve the first pre-edit value so a missing peer row cannot masquerade as an unclaimed package. */
export async function observeMembershipEdits(db: DatabaseSync, verify: (id: string) => void, signal?: AbortSignal): Promise<void> {
  if (!tracking(db)) db.exec(`
    CREATE TABLE toolkit_member_edits (
      installation_id TEXT NOT NULL, package_id TEXT COLLATE NOCASE NOT NULL, digest TEXT, added INTEGER, origin_id TEXT,
      PRIMARY KEY(installation_id,package_id)
    ) WITHOUT ROWID;
    CREATE INDEX toolkit_edits_by_package ON toolkit_member_edits(package_id,installation_id);
    INSERT INTO toolkit_member_edits SELECT id,'',NULL,NULL,NULL FROM toolkit_installations WHERE status='active';
    CREATE TRIGGER toolkit_observe_install AFTER INSERT ON toolkit_installations WHEN NEW.status='active'
      AND NOT EXISTS (SELECT 1 FROM toolkit_members WHERE installation_id=NEW.id)
      BEGIN INSERT OR IGNORE INTO toolkit_member_edits VALUES(NEW.id,'',NULL,NULL,NULL); END;
    CREATE TRIGGER toolkit_forget_closed_edits AFTER UPDATE OF status ON toolkit_installations WHEN NEW.status<>'active'
      BEGIN DELETE FROM toolkit_member_edits WHERE installation_id=NEW.id; END;
    CREATE TRIGGER toolkit_observe_member_insert AFTER INSERT ON toolkit_members WHEN ${active("NEW")} BEGIN ${rememberNew} ${clearRestored} END;
    CREATE TRIGGER toolkit_observe_member_update AFTER UPDATE ON toolkit_members BEGIN ${rememberOld} ${rememberNew} ${clearRestored} ${clearAbsent} END;
    CREATE TRIGGER toolkit_observe_member_delete AFTER DELETE ON toolkit_members BEGIN ${rememberOld} ${clearAbsent} END;
    CREATE TRIGGER toolkit_edit_seen AFTER INSERT ON toolkit_member_edits BEGIN UPDATE catalog_revision SET generation=generation+1 WHERE id=1; END;
    CREATE TRIGGER toolkit_edit_cleared AFTER DELETE ON toolkit_member_edits BEGIN UPDATE catalog_revision SET generation=generation+1 WHERE id=1; END;
  `);
  db.exec("CREATE INDEX IF NOT EXISTS toolkit_observed_member_order ON toolkit_member_edits(installation_id,package_id COLLATE BINARY)");
  // Legacy writers insert their header first. Check their completed membership before relying on indexed claims.
  const pending = db.prepare("SELECT installation_id FROM toolkit_member_edits WHERE package_id=''").all();
  if (!pending.length) return;
  const checked = db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=? AND package_id=''");
  let lastYield = performance.now();
  for (const row of pending) {
    if (performance.now() - lastYield >= 12) { await yieldToLoop(); lastYield = performance.now(); }
    signal?.throwIfAborted();
    try { verify(String(row.installation_id)); }
    catch (error) {
      if (error instanceof DaemonRequestError && error.status === 503) continue; // Keep the unknown scope visible until repaired.
      throw error;
    }
    checked.run(row.installation_id);
  }
}

export function checkMembershipEdits(db: DatabaseSync, id: string, includePeers: boolean, verify: (id: string) => void): void {
  if (!tracking(db)) {
    // Read-only access to an older database must resolve the live owners without migrating it.
    if (includePeers) for (const row of db.prepare("SELECT id FROM toolkit_installations WHERE status='active' AND id<>?").iterate(id)) verify(String(row.id));
    return;
  }
  if (!db.prepare("SELECT 1 FROM toolkit_member_edits LIMIT 1").get()) return;
  const own = db.prepare("SELECT package_id FROM toolkit_member_edits WHERE installation_id=? AND package_id<>'' LIMIT 1").get(id);
  if (own) throw new DaemonRequestError(503, "Toolkit installation ownership changed for " + own.package_id + " in " + id, id);
  if (!includePeers) return;
  for (const row of db.prepare("SELECT installation_id FROM toolkit_member_edits WHERE package_id='' AND installation_id<>?").iterate(id)) verify(String(row.installation_id));
  const affected = db.prepare(`SELECT edit.package_id,edit.installation_id FROM toolkit_members mine
    CROSS JOIN toolkit_member_edits edit ON edit.package_id=mine.package_id
    JOIN toolkit_origins current ON current.package_id=mine.package_id AND current.installation_id=mine.origin_id
    WHERE mine.installation_id=? AND edit.installation_id<>? LIMIT 1`).get(id, id);
  if (affected) throw new DaemonRequestError(503, "Cannot verify shared ownership of " + affected.package_id + " in installation " + affected.installation_id,
    String(affected.installation_id));
}
