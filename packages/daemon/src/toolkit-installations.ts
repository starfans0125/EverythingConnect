import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { applyImportWrites, type ImportWrite } from "./registry-imports.js";
import { DaemonRequestError } from "./request-error.js";

export interface InstallationSource { rootId: string; toolkitRevision: string }
export interface ToolkitInstallation extends InstallationSource {
  id: string;
  installedAt: string;
  status: "active" | "removed" | "superseded";
  packageCount: number;
  addedCount: number;
}
export interface InstallationMember { id: string; digest: string; added: boolean }

const projection = "id, root_id AS rootId, revision AS toolkitRevision, installed_at AS installedAt, status, package_count AS packageCount, added_count AS addedCount";
const tracked = (db: DatabaseSync) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='toolkit_installations'").get());

function ensureInstallations(db: DatabaseSync): void {
  if (tracked(db)) return;
  db.exec(`
    CREATE TABLE toolkit_installations (
      id TEXT PRIMARY KEY, root_id TEXT NOT NULL, revision TEXT NOT NULL, definitions TEXT NOT NULL,
      installed_at TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','removed','superseded')),
      package_count INTEGER NOT NULL, added_count INTEGER NOT NULL, removal TEXT
    );
    CREATE UNIQUE INDEX active_toolkit_revision ON toolkit_installations(revision) WHERE status='active';
    CREATE TABLE toolkit_members (
      installation_id TEXT NOT NULL, package_id TEXT COLLATE NOCASE NOT NULL, digest TEXT NOT NULL,
      added INTEGER NOT NULL, origin_id TEXT, PRIMARY KEY(installation_id,package_id)
    ) WITHOUT ROWID;
    CREATE INDEX toolkit_member_owners ON toolkit_members(package_id,origin_id,installation_id);
    CREATE TABLE toolkit_origins (package_id TEXT COLLATE NOCASE PRIMARY KEY, installation_id TEXT NOT NULL) WITHOUT ROWID;
    CREATE TRIGGER toolkit_replace AFTER INSERT ON packages BEGIN DELETE FROM toolkit_origins WHERE package_id=NEW.id; END;
    CREATE TRIGGER toolkit_edit AFTER UPDATE ON packages BEGIN DELETE FROM toolkit_origins WHERE package_id IN (OLD.id,NEW.id); END;
    CREATE TRIGGER toolkit_delete AFTER DELETE ON packages BEGIN DELETE FROM toolkit_origins WHERE package_id=OLD.id; END;
    CREATE TRIGGER toolkit_created AFTER INSERT ON toolkit_installations BEGIN UPDATE catalog_revision SET generation=generation+1 WHERE id=1; END;
    CREATE TRIGGER toolkit_closed AFTER UPDATE ON toolkit_installations BEGIN UPDATE catalog_revision SET generation=generation+1 WHERE id=1; END;
  `);
}

export function installationSummaries(db: DatabaseSync, history: boolean): ToolkitInstallation[] {
  if (!tracked(db)) return [];
  return db.prepare("SELECT " + projection + " FROM toolkit_installations" +
    (history ? "" : " WHERE status='active'") + " ORDER BY installed_at DESC, id").all() as unknown as ToolkitInstallation[];
}

/** Save only identifiers, digests and ownership. Package rows and their receipt share the transaction. */
export async function recordInstallation(db: DatabaseSync, source: InstallationSource, definitions: string, members: InstallationMember[],
  writes: ImportWrite[], staleCatalog: boolean, signal?: AbortSignal): Promise<string> {
  ensureInstallations(db);
  const active = db.prepare("SELECT id,root_id,definitions FROM toolkit_installations WHERE revision=? AND status='active'").get(source.toolkitRevision);
  if (active && (active.root_id !== source.rootId || active.definitions !== definitions)) throw new DaemonRequestError(409, "Toolkit revision has different package definitions");
  if (active && !writes.length) return String(active.id);
  if (staleCatalog) throw new DaemonRequestError(412, "Package catalog changed since preview");
  if (active) db.prepare("UPDATE toolkit_installations SET status='superseded' WHERE id=?").run(active.id);
  const id = randomUUID();
  db.prepare("INSERT INTO toolkit_installations (id,root_id,revision,definitions,installed_at,status,package_count,added_count) VALUES (?,?,?,?,?,'active',?,?)")
    .run(id, source.rootId, source.toolkitRevision, definitions, new Date().toISOString(), members.length, writes.length);
  await applyImportWrites(db, writes, signal);
  const member = db.prepare("INSERT INTO toolkit_members VALUES (?,?,?,?,(SELECT installation_id FROM toolkit_origins WHERE package_id=?))");
  const origin = db.prepare("INSERT INTO toolkit_origins VALUES (?,?)");
  let lastYield = performance.now();
  for (const item of members) {
    if (performance.now() - lastYield >= 12) {
      await yieldToLoop();
      lastYield = performance.now();
      signal?.throwIfAborted();
    }
    if (item.added) origin.run(item.id, id);
    member.run(id, item.id, item.digest, Number(item.added), item.id);
  }
  return id;
}
