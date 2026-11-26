import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { applyImportWrites, type ImportWrite } from "./registry-imports.js";
import { DaemonRequestError } from "./request-error.js";
import { removalDigest, removalSchema, type RemovalMember, type ToolkitRemoval } from "./toolkit-removal.js";
import { checkMembershipEdits, observeMembershipEdits } from "./toolkit-membership-observation.js";
import { MembershipRowsDigest } from "./toolkit-membership-digest.js";

export interface InstallationSource { rootId: string; toolkitRevision: string }
export interface ToolkitInstallation extends InstallationSource {
  id: string;
  installedAt: string;
  status: "active" | "removed" | "superseded";
  packageCount: number;
  addedCount: number;
}
export interface InstallationMember { id: string; digest: string; added: boolean; updated?: boolean }
export interface InstallationPageQuery { history?: boolean; limit?: number; cursor?: string }
export interface InstallationPage { items: ToolkitInstallation[]; nextCursor?: string }
export const installationIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

const projection = "id, root_id AS rootId, revision AS toolkitRevision, installed_at AS installedAt, status, package_count AS packageCount, added_count AS addedCount";
const tracked = (db: DatabaseSync) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='toolkit_installations'").get());

export interface MembershipHeader extends InstallationSource { definitions: string; packageCount: number; addedCount: number; ownership: string | null }
export interface RecordedMember { id: string; digest: string; added: number; origin: string | null }

function hasOwnershipColumn(db: DatabaseSync): boolean {
  return !!db.prepare("SELECT 1 FROM pragma_table_info('toolkit_installations') WHERE name='ownership_digest'").get();
}

const ownershipRows = (id: string, source: InstallationSource, definitions: string) =>
  new MembershipRowsDigest([id, source.rootId, source.toolkitRevision, definitions]);

export function membershipCheck(id: string, header: MembershipHeader) {
  const definitions = new MembershipRowsDigest(), ownership = header.ownership === null ? undefined : ownershipRows(id, header, header.definitions);
  let count = 0, added = 0, hasRoot = false, valid = true;
  return {
    add(member: RecordedMember) {
      count++; added += member.added; hasRoot ||= member.id === header.rootId;
      valid &&= /^[a-f0-9]{64}$/.test(member.digest) && (member.origin === null || installationIdPattern.test(member.origin)) &&
        (member.added === 0 || (member.added === 1 && member.origin === id));
      definitions.add([member.id, member.digest]); ownership?.add([member.id, member.added, member.origin]);
    },
    problem(): string | undefined {
      if (!hasRoot || !valid || count !== header.packageCount || added !== header.addedCount || definitions.finish() !== header.definitions) {
        return "Incomplete toolkit installation membership: " + id;
      }
      if (ownership && ownership.finish() !== header.ownership) return "Toolkit installation ownership does not match its receipt: " + id;
    },
  };
}

function verifyMembership(id: string, header: MembershipHeader, members: Iterable<RecordedMember>): void {
  const check = membershipCheck(id, header);
  for (const item of members) check.add(item);
  const problem = check.problem();
  if (problem) throw new DaemonRequestError(503, problem, id);
}

export function membershipHeader(db: DatabaseSync, id: string) {
  if (!tracked(db)) return;
  const columns = new Set(db.prepare("SELECT name FROM pragma_table_info('toolkit_installations') WHERE name IN ('ownership_digest','membership_generation')").all().map(row => row.name));
  return db.prepare(`SELECT root_id AS rootId,revision AS toolkitRevision,definitions,status,package_count AS packageCount,added_count AS addedCount,
    ${columns.has("ownership_digest") ? "ownership_digest" : "NULL"} AS ownership,
    ${columns.has("membership_generation") ? "membership_generation" : "NULL"} AS generation
    FROM toolkit_installations WHERE id=?`).get(id) as unknown as MembershipHeader & { status: ToolkitInstallation["status"]; generation: string | null } | undefined;
}

