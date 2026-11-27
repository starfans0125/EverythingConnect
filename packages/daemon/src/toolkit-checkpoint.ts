import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { storedDefinitionReader } from "./stored-definition.js";
import { parseJsonDocument, sha256Hex, validateConnectPackage, type ConnectPackage } from "@everything-connect/ir";
import { z } from "zod";
import { DaemonRequestError } from "./request-error.js";
import { recordedMembership } from "./toolkit-installations.js";

export const retainedPreviousSchema = z.object({
  previousInstallationId: z.uuid(), definitionsRevision: z.string().regex(/^[a-f0-9]{64}$/), packageCount: z.number().int().positive(),
});
export type RetainedPrevious = z.infer<typeof retainedPreviousSchema>;
interface CheckpointHeader { installationId: string; definitionsRevision: string; packageCount: number }
interface CheckpointTarget extends CheckpointHeader { members: readonly { id: string; digest: string }[] }
const tracked = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='toolkit_rollback_points'").get();

function ensureCheckpointTables(db: DatabaseSync): void {
  if (tracked(db)) return;
  db.exec(`
    CREATE TABLE toolkit_rollback_points (installation_id TEXT PRIMARY KEY, previous_id TEXT NOT NULL, definitions TEXT NOT NULL, package_count INTEGER NOT NULL, bytes INTEGER NOT NULL);
    CREATE TABLE toolkit_rollback_blobs (digest TEXT PRIMARY KEY, definition TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE toolkit_rollback_refs (installation_id TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(installation_id,digest)) WITHOUT ROWID;
    CREATE INDEX toolkit_rollback_blob_refs ON toolkit_rollback_refs(digest,installation_id);
    CREATE TRIGGER toolkit_retire_checkpoint AFTER UPDATE OF status ON toolkit_installations WHEN OLD.status='active' AND NEW.status<>'active'
      BEGIN DELETE FROM toolkit_rollback_points WHERE installation_id=OLD.id; END;
    CREATE TRIGGER toolkit_drop_checkpoint AFTER DELETE ON toolkit_rollback_points BEGIN
      DELETE FROM toolkit_rollback_refs WHERE installation_id=OLD.installation_id;
      UPDATE catalog_revision SET generation=generation+1 WHERE id=1;
    END;
    CREATE TRIGGER toolkit_collect_checkpoint_blob AFTER DELETE ON toolkit_rollback_refs
      WHEN NOT EXISTS(SELECT 1 FROM toolkit_rollback_refs WHERE digest=OLD.digest)
      BEGIN DELETE FROM toolkit_rollback_blobs WHERE digest=OLD.digest; END;
  `);
}

/** The new generation owns the point. Replacing or removing it releases only its references. */
export async function retainPrevious(db: DatabaseSync, successor: string, point: RetainedPrevious,
  lookup: (id: string, digest: string) => ConnectPackage, signal?: AbortSignal): Promise<void> {
  ensureCheckpointTables(db);
  const previous = recordedMembership(db, point.previousInstallationId);
  if (previous.definitions !== point.definitionsRevision || previous.packageCount !== point.packageCount) throw new DaemonRequestError(412, "Previous membership changed before checkpoint");
  db.prepare("INSERT INTO toolkit_rollback_points VALUES (?,?,?,?,0)").run(successor, point.previousInstallationId, point.definitionsRevision, point.packageCount);
  const put = db.prepare("INSERT INTO toolkit_rollback_blobs VALUES (?,?) ON CONFLICT(digest) DO NOTHING");
  const same = db.prepare("SELECT 1 FROM toolkit_rollback_blobs WHERE digest=? AND definition=?");
  const attach = db.prepare("INSERT INTO toolkit_rollback_refs VALUES (?,?)");
  let bytes = 0, lastYield = performance.now();
  for (const member of previous.members) {
    if (performance.now() - lastYield >= 12) { await yieldToLoop(); lastYield = performance.now(); }
    signal?.throwIfAborted();
    const data = JSON.stringify(lookup(member.id, member.digest));
    if (sha256Hex(data) !== member.digest) throw new DaemonRequestError(412, "Previous definition changed before checkpoint: " + member.id);
    if (!put.run(member.digest, data).changes && !same.get(member.digest, data)) throw new DaemonRequestError(503, "Existing rollback data disagrees with its digest: " + member.id);
    attach.run(successor, member.digest);
    bytes += Buffer.byteLength(data);
  }
  db.prepare("UPDATE toolkit_rollback_points SET bytes=? WHERE installation_id=?").run(bytes, successor);
}

export function checkpointBytes(db: DatabaseSync, id: string, target: CheckpointHeader): number | undefined {
  if (!tracked(db)) return;
  const row = db.prepare("SELECT previous_id,definitions,package_count,bytes FROM toolkit_rollback_points WHERE installation_id=?").get(id);
  if (!row) return;
  if (row.previous_id !== target.installationId || row.definitions !== target.definitionsRevision || row.package_count !== target.packageCount ||
      typeof row.bytes !== "number" || !Number.isSafeInteger(row.bytes) || row.bytes <= 0 ||
      db.prepare("SELECT count(*) AS n FROM toolkit_rollback_refs WHERE installation_id=?").get(id)?.n !== row.package_count) {
    throw new DaemonRequestError(503, "Incomplete rollback point for installation " + id);
  }
  return row.bytes;
}

export async function retainedDefinitions(db: DatabaseSync, id: string, target: CheckpointTarget, signal?: AbortSignal): Promise<ConnectPackage[] | undefined> {
  const expectedBytes = checkpointBytes(db, id, target);
  if (expectedBytes === undefined) return;
  const decode = storedDefinitionReader(db);
  const load = db.prepare(`SELECT CASE WHEN typeof(b.definition)='text' AND length(CAST(b.definition AS BLOB))<=8388608 THEN CAST(b.definition AS BLOB) END AS definition
    FROM toolkit_rollback_refs r JOIN toolkit_rollback_blobs b ON b.digest=r.digest WHERE r.installation_id=? AND r.digest=?`);
  let bytes = 0, lastYield = performance.now();
  const packages: ConnectPackage[] = [];
  for (const member of target.members) {
    if ((packages.length > 0 && packages.length % 64 === 0) || performance.now() - lastYield >= 12) {
      await yieldToLoop(); lastYield = performance.now();
    }
    signal?.throwIfAborted();
    const raw = load.get(id, member.digest)?.definition;
    try {
      const data = decode(raw, member.digest);
      bytes += Buffer.byteLength(data);
      const pkg = validateConnectPackage(parseJsonDocument(data));
      if (pkg.id !== member.id) throw new Error();
      packages.push(pkg);
    } catch { throw new DaemonRequestError(503, "Damaged rollback definition: " + member.id); }
  }
  if (bytes !== expectedBytes) throw new DaemonRequestError(503, "Rollback point byte count differs from its recorded contents");
  return packages;
}
