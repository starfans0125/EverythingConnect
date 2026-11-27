import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import { openAuditFile, verifyAuditFile, type AuditFileId } from "./audit-database.js";
import { inspectAuditCheckpoint } from "./audit-checkpoint.js";
import { inspectAuditStore } from "./audit-store.js";
import { auditFileSpace, needsAuditCheckpoint } from "./audit-space.js";
import type { AuditMaintenanceTask, AuditWalRequest } from "./audit-maintenance.js";
import { compactSelectedAudit } from "./audit-compaction.js";
import { sqliteBusy } from "./receipt-files.js";

const task = workerData as AuditMaintenanceTask & { cancellation: SharedArrayBuffer };
const cancellation = task.cancellation;
const stopped = new Int32Array(cancellation), stop = new AbortController();
parentPort!.once("message", () => stop.abort());

function flush(request: AuditWalRequest, path: string, id: AuditFileId, verifyStore: (db: DatabaseSync) => boolean) {
  const reader = openAuditFile(path, "read", 0, id);
  if (!reader) throw new Error("Missing audit file for checkpoint");
  try {
    if (!verifyStore(reader.db)) throw new Error("The audit database changed before checkpointing");
    if (!needsAuditCheckpoint(auditFileSpace(reader.db, path))) return true;
  } finally { reader.db.close(); }
  const file = openAuditFile(path, "write", 0, id);
  if (!file) throw new Error("Missing audit file for checkpoint");
  try {
    if (!verifyStore(file.db)) throw new Error("The audit database changed before checkpointing");
    if (!needsAuditCheckpoint(auditFileSpace(file.db, path)) || Atomics.load(stopped, 0)) return true;
    verifyAuditFile(request.path, request.primary);
    const result = file.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    verifyAuditFile(path, id); verifyAuditFile(request.path, request.primary);
    return result?.busy === 0;
  } finally { file.db.close(); }
}

function attempt(request: AuditWalRequest) {
  const owned = (db: DatabaseSync) => inspectAuditStore(db)?.storeId === request.storeId;
  if (!request.checkpoint) return flush(request, request.path, request.primary, owned);
  const anchor = openAuditFile(request.path, "read", 0, request.primary);
  if (!anchor) throw new Error("Missing primary audit database");
  try {
    if (!owned(anchor.db)) throw new Error("The checkpoint belongs to another audit store");
    return flush(request, join(request.path + ".pending", request.storeId + ".sqlite"), request.checkpoint, db => inspectAuditCheckpoint(db, request.storeId));
  } finally { anchor.db.close(); }
}

try {
  if (task.action === "compact") parentPort!.postMessage(await compactSelectedAudit(task.request, () => !!Atomics.load(stopped, 0)));
  else for (let backoff = 50; !Atomics.load(stopped, 0); backoff = Math.min(3000, backoff * 2)) {
    try { if (attempt(task.request)) break; }
    catch (error) { if (!sqliteBusy(error)) throw error; }
    await delay(backoff, undefined, { signal: stop.signal });
  }
} catch (error) { if (!stop.signal.aborted) throw error; }
finally { parentPort!.close(); }