export function membershipRows(db: DatabaseSync, id: string): Iterable<RecordedMember> {
  return db.prepare(`SELECT package_id AS id,digest,added,origin_id AS origin FROM toolkit_members
    WHERE installation_id=? ORDER BY package_id COLLATE BINARY`).iterate(id) as unknown as Iterable<RecordedMember>;
}

export function recordedMembership(db: DatabaseSync, id: string) {
  const header = membershipHeader(db, id);
  if (!header) throw new DaemonRequestError(503, "Missing recorded toolkit installation: " + id);
  const members = [...membershipRows(db, id)];
  verifyMembership(id, header, members);
  return { ...header, members };
}

function verifyRecordedMembership(db: DatabaseSync, id: string): void {
  const header = membershipHeader(db, id);
  if (!header) throw new DaemonRequestError(503, "Missing recorded toolkit installation: " + id);
  verifyMembership(id, header, membershipRows(db, id));
}

function ensureInstallationIndexes(db: DatabaseSync): void {
  db.exec(`CREATE INDEX IF NOT EXISTS toolkit_history_page ON toolkit_installations(installed_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS toolkit_active_page ON toolkit_installations(installed_at DESC,id DESC) WHERE status='active';
    CREATE INDEX IF NOT EXISTS toolkit_active_ids ON toolkit_installations(id) WHERE status='active';
    CREATE INDEX IF NOT EXISTS toolkit_receipt_member_order ON toolkit_members(installation_id,package_id COLLATE BINARY);
    CREATE INDEX IF NOT EXISTS toolkit_historical_origins ON toolkit_members(package_id,digest,installation_id) WHERE origin_id=installation_id`);
}

function ensureInstallations(db: DatabaseSync): void {
  if (!tracked(db)) db.exec(`
    CREATE TABLE toolkit_installations (
      id TEXT PRIMARY KEY, root_id TEXT NOT NULL, revision TEXT NOT NULL, definitions TEXT NOT NULL,
      installed_at TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','removed','superseded')),
      package_count INTEGER NOT NULL, added_count INTEGER NOT NULL, removal TEXT, ownership_digest TEXT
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
  else if (!hasOwnershipColumn(db)) db.exec("ALTER TABLE toolkit_installations ADD COLUMN ownership_digest TEXT");
  ensureInstallationIndexes(db);
}

export function installationSummaries(db: DatabaseSync, history: boolean): ToolkitInstallation[] {
  if (!tracked(db)) return [];
  return db.prepare("SELECT " + projection + " FROM toolkit_installations" +
    (history ? "" : " WHERE status='active'") + " ORDER BY installed_at DESC, id").all() as unknown as ToolkitInstallation[];
}

export function installationSummary(db: DatabaseSync, id: string): ToolkitInstallation | undefined {
  if (!tracked(db)) return undefined;
  return db.prepare("SELECT " + projection + " FROM toolkit_installations WHERE id=?").get(id) as unknown as ToolkitInstallation | undefined;
}

export function parseInstallationPage({ history = false, limit = 30, cursor }: InstallationPageQuery) {
  if (typeof history !== "boolean" || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new DaemonRequestError(400, "Expected a page size between 1 and 100 and a boolean history flag");
  const prefix = history ? "history." : "active.";
  if (cursor !== undefined && (typeof cursor !== "string" || !cursor.startsWith(prefix) || !installationIdPattern.test(cursor.slice(prefix.length)))) {
    throw new DaemonRequestError(400, "Invalid installation cursor for this history filter");
  }
  return { history, limit, prefix, afterId: cursor?.slice(prefix.length) };
}

export function installationPage(db: DatabaseSync, page: ReturnType<typeof parseInstallationPage>): InstallationPage {
  const where: string[] = [], params: (string | number)[] = [];
  if (!page.history) where.push("status='active'");
  if (page.afterId) {
    const anchor = installationSummary(db, page.afterId);
    if (!anchor) throw new DaemonRequestError(409, "Installation cursor is unavailable; refresh from the first page");
    where.push("(installed_at,id)<(?,?)");
    params.push(anchor.installedAt, anchor.id);
  } else if (!tracked(db)) return { items: [] };
  const sql = "SELECT " + projection + " FROM toolkit_installations" + (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY installed_at DESC,id DESC LIMIT ?";
  const items = db.prepare(sql).all(...params, page.limit + 1) as unknown as ToolkitInstallation[];
  if (items.length <= page.limit) return { items };
  items.pop();
  return { items, nextCursor: page.prefix + items[items.length - 1].id };
}

export function withdrawalHeader(db: DatabaseSync, id: string): { previous: ToolkitRemoval } | MembershipHeader {
  const row = tracked(db) && db.prepare(`SELECT root_id,revision,status,removal,definitions,package_count,added_count,
    ${hasOwnershipColumn(db) ? "ownership_digest" : "NULL"} AS ownership FROM toolkit_installations WHERE id=?`).get(id);
  if (!row) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
  if (row.status === "superseded") throw new DaemonRequestError(409, "Installation was superseded by a later import: " + id);
  if (row.status === "removed") {
    try {
      const previous = removalSchema.parse(JSON.parse(String(row.removal)));
      if (!previous.applied || previous.installationId !== id || previous.rootId !== row.root_id || previous.planRevision !== removalDigest(previous)) throw new Error();
      return { previous };
    } catch { throw new DaemonRequestError(503, "Cannot read the committed removal receipt for " + id); }
  }
  return { rootId: String(row.root_id), toolkitRevision: String(row.revision), definitions: String(row.definitions),
    packageCount: Number(row.package_count), addedCount: Number(row.added_count), ownership: row.ownership === null ? null : String(row.ownership) };
}

const nextMember = (seek: boolean) => `(SELECT peer.installation_id FROM toolkit_members peer
  WHERE peer.package_id=m.package_id AND peer.origin_id=m.origin_id AND peer.installation_id<>m.installation_id
    ${seek ? "AND peer.installation_id>=keys.live" : ""} ORDER BY peer.installation_id LIMIT 1)`;
const nextLive = (seek: boolean) => `(SELECT other.id FROM toolkit_installations other
  WHERE other.status='active' AND other.id<>m.installation_id ${seek ? "AND other.id>=keys.peer" : ""} ORDER BY other.id LIMIT 1)`;

// Find the first common ID in two ordered indexes. Seek across gaps in either list.
// For long interleaved runs, switch to a single ordered join instead of repeatedly seeking both trees.
const firstLiveMember = `WITH RECURSIVE keys(peer,live,turn) AS (
  SELECT ${nextMember(false)}, ${nextLive(false)}, 0
  UNION ALL
  SELECT CASE WHEN peer<live THEN ${nextMember(true)} ELSE peer END,
         CASE WHEN live<peer THEN ${nextLive(true)} ELSE live END,turn+1
  FROM keys WHERE peer<>live AND turn<8
)
SELECT CASE WHEN peer=live THEN peer WHEN turn=8 AND peer IS NOT NULL AND live IS NOT NULL THEN (
  SELECT other.id FROM toolkit_installations other CROSS JOIN toolkit_members candidate
  WHERE other.status='active' AND other.id<>m.installation_id AND other.id>=max(keys.peer,keys.live)
    AND other.id<=(SELECT edge.installation_id FROM toolkit_members edge WHERE edge.package_id=m.package_id
      AND edge.origin_id=m.origin_id AND edge.installation_id<>m.installation_id ORDER BY edge.installation_id DESC LIMIT 1)
    AND candidate.package_id=m.package_id AND candidate.origin_id=m.origin_id AND candidate.installation_id=other.id
  ORDER BY other.id LIMIT 1) END FROM keys WHERE peer=live OR peer IS NULL OR live IS NULL OR turn=8 LIMIT 1`;

export function removalState(db: DatabaseSync, id: string): { previous: ToolkitRemoval } | { rootId: string; toolkitRevision: string; members: RemovalMember[] } {
  const header = withdrawalHeader(db, id);
  if ("previous" in header) return header;
  checkMembershipEdits(db, id, true, peer => verifyRecordedMembership(db, peer));
  const members = db.prepare(`SELECT m.package_id AS id, m.digest, m.added, m.origin_id AS origin, o.installation_id AS currentOrigin,
    CASE WHEN m.origin_id=o.installation_id THEN (${firstLiveMember}) END AS sharedWith
    FROM toolkit_members m LEFT JOIN toolkit_origins o ON o.package_id=m.package_id WHERE m.installation_id=?
    ORDER BY m.package_id COLLATE BINARY`).all(id) as unknown as (RemovalMember & { added: number })[];
  verifyMembership(id, header, members);
  return { rootId: header.rootId, toolkitRevision: header.toolkitRevision, members };
}

export async function recordRemoval(db: DatabaseSync, result: ToolkitRemoval, signal?: AbortSignal): Promise<void> {
  ensureInstallationIndexes(db);
  await observeMembershipEdits(db, peer => verifyRecordedMembership(db, peer), signal);
  const changes = db.prepare("UPDATE toolkit_installations SET status='removed',removal=? WHERE id=? AND status='active'")
    .run(JSON.stringify(result), result.installationId).changes;
  if (changes !== 1) throw new DaemonRequestError(412, "Installation changed before removal");
}

export function activeInstallation(db: DatabaseSync, source: InstallationSource, definitions: string): string | undefined {
  if (!tracked(db)) return undefined;
  const active = db.prepare("SELECT id,root_id,definitions FROM toolkit_installations WHERE revision=? AND status='active'").get(source.toolkitRevision);
  if (!active) return;
  const id = String(active.id);
  checkMembershipEdits(db, id, false, peer => verifyRecordedMembership(db, peer));
  verifyRecordedMembership(db, id);
  if (active.root_id !== source.rootId || active.definitions !== definitions) throw new DaemonRequestError(409, "Toolkit revision has different package definitions");
  return id;
}

/** Save only identifiers, digests and ownership. Package rows and their receipt share the transaction. */
export async function recordInstallation(db: DatabaseSync, source: InstallationSource, definitions: string, members: InstallationMember[],
  writes: ImportWrite[], staleCatalog: boolean, signal?: AbortSignal): Promise<string> {
  ensureInstallations(db);
  await observeMembershipEdits(db, peer => verifyRecordedMembership(db, peer), signal);
  const active = activeInstallation(db, source, definitions);
  if (active && !writes.length) {
    // A conflicting INSERT OR IGNORE can leave a before-image identical to the verified row.
    db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=? AND package_id<>''").run(active);
    return active;
  }
  if (staleCatalog) throw new DaemonRequestError(412, "Package catalog changed since preview");
  if (active) db.prepare("UPDATE toolkit_installations SET status='superseded' WHERE id=?").run(active);
  const id = randomUUID();
  const installedAt = new Date().toISOString();
  await applyImportWrites(db, writes, signal);
  const member = db.prepare("INSERT INTO toolkit_members VALUES (?,?,?,?,(SELECT installation_id FROM toolkit_origins WHERE package_id=?)) RETURNING origin_id AS origin");
  const origin = db.prepare("INSERT INTO toolkit_origins VALUES (?,?)");
  const ownership = ownershipRows(id, source, definitions);
  let lastYield = performance.now();
  for (const item of [...members].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    if (performance.now() - lastYield >= 12) {
      await yieldToLoop();
      lastYield = performance.now();
      signal?.throwIfAborted();
    }
    if (item.added || item.updated) origin.run(item.id, id);
    const added = Number(item.added), row = member.get(id, item.id, item.digest, added, item.id);
    if (!row || (row.origin !== null && (typeof row.origin !== "string" || !installationIdPattern.test(row.origin)))) {
      throw new DaemonRequestError(503, "Invalid toolkit origin for " + item.id);
    }
    ownership.add([item.id, added, row.origin]);
  }
  // Only publish the header once its exact membership and ownership have been recorded.
  db.prepare("INSERT INTO toolkit_installations (id,root_id,revision,definitions,installed_at,status,package_count,added_count,ownership_digest) VALUES (?,?,?,?,?,'active',?,?,?)")
    .run(id, source.rootId, source.toolkitRevision, definitions, installedAt, members.length, members.filter(item => item.added).length,
      ownership.finish());
  return id;
}
