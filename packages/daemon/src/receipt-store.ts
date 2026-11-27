import { chmodSync, closeSync, constants, mkdirSync, openSync } from "node:fs";
import { bindReceiptConnection, inspectReceiptFiles, openReceiptReader, physicalReceiptPath, receiptConnection, ReceiptDatabaseChanged, receiptFile, sqliteBusy,
  sqliteSuffixes, verifyReceiptConnection, verifyReceiptFile, type ReceiptFileId } from "./receipt-files.js";
export { sqliteBusy } from "./receipt-files.js";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { DriverJobMonitor, DriverJobReference, JobObservation } from "@everything-connect/drivers";
import { acquireReceiptOwner, receiptOwnerObserver, RetiredReceiptOutcomes, type ReceiptOwnerLease } from "./receipt-owner.js";
import { DaemonRequestError, TaskReceiptError } from "./request-error.js";
import { ReceiptJobWatches, type ReceiptDataVersion } from "./receipt-job-watch.js";
import { ReceiptWriteWaits, type ReceiptWriteKind } from "./receipt-write-wait.js";
import { retrySqliteBusy } from "./sqlite-retry.js";
import { checkResultProof, receiptKeyScope, recordResultProof } from "./receipt-result-proof.js";
import { ReceiptWatches } from "./receipt-watches.js";
import { waitForTerminalReceipt } from "./receipt-wait.js";
import { sameReceipt, taskReceiptStates, type ReceiptIdentity } from "./receipt-identity.js";
import { jobHistoryPage, parseJobHistory, type JobHistoryPage } from "./receipt-job-history.js";
import { handleHistoryPage, parseHandleHistory, readRecordedHandle, type JobHandlePage } from "./receipt-handle-history.js";
import { handleHistoryIndexes, historyIndexSql, monitorHistoryIndexes, receiptOrderIndex } from "./job-history-indexes.js";
import type { JobHistoryWitness } from "./job-history-page.js";
import { maxResultBytes, prepareOutcome, type DispatchPhase, type PreparedOutcome, type ReceiptOutcome } from "./receipt-outcome.js";
import { hasJobMonitors, insertMonitor, MissingJobMonitor, monitorSummaries, summarizeMonitorRows, nextObservation, prepareMonitor, readMonitorRow, selectMonitor,
  unpackMonitor, updateObservation, type BoundJobMonitor, type JobMonitorSummary, type MonitorRow, type SavedJobObservation } from "./receipt-job-monitors.js";
export type { ReceiptOutcome } from "./receipt-outcome.js";

const require = createRequire(import.meta.url);
const liveStatements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

function receiptStatement(db: DatabaseSync, sql: string): StatementSync {
  const cache = liveStatements.get(db);
  if (!cache) return db.prepare(sql);
  let statement = cache.get(sql);
  if (!statement) { statement = db.prepare(sql); cache.set(sql, statement); }
  return statement;
}

export { taskReceiptStates };
export type TaskReceiptState = typeof taskReceiptStates[number];

export interface TaskReceipt {
  id: string;
  packageId: string;
  capabilityId: string;
  protocol: string;
  dryRun: boolean;
  state: TaskReceiptState;
  /** Present while this view uses the retired writer's independently committed result. */
  outcomeSource?: "writer-checkpoint";
  idempotencyKey?: string;
  requestFingerprint?: string;
  /** Neighboring attempts, when known, in receipt details. */
  retryOf?: string;
  retriedBy?: string;
  cachedResult?: unknown;
  resultAvailable?: boolean;
  resultEvidence?: "verified" | "unsealed" | "writer-checkpoint" | "session";
  resultOmitted?: "size-limit";
  receiptStorage?: "session";
  jobs?: DriverJobReference[];
  jobMonitors?: JobMonitorSummary[];
  jobEvidenceIssues?: ({ kind: "monitor"; monitorId?: string } | { kind: "handle"; ordinal: number })[];
  errorKind?: string;
  error?: string;
  durationMs?: number;
  createdAt: string;
  updatedAt: string;
}

type ReceiptInput = Pick<TaskReceipt, "packageId" | "capabilityId" | "protocol">
  & Partial<Pick<TaskReceipt, "id" | "dryRun" | "idempotencyKey" | "requestFingerprint">> & { retainResult?: boolean; durable?: boolean };

interface ReceiptRow {
  id: string;
  package_id: string;
  capability_id: string;
  protocol: string;
  dry_run: number;
  state: TaskReceiptState;
  idempotency_key: string | null;
  request_fingerprint: string | null;
  result_json?: string | null;
  result_oversized?: number;
  error_kind: string | null;
  error: string | null;
  duration_ms: number | null;
  created_at: string;
  updated_at: string;
}

const metadataColumns = ["id", "package_id", "capability_id", "protocol", "dry_run", "state", "idempotency_key",
  "request_fingerprint", "error_kind", "error", "duration_ms", "created_at", "updated_at"];
const receiptColumns = metadataColumns.join(", ");
const inFlight = "state IN ('accepted', 'dispatched')";
const interruptedMessage = "Execution owner stopped before the outcome was recorded. Verify external state before retrying.";
const interruptReceipt = `
  UPDATE task_receipts SET state = 'unknown', error_kind = 'daemon_restarted',
    error = '${interruptedMessage}',
    updated_at = ?, owner_pid = NULL, owner_id = NULL
  WHERE ${inFlight}`;

interface PendingOutcome {
  receipt: TaskReceipt; phase: DispatchPhase; value: PreparedOutcome; bytes: number; checkpointed?: boolean; spilled?: boolean;
  acknowledge?: (written: boolean) => void;
}
function writeOutcome(db: DatabaseSync, id: string, ownerId: string, value: PreparedOutcome, phase?: DispatchPhase, expected?: TaskReceipt): ReceiptRow | undefined {
  const predicate = phase ? "state=?" : inFlight;
  const apply = () => {
    const retain = !phase && value.resultJson === null;
    const row = receiptStatement(db, `UPDATE task_receipts SET state=?,result_json=COALESCE(?,result_json),error_kind=?,error=?,duration_ms=?,updated_at=?,
      owner_pid=NULL,owner_id=NULL WHERE ${expected ? identityMatch : "id=?"} AND owner_id=? AND ${predicate} RETURNING ${receiptColumns},
      ${retain ? "CASE WHEN octet_length(result_json)<=" + maxResultBytes + " THEN result_json END" : "NULL"} AS previous_body`)
      .get(value.state, value.resultJson, value.errorKind, value.error, value.durationMs, value.finishedAt, ...(expected ? identityValues(expected) : [id]),
        ownerId, ...(phase ? [phase] : [])) as unknown as ReceiptRow & { previous_body: string | null } | undefined;
    if (!row) return;
    const result = value.resultJson ?? row.previous_body;
    recordResultProof(db, rowToReceipt(row), result);
    const confirmed = receiptStatement(db, "SELECT 1 FROM task_receipts WHERE " + identityMatch +
      " AND owner_id IS NULL AND owner_pid IS NULL AND state=? AND updated_at=? AND error_kind IS ? AND error IS ? AND duration_ms IS ? AND result_json IS ?")
      .get(...identityValues(expected ?? rowToReceipt(row)), value.state, value.finishedAt, value.errorKind, value.error, value.durationMs, result);
    if (!confirmed) throw new Error("Could not verify the stored outcome for task receipt " + id);
    return row;
  };
  if (!db.isTransaction) return writeTransaction(db, apply);
  // A recovery scan may continue with other receipts after this one fails.
  db.exec("SAVEPOINT receipt_outcome");
  try { const row = apply(); db.exec("RELEASE receipt_outcome"); return row; }
  catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK TO receipt_outcome; RELEASE receipt_outcome");
    throw error;
  }
}

const identityColumns = ["id", "package_id", "capability_id", "protocol", "dry_run", "idempotency_key", "request_fingerprint", "created_at"];
const identityValues = (r: ReceiptIdentity) => [r.id, r.packageId, r.capabilityId, r.protocol, Number(r.dryRun), r.idempotencyKey ?? null, r.requestFingerprint ?? null, r.createdAt];
const matchValues = (columns: string[]) => columns.map(name => name + " IS ?").join(" AND ");
const identityMatch = matchValues(identityColumns);
const resultWaitKey = (r: ReceiptIdentity) => JSON.stringify(identityValues(r));
const insertedColumns = [...identityColumns, "state", "updated_at", "owner_pid", "owner_id", "result_json", "error_kind", "error", "duration_ms"];
const insertReceipt = "INSERT INTO task_receipts (" + insertedColumns.join(",") + ") VALUES (" + insertedColumns.map(() => "?").join(",") + ")";
const confirmInsert = "SELECT 1 FROM task_receipts WHERE " + matchValues(insertedColumns);

function receiptInserter(db: DatabaseSync) {
  const insert = receiptStatement(db, insertReceipt), verify = receiptStatement(db, confirmInsert);
  return (receipt: TaskReceipt, ownerId: string) => {
    const active = receipt.state === "accepted" || receipt.state === "dispatched";
    const result = receipt.cachedResult === undefined ? null : JSON.stringify(receipt.cachedResult);
    const values = [...identityValues(receipt), receipt.state, receipt.updatedAt, active ? process.pid : null, active ? ownerId : null,
      result, receipt.errorKind ?? null, receipt.error ?? null, receipt.durationMs ?? null];
    if (insert.run(...values).changes !== 1) throw new Error("Could not reserve task receipt " + receipt.id);
    recordResultProof(db, receipt, result);
    if (!verify.get(...values)) throw new Error("Could not reserve task receipt " + receipt.id);
  };
}

function writeTransaction<T>(db: DatabaseSync, work: () => T, verify?: () => void): T {
  verify?.();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    verify?.();
    db.exec("COMMIT");
    verify?.();
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function readSnapshot<T>(db: DatabaseSync, read: () => T): T {
  verifyReceiptConnection(db);
  db.exec("BEGIN");
  try { const value = read(); verifyReceiptConnection(db); return value; }
  finally { if (db.isTransaction) db.exec("END"); }
}

function withoutBusyWait<T>(db: DatabaseSync, work: () => T): T {
  db.exec("PRAGMA busy_timeout=0");
  try { return work(); } finally { db.exec("PRAGMA busy_timeout=3000"); }
}

interface RecoveryScan { cursors: Map<string, string>; afterOwner?: string | null }
function recoverStoppedOwners(db: DatabaseSync, path: string | undefined, scan: RecoveryScan, opportunistic = false): { pending: boolean; changed: boolean } {
  const owners = db.prepare(`
    SELECT DISTINCT owner_pid, owner_id FROM task_receipts
    WHERE ${inFlight}
  `).all() as Array<{ owner_pid: number | null; owner_id: string | null }>;
  const alive = receiptOwnerObserver(path, true);
  const stopped = owners.filter(row => row.owner_pid === null || !alive(row.owner_pid, row.owner_id));
  const result = { pending: false, changed: false };
  if (!stopped.length) { scan.cursors.clear(); return result; }
  const recover = () => {
    const settle = db.prepare(interruptReceipt + " AND owner_pid IS ? AND owner_id IS ?");
    const owned = " AND owner_pid IS ? AND owner_id IS ?";
    const remains = db.prepare("SELECT 1 FROM task_receipts WHERE " + inFlight + owned + " LIMIT 1");
    const settleRow = db.prepare(interruptReceipt + owned + " AND id=?");
    const pageSql = `SELECT ${receiptColumns} FROM task_receipts WHERE ${inFlight}${owned}`;
    const firstPage = db.prepare(pageSql + " ORDER BY id LIMIT ?"), laterPage = db.prepare(pageSql + " AND id>? ORDER BY id LIMIT ?");
    const start = (stopped.findIndex(o => o.owner_id === scan.afterOwner) + 1) % stopped.length;
    const deadline = performance.now() + 12;
    let budget = 16;
    const proofs = new RetiredReceiptOutcomes(path, true);
    try {
      for (let i = 0; i < stopped.length; i++) {
        if (i && (!budget || performance.now() >= deadline)) { result.pending = true; break; }
        const { owner_pid, owner_id } = stopped[(start + i) % stopped.length];
        scan.afterOwner = owner_id;
        try {
          if (owner_id && proofs.hasOutcomes(owner_id)) {
            const after = scan.cursors.get(owner_id), size = Math.min(8, budget);
            const rows = (after === undefined ? firstPage.all(owner_pid, owner_id, size) : laterPage.all(owner_pid, owner_id, after, size)) as unknown as ReceiptRow[];
            if (!rows.length) scan.cursors.delete(owner_id);
            for (const row of rows) {
              scan.cursors.set(owner_id, row.id); budget--;
              try {
                const phase = row.state as DispatchPhase, value = proofs.get(owner_id, rowToReceipt(row), phase, true);
                const changed = value ? writeOutcome(db, row.id, owner_id, value, phase) : settleRow.run(new Date().toISOString(), owner_pid, owner_id, row.id).changes;
                if (changed) result.changed = true;
              } catch (error) { if (!db.isTransaction) throw error; }
              if (performance.now() >= deadline) break;
            }
          } else if (settle.run(new Date().toISOString(), owner_pid, owner_id).changes) {
            result.changed = true;
          }
          if (remains.get(owner_pid, owner_id)) result.pending = true;
          else if (owner_id) scan.cursors.delete(owner_id);
        } catch (error) { if (!db.isTransaction) throw error; result.pending = true; }
      }
    } finally { proofs.close(); }
  };
  if (!opportunistic) { recover(); return result; }
  db.exec("PRAGMA busy_timeout = 0");
  try { writeTransaction(db, recover); }
  catch (error) { if (!sqliteBusy(error)) throw error; result.pending = true; result.changed = false; }
  finally { db.exec("PRAGMA busy_timeout = 3000"); }
  return result;
}

function parseCachedResult(raw: string | null | undefined): unknown {
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
}

function rowToReceipt(row: ReceiptRow, includeResult = true): TaskReceipt {
  const cachedResult = includeResult ? parseCachedResult(row.result_json) : undefined;
  return {
    id: row.id,
    packageId: row.package_id,
    capabilityId: row.capability_id,
    protocol: row.protocol,
    dryRun: row.dry_run === 1,
    state: row.state,
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
    ...(row.request_fingerprint ? { requestFingerprint: row.request_fingerprint } : {}),
    ...(cachedResult !== undefined ? { cachedResult } : {}),
    ...(row.error_kind ? { errorKind: row.error_kind } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(typeof row.duration_ms === "number" ? { durationMs: row.duration_ms } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

type OwnedReceiptRow = ReceiptRow & { owner_pid: number | null; owner_id: string | null };
function stoppedReceipt(row: OwnedReceiptRow, alive: ReturnType<typeof receiptOwnerObserver>): boolean {
  return (row.state === "accepted" || row.state === "dispatched") && (row.owner_pid === null || !alive(row.owner_pid, row.owner_id));
}

function projectStopped(row: OwnedReceiptRow, proofs: RetiredReceiptOutcomes, includeResult: boolean, skipCheckpoint = false): TaskReceipt | undefined {
  const saved = proofs.get(row.owner_id, rowToReceipt(row), row.state as DispatchPhase, includeResult);
  if (!saved) return rowToReceipt({ ...row, state: "unknown", error_kind: "daemon_restarted", error: interruptedMessage });
  if (!skipCheckpoint) return { ...rowToReceipt({ ...row, state: saved.state, error_kind: saved.errorKind, error: saved.error,
    duration_ms: saved.durationMs, updated_at: saved.finishedAt, result_json: saved.state === "completed" ? saved.resultJson : null }), outcomeSource: "writer-checkpoint" };
}

function observeClaim(row: OwnedReceiptRow, path: string | undefined, includeResult: boolean, allowRollback = false): TaskReceipt {
  if (!stoppedReceipt(row, receiptOwnerObserver(path, allowRollback))) return rowToReceipt(row);
  const proofs = new RetiredReceiptOutcomes(path, allowRollback);
  try { return projectStopped(row, proofs, includeResult)!; } finally { proofs.close(); }
}

function readPersistedReplay(db: DatabaseSync, path: string | undefined, selector: string | ReceiptKey,
  fingerprint: string | undefined, allowRollback: boolean): TaskReceipt | undefined {
  const byId = typeof selector === "string", values = byId ? [selector] : [selector.packageId, selector.capabilityId, selector.idempotencyKey];
  const read = () => {
    const row = receiptStatement(db, `SELECT ${receiptColumns},owner_pid,owner_id,
      CASE WHEN state='completed' AND (NULLIF(request_fingerprint,'') IS NULL OR request_fingerprint=?) AND octet_length(result_json)<=${maxResultBytes} THEN result_json END AS result_json
      FROM task_receipts WHERE ${byId ? "id=?" : keyMatch}`).get(fingerprint ?? null, ...values) as OwnedReceiptRow | undefined;
    const include = !row?.request_fingerprint || row.request_fingerprint === fingerprint;
    checkResultProof(db, row && rowToReceipt(row, false), selector, include ? row?.result_json : undefined);
    return row && observeClaim(row, path, include, allowRollback);
  };
  return db.isTransaction ? read() : readSnapshot(db, read);
}

function readJoinedReceiptFile(path: string, id: string, fingerprint?: string): TaskReceipt | undefined {
  const db = openReceiptReader(path);
  if (!db) return;
  try { return readPersistedReplay(db, path, id, fingerprint, false); } finally { db.close(); }
}

function receiptMetadata({ cachedResult: _, resultAvailable: _available, resultEvidence: _evidence, resultOmitted: _omitted, receiptStorage: _storage,
  jobs: _jobs, jobMonitors: _monitors, jobEvidenceIssues: _issues, ...metadata }: TaskReceipt): TaskReceipt {
  return metadata;
}

function includeHandle(receipt: TaskReceipt, raw: string | null, ordinal: number, availableJobs: boolean): void {
  const job = readRecordedHandle(raw);
  if (job) (receipt.jobs ??= []).push(job);
  else if (availableJobs) (receipt.jobEvidenceIssues ??= []).push({ kind: "handle", ordinal });
  else throw new TaskReceiptError(503, "Cannot verify a recorded service handle for this receipt", receipt.id);
}

function withJobDetails(db: DatabaseSync, receipt: TaskReceipt, availableJobs = false): TaskReceipt {
  const value = availableJobs ? "CASE WHEN octet_length(reference)<=" + maxResultBytes + " THEN reference END" : "reference";
  const rows = receiptStatement(db, "SELECT " + value + " AS ref FROM receipt_jobs WHERE receipt_id = ? ORDER BY sequence").iterate(receipt.id);
  let ordinal = 0;
  for (const row of rows) includeHandle(receipt, row.ref as string | null, ++ordinal, availableJobs);
  return receipt;
}

export function boundedReceiptLimit(limit: number): number {
  return Number.isNaN(limit) ? 50 : Math.max(1, Math.min(500, Math.trunc(limit)));
}

export type ReceiptKey = Required<Pick<TaskReceipt, "packageId" | "capabilityId" | "idempotencyKey">>;
export interface ReceiptHistoryQuery { receiptId?: string; byKey?: ReceiptKey; state?: TaskReceiptState; limit: number; availableJobs?: boolean; includeResult?: boolean; expected?: ReceiptIdentity }
const keyMatch = "package_id = ? AND capability_id = ? AND idempotency_key = ?";
const memoryKey = (packageId: string, capabilityId: string, key: string) => JSON.stringify([packageId, capabilityId, key]);
interface RetryLink { receiptId: string; scope: string }
const hasRetries = (db: DatabaseSync) => !!receiptStatement(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='receipt_retries'").get();

function saveRetry(db: DatabaseSync, previousId: string, link: RetryLink) {
  // Created in the reservation transaction on the first retry. Older WAL stores stay readable under a writer lock.
  if (!hasRetries(db)) db.exec(`CREATE TABLE receipt_retries (
    previous_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL UNIQUE REFERENCES task_receipts(id), scope TEXT NOT NULL,
    CHECK(previous_id <> receipt_id)
  ) WITHOUT ROWID`);
  const saved = receiptStatement(db, "INSERT INTO receipt_retries(previous_id,receipt_id,scope) VALUES (?,?,?)").run(previousId, link.receiptId, link.scope);
  if (saved.changes !== 1 || !receiptStatement(db, "SELECT 1 FROM receipt_retries WHERE previous_id=? AND receipt_id=? AND scope=?").get(previousId, link.receiptId, link.scope)) {
    throw new Error("Could not record the retry of task receipt " + previousId);
  }
}

function readRetryNeighbors(db: DatabaseSync, receipt: TaskReceipt) {
  if (!hasRetries(db)) return;
  const links = receiptStatement(db, "SELECT previous_id,receipt_id FROM receipt_retries WHERE previous_id=? OR receipt_id=?");
  for (const row of links.iterate(receipt.id, receipt.id)) {
    if (row.receipt_id === receipt.id) receipt.retryOf = String(row.previous_id);
    else receipt.retriedBy = String(row.receipt_id);
  }
}


function openReceiptDataVersion(path: string): ReceiptDataVersion {
  const reader = openReceiptReader(path);
  if (!reader) throw new Error("Missing receipt database");
  try {
    const query = reader.prepare("PRAGMA data_version");
    return { read: () => { verifyReceiptConnection(reader); return Number(query.get()!.data_version); }, close: () => reader.close() };
  } catch (error) { reader.close(); throw error; }
}

function prepareReceiptFile(path: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const existing = inspectReceiptFiles(path);
  if (existing) return existing;
  try { closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const file = inspectReceiptFiles(path);
  if (!file) throw new DaemonRequestError(503, "The selected receipt database disappeared during open");
  return file;
}


function enableReceiptWal(db: DatabaseSync, immediate: boolean): void {
  const until = performance.now() + 3000;
  let backoff = 4;
  for (;;) {
    try {
      if (db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal") throw new Error("Could not enable receipt WAL mode");
      return;
    } catch (error) {
      // A simultaneous first open may return SQLITE_BUSY immediately when upgrading a shared lock.
      const remaining = until - performance.now();
      if (immediate || !sqliteBusy(error) || remaining <= 0) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(backoff, remaining));
      backoff = Math.min(backoff * 2, 40);
    }
  }
}

function verifySelectedRow(db: DatabaseSync, original: ReceiptRow, expected: ReceiptIdentity): void {
  const key = expected.idempotencyKey;
  if (!sameReceipt(expected, rowToReceipt(original, false)) || (key && !original.idempotency_key && (!hasRetries(db) ||
      !receiptStatement(db, "SELECT 1 FROM receipt_retries WHERE previous_id=? AND scope=?").get(expected.id,
        receiptKeyScope(expected.packageId, expected.capabilityId, key))))) {
    throw new TaskReceiptError(412, "The receipt does not match the selected attempt", expected.id);
  }
}

function selectHistory(db: DatabaseSync, query: ReceiptHistoryQuery, projection: string, path?: string, hasJobs?: () => boolean, canHaveOwners = true, hasResult = true): TaskReceipt[] {
  if (query.expected) {
    const expected = query.expected;
    const key = query.byKey;
    if (!key && query.receiptId !== expected.id) throw new DaemonRequestError(400, "The reference requires its original receipt ID");
    const params = key ? [key.packageId, key.capabilityId, key.idempotencyKey] : [expected.id];
    const original = receiptStatement(db, `SELECT ${projection} FROM task_receipts WHERE ${key ? keyMatch : "id=?"}`).get(...params) as unknown as ReceiptRow | undefined;
    if (!original) { checkResultProof(db, undefined, key ?? expected.id); return []; }
    verifySelectedRow(db, original, expected);
  }
  const select = `SELECT ${projection}${query.includeResult && hasResult ? ", " + savedResultColumns : ""} FROM task_receipts`;
  let sql = select;
  const params: string[] = [];
  if (query.receiptId !== undefined) {
    sql += " WHERE id = ?";
    params.push(query.receiptId);
  } else if (query.byKey) {
    sql += " WHERE " + keyMatch;
    params.push(query.byKey.packageId, query.byKey.capabilityId, query.byKey.idempotencyKey);
  } else if (query.state === "unknown") {
    const indexed = liveStatements.has(db) || db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'idx_task_receipts_state_updated'").get();
    if (indexed) {
      // SQLite can merge the three ordered index scans and stop after enough visible receipts.
      params.push("unknown", "accepted", "dispatched");
      sql = params.map(() => select + " WHERE state = ?").join(" UNION ALL ");
    } else sql += " WHERE state IN ('unknown', 'accepted', 'dispatched')";
  } else if (query.state !== undefined) {
    sql += " WHERE state = ?";
    params.push(query.state);
  }
  const rows = receiptStatement(db, sql + " ORDER BY updated_at DESC");
  const alive = receiptOwnerObserver(path);
  const receipts: TaskReceipt[] = [];
  const limit = boundedReceiptLimit(query.limit);
  const listing = query.receiptId === undefined && !query.byKey;
  if (listing && query.includeResult) throw new DaemonRequestError(400, "Reading a saved result requires one receipt selector");
  const include = !listing && query.includeResult === true;
  const proofs = new RetiredReceiptOutcomes(path);
  try {
    for (const raw of rows.iterate(...params)) {
      const row = raw as unknown as OwnedReceiptRow;
      const evidence = !listing ? checkResultProof(db, rowToReceipt(row, false), query.byKey ?? query.receiptId, include && row.state === "completed" ? row.result_json ?? null : undefined) : undefined;
      const receipt = stoppedReceipt(row, alive) ? projectStopped(row, proofs, include, listing) : rowToReceipt(row, include);
      if (!receipt || (listing && query.state !== undefined && receipt.state !== query.state)) continue;
      if (include) {
        receipt.resultAvailable = receipt.state === "completed" && Object.hasOwn(receipt, "cachedResult");
        if (receipt.state === "completed") {
          if (row.result_json != null && !receipt.resultAvailable) throw new TaskReceiptError(503, "Cannot read the retained result for this receipt", receipt.id);
          if (receipt.outcomeSource) receipt.resultEvidence = "writer-checkpoint";
          else if (evidence === "verified" || receipt.resultAvailable) receipt.resultEvidence = evidence;
          if (row.result_oversized) receipt.resultOmitted = "size-limit";
        }
      }
      receipts.push(receipt);
      if (receipts.length === limit) break;
    }
    if (listing && path && canHaveOwners && query.state !== "accepted" && query.state !== "dispatched") {
      const owners = receiptStatement(db, `SELECT DISTINCT owner_pid,owner_id FROM task_receipts WHERE ${inFlight} AND owner_id IS NOT NULL`);
      const rowById = receiptStatement(db, select + ` WHERE id=? AND owner_id=? AND ${inFlight}`);
      for (const owner of owners.iterate()) {
        const id = String(owner.owner_id);
        if (owner.owner_pid !== null && alive(Number(owner.owner_pid), id)) continue;
        let added = 0;
        for (const candidate of proofs.candidates(id)) {
          const row = rowById.get(candidate.id, id) as unknown as OwnedReceiptRow | undefined;
          if (!row) continue;
          const item = projectStopped(row, proofs, false)!;
          if (query.state && item.state !== query.state) continue;
          receipts.push(item);
          if (++added === limit) break;
        }
        if (added) {
          receipts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
          receipts.length = Math.min(limit, receipts.length);
        }
      }
    }
  } finally { proofs.close(); }
  if (!listing && !receipts.length) checkResultProof(db, undefined, query.byKey ?? query.receiptId);
  if ((query.receiptId !== undefined || query.byKey) && receipts.length) {
    if (!hasJobs || hasJobs()) withJobDetails(db, receipts[0], query.availableJobs);
    readRetryNeighbors(db, receipts[0]);
    const monitors = monitorSummaries(db, receipts[0], query.availableJobs);
    if (monitors.length) receipts[0].jobMonitors = monitors;
  }
  return receipts;
}

const savedResultColumns = "CASE WHEN state='completed' AND octet_length(result_json)<=" + maxResultBytes +
  " THEN result_json END AS result_json, (state='completed' AND octet_length(result_json)>" + maxResultBytes + ") AS result_oversized";

function historyLayout(db: DatabaseSync) {
  const columns = new Set(db.prepare("PRAGMA table_info(task_receipts)").all().map(col => String(col.name)));
  if (!columns.size) throw new Error("Receipt database has no task_receipts table");
  const fields = metadataColumns.map(name => !columns.has(name) && (name === "idempotency_key" || name === "request_fingerprint") ? "NULL AS " + name : name);
  fields.push(columns.has("owner_pid") ? "owner_pid" : "NULL AS owner_pid", columns.has("owner_id") ? "owner_id" : "NULL AS owner_id");
  return { columns, projection: fields.join(", ") };
}

/** Read a consistent WAL snapshot, including older schemas, without running write-side recovery. */
export function readReceiptHistory(path: string, query: ReceiptHistoryQuery, busyTimeoutMs = 3000, expectedFile?: ReceiptFileId): TaskReceipt[] {
  const db = openReceiptReader(path, busyTimeoutMs, expectedFile);
  if (!db) return [];
  try { return readSnapshot(db, () => {
    const { columns, projection } = historyLayout(db);
    if (query.byKey && !columns.has("idempotency_key")) return [];
    return selectHistory(db, query, projection, path, () =>
      !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='receipt_jobs'").get(), columns.has("owner_id") && columns.has("owner_pid"), columns.has("result_json"));
  }); } finally { db.close(); }
}

export async function readReceiptHistoryWhenAvailable(path: string, query: ReceiptHistoryQuery, signal?: AbortSignal, timeoutMs = 3000): Promise<TaskReceipt[]> {
  signal?.throwIfAborted();
  const selected = inspectReceiptFiles(path);
  if (!selected) return [];
  try { return await retrySqliteBusy(() => readReceiptHistory(path, query, 0, selected), signal, timeoutMs); }
  catch (error) {
    signal?.throwIfAborted();
    if (sqliteBusy(error)) throw new DaemonRequestError(503, "Receipt storage is busy");
    throw error;
  }
}

/**
 * Durable SQLite WAL Task Receipt store with Replay-Safe Idempotency Keys.
 * Pending receipts belonging to departed writers become unknown. Live owners can share the store.
 */
export class ReceiptStore {
  private db?: DatabaseSync;
  private fullSync?: boolean;
  private ownerId: string = randomUUID();
  private get filePath(): string | undefined { return this.db && receiptConnection(this.db)?.path; }
  private lease?: ReceiptOwnerLease;
  private readonly memory = new Map<string, TaskReceipt>();
  private readonly memoryMonitors = new Map<string, Map<string, MonitorRow>>();
  private readonly jobWatches = new ReceiptJobWatches(sqliteBusy, openReceiptDataVersion);
  private readonly resultWatches = new ReceiptWatches<TaskReceipt>(sqliteBusy, openReceiptDataVersion, () => undefined, "Receipt store closed while waiting for the call outcome");
  private readonly historyWatches = new ReceiptWatches<TaskReceipt>(sqliteBusy, openReceiptDataVersion, receipt => receipt.state, "Receipt store closed while waiting for task history");
  private readonly writeWaits = new ReceiptWriteWaits(() => {
    const db = this.db;
    if (!db) throw new Error("Receipt storage is no longer open");
    withoutBusyWait(db, () => { db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK"); });
  });
  private indexUpgrade?: { stop: () => void; done: Promise<boolean> };
  private opening?: { path: string; recoverRetired: boolean; busy: unknown; waits: ReceiptWriteWaits };
  private readonly memoryKeys = new Map<string, string>();
  private readonly memoryRetries = new Map<string, RetryLink>();
  private readonly memoryParents = new Map<string, string>();
  private readonly evictable = new Set<string>();
  private readonly maxMemoryEntries = 2048;
  private readonly pendingRepairs = new Map<string, PendingOutcome | null>();
  private pendingResultBytes = 0;
  private repairTimer?: NodeJS.Timeout;
  private repairDue = 0;
  private retiredTimer?: NodeJS.Timeout;
  private readonly retiredScan: RecoveryScan = { cursors: new Map() };

  get sessionOnly(): boolean { return this.filePath === undefined; }
  hasSessionReceipt(id: string): boolean { return this.sessionOnly && (!!this.db || this.memory.has(id)); }

  verifyLocation(): void {
    if (this.db) verifyReceiptConnection(this.db);
  }

  get locationUnavailable(): boolean {
    try { this.verifyLocation(); return false; }
    catch (error) { if (error instanceof ReceiptDatabaseChanged) return true; throw error; }
  }

  open(dbPath: string, { recoverRetired = true, immediate = false, expected }: { recoverRetired?: boolean; immediate?: boolean; expected?: ReceiptFileId } = {}): void {
    if (this.db) { this.verifyLocation(); return; }
    const path = dbPath === ":memory:" ? undefined : resolve(dbPath);
    this.ownerId = randomUUID();
    const selected = path ? expected ?? prepareReceiptFile(path) : undefined;
    const verify = () => { if (path && selected) verifyReceiptFile(path, selected); };
    verify();
    const { DatabaseSync: SqliteDatabase } = require("node:sqlite") as typeof import("node:sqlite");
    const physical = path && selected ? physicalReceiptPath(path, selected) : undefined;
    const url = physical && pathToFileURL(physical);
    if (url) url.searchParams.set("mode", "rw");
    const db = new SqliteDatabase(url ? url.href : dbPath, { timeout: immediate ? 0 : 3000 });
    try {
      if (path && selected && physical) bindReceiptConnection(db, path, physical, selected);
      if (dbPath !== ":memory:") {
        const schema = db.prepare(`SELECT
          EXISTS (SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*') AS occupied,
          EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'task_receipts') AS receipts`).get();
        if (schema?.occupied && !schema.receipts) throw new Error("Existing SQLite database has no task_receipts table");
        if (process.getuid) {
          for (const suffix of ["", ...sqliteSuffixes]) {
            const path = dbPath + suffix;
            const info = receiptFile(path);
            if (info && (info.mode & 0o077n)) {
              try { chmodSync(path, 0o600); }
              catch (error) { if (!suffix || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
            }
          }
        }
        if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") enableReceiptWal(db, immediate);
        db.exec("PRAGMA synchronous = FULL");
        if (process.platform === "darwin") db.exec("PRAGMA fullfsync = ON");
        if (db.prepare("PRAGMA synchronous").get()?.synchronous !== 2 ||
            (process.platform === "darwin" && db.prepare("PRAGMA fullfsync").get()?.fullfsync !== 1)) {
          throw new Error("Could not enable durable receipt commits");
        }
      }
      let pendingRecovery = false;
      if (this.memory.size || !this.schemaReady(db)) {
        writeTransaction(db, () => {
          this.initializeSchema(db);
          if (recoverRetired) pendingRecovery = recoverStoppedOwners(db, path, this.retiredScan).pending;
          if (!this.memory.size) return;
          const insert = receiptInserter(db);
          const insertJob = db.prepare("INSERT INTO receipt_jobs (receipt_id, reference) VALUES (?, ?)");
          for (const receipt of this.memory.values()) {
            if (path && !this.lease && (receipt.state === "accepted" || receipt.state === "dispatched")) this.acquireOwner(path, db);
            insert(receipt, this.ownerId);
            for (const job of receipt.jobs ?? []) {
              if (insertJob.run(receipt.id, JSON.stringify(job)).changes !== 1) throw new Error("Could not persist job for receipt " + receipt.id);
            }
            for (const row of this.memoryMonitors.get(receipt.id)?.values() ?? []) {
              unpackMonitor(receipt, row, true); insertMonitor(db, receipt.id, row);
            }
          }
          for (const [previousId, link] of this.memoryRetries) saveRetry(db, previousId, link);
        }, verify);
      } else if (recoverRetired) pendingRecovery = recoverStoppedOwners(db, path, this.retiredScan, true).pending;
      if (immediate) db.exec("PRAGMA busy_timeout=3000");
      verify();
      this.db = db;
      liveStatements.set(db, new Map());
      this.fullSync = dbPath !== ":memory:" ? true : undefined;
      this.memory.clear();
      this.memoryMonitors.clear();
      this.memoryKeys.clear();
      this.memoryRetries.clear();
      this.memoryParents.clear();
      this.evictable.clear();
      if (pendingRecovery) this.scheduleRetiredRecovery(50);
    } catch (error) {
      db.close();
      this.lease?.close(true);
      this.lease = undefined;
      throw error;
    }
  }

  /** A temporary lock on an existing database must not turn a durable call into a session-only call. */
  async openWhenAvailable(dbPath: string, { recoverRetired = true, signal, expected }: { recoverRetired?: boolean; signal?: AbortSignal; expected?: ReceiptFileId } = {}): Promise<boolean> {
    signal?.throwIfAborted();
    const path = dbPath === ":memory:" ? dbPath : resolve(dbPath), end = performance.now() + 3000;
    if (expected) verifyReceiptFile(path, expected);
    let pending = this.opening;
    if (pending) {
      if (pending.path !== path) throw new Error("A different receipt database is being opened");
      pending.recoverRetired ||= recoverRetired;
    } else {
      const original = !this.db && path !== ":memory:" ? expected ?? prepareReceiptFile(path) : undefined;
      const open = (recover: boolean) => {
        if (this.db && (this.filePath ?? ":memory:") !== path) throw new Error("Receipt store is open for a different database");
        this.open(path, { recoverRetired: recover, immediate: true, expected: original });
      };
      try { open(recoverRetired); return false; }
      catch (busy) {
        if (!sqliteBusy(busy)) throw busy;
        const retry = () => {
          try {
            open(pending!.recoverRetired);
          } catch (error) {
            if (sqliteBusy(error) || error instanceof DaemonRequestError) throw error;
            throw new DaemonRequestError(503, "Cannot reopen the original receipt database");
          }
        };
        pending = { path, busy, recoverRetired, waits: new ReceiptWriteWaits(retry) };
        this.opening = pending;
      }
    }
    try {
      await pending.waits.wait("opens", end, pending.busy, signal);
      signal?.throwIfAborted();
      if (!this.db || (this.filePath ?? ":memory:") !== path) throw new Error("Receipt store closed while opening");
      this.verifyLocation();
      if (expected) verifyReceiptFile(path, expected);
      return true;
    } finally { if (this.opening === pending && !pending.waits.load().opens) this.opening = undefined; }
  }

  private scheduleRetiredRecovery(delay: number): void {
    if (this.retiredTimer || !this.db) return;
    this.retiredTimer = setTimeout(() => {
      this.retiredTimer = undefined;
      const db = this.db;
      if (!db) return;
      let next: number | undefined;
      try {
        this.verifyLocation();
        db.exec("PRAGMA busy_timeout=0");
        try {
          this.setWriteDurability(true);
          const result = recoverStoppedOwners(db, this.filePath, this.retiredScan, true);
          if (result.pending) next = result.changed ? 10 : Math.min(5000, Math.max(50, delay * 2));
        } finally { db.exec("PRAGMA busy_timeout=3000"); }
      } catch { next = Math.min(5000, Math.max(50, delay * 2)); }
      if (next !== undefined) this.scheduleRetiredRecovery(next);
    }, delay).unref();
  }

  private acquireOwner(path: string, db: DatabaseSync): void {
    this.lease = acquireReceiptOwner(path, db);
    this.ownerId = this.lease.id;
  }

  private setWriteDurability(full: boolean): void {
    if (this.fullSync === undefined || this.fullSync === full) return;
    this.db!.exec(full ? "PRAGMA synchronous = FULL" : "PRAGMA synchronous = NORMAL");
    this.fullSync = full;
  }

  private setReceiptDurability(id: string): void {
    if (this.fullSync !== undefined) {
      this.setWriteDurability(!!receiptStatement(this.db!, "SELECT 1 FROM task_receipts WHERE id = ? AND idempotency_key IS NOT NULL").get(id));
    }
  }

  private schemaReady(db: DatabaseSync): boolean {
    const objects = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE tbl_name IN ('receipt_jobs', 'task_receipts')").all().map(r => r.name));
    if (!["receipt_jobs", "idx_task_receipts_updated", "idx_task_receipts_idempotency", "idx_task_receipts_inflight_owner",
      "idx_task_receipts_state_updated"].every(name => objects.has(name))) return false;
    const columns = new Set(db.prepare("PRAGMA table_info(task_receipts)").all().map(r => r.name));
    return [...metadataColumns, "owner_pid", "owner_id", "result_json"].every(name => columns.has(name));
  }

  private initializeSchema(db: DatabaseSync): void {
    const newReceipts = !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_receipts'").get();
    const newHandles = !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='receipt_jobs'").get();
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_receipts (
        id TEXT PRIMARY KEY,
        package_id TEXT NOT NULL,
        capability_id TEXT NOT NULL,
        protocol TEXT NOT NULL,
        dry_run INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        idempotency_key TEXT,
        request_fingerprint TEXT,
        result_json TEXT,
        owner_pid INTEGER,
        owner_id TEXT,
        error_kind TEXT,
        error TEXT,
        duration_ms INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_receipts_updated ON task_receipts(updated_at DESC);
      CREATE TABLE IF NOT EXISTS receipt_jobs (
        sequence INTEGER PRIMARY KEY,
        receipt_id TEXT NOT NULL REFERENCES task_receipts(id),
        reference TEXT NOT NULL,
        UNIQUE(receipt_id, reference)
      );
    `);
    if (newReceipts) db.exec(historyIndexSql[receiptOrderIndex]);
    if (newHandles) for (const sql of Object.values(handleHistoryIndexes)) db.exec(sql);
    const existingColumns = new Set(
      (db.prepare("PRAGMA table_info(task_receipts)").all() as Array<{ name: string }>).map(col => col.name),
    );
    for (const [colName, colType] of [
      ["idempotency_key", "TEXT"],
      ["request_fingerprint", "TEXT"],
      ["result_json", "TEXT"],
      ["owner_pid", "INTEGER"],
      ["owner_id", "TEXT"],
    ] as const) {
      if (!existingColumns.has(colName)) {
        db.exec(`ALTER TABLE task_receipts ADD COLUMN ${colName} ${colType};`);
      }
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_receipts_idempotency
      ON task_receipts(package_id, capability_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_task_receipts_inflight_owner
      ON task_receipts(owner_pid, owner_id) WHERE ${inFlight};
      CREATE INDEX IF NOT EXISTS idx_task_receipts_state_updated ON task_receipts(state, updated_at DESC);
    `);
  }

  findByIdempotencyKey(packageId: string, capabilityId: string, idempotencyKey: string): TaskReceipt | undefined {
    if (this.db) {
      const db = this.db;
      return readSnapshot(db, () => {
        const row = receiptStatement(db, `SELECT ${receiptColumns}, CASE WHEN octet_length(result_json)<=${maxResultBytes} THEN result_json END AS result_json,
          owner_pid,owner_id FROM task_receipts WHERE ${keyMatch}`).get(packageId, capabilityId, idempotencyKey) as OwnedReceiptRow | undefined;
        checkResultProof(db, row && rowToReceipt(row, false), { packageId, capabilityId, idempotencyKey }, row?.result_json);
        return row ? observeClaim(row, this.filePath, true) : undefined;
      });
    }
    const entry = this.memoryByKey({ packageId, capabilityId, idempotencyKey });
    return entry && structuredClone(entry);
  }

  private memoryByKey(key: ReceiptKey): TaskReceipt | undefined {
    const id = this.memoryKeys.get(memoryKey(key.packageId, key.capabilityId, key.idempotencyKey));
    return id === undefined ? undefined : this.memory.get(id);
  }

  releaseIdempotencyKey(id: string): void {
    this.verifyLocation();
    const now = new Date().toISOString();
    if (this.db) {
      this.setWriteDurability(true);
      this.db.prepare(`
        UPDATE task_receipts SET idempotency_key = NULL, updated_at = ?
        WHERE id = ? AND state IN ('failed', 'cancelled', 'unknown')
      `).run(now, id);
      return;
    }
    const existing = this.memory.get(id);
    if (existing?.idempotencyKey && (existing.state === "failed" || existing.state === "cancelled" || existing.state === "unknown")) {
      this.memoryKeys.delete(memoryKey(existing.packageId, existing.capabilityId, existing.idempotencyKey));
      delete existing.idempotencyKey;
      existing.updatedAt = now;
      this.evictable.add(id);
    }
  }

  private readForReplay(selector: string | ReceiptKey, fingerprint: string | undefined, allowRollback = true): TaskReceipt | undefined {
    if (this.db) return readPersistedReplay(this.db, this.filePath, selector, fingerprint, allowRollback);
    const stored = typeof selector === "string" ? this.memory.get(selector) : this.memoryByKey(selector);
    if (!stored) return;
    const receipt = receiptMetadata(stored);
    if (stored.jobs) receipt.jobs = structuredClone(stored.jobs);
    if (stored.state === "completed" && (!stored.requestFingerprint || stored.requestFingerprint === fingerprint) && stored.cachedResult !== undefined) {
      receipt.cachedResult = structuredClone(stored.cachedResult);
    }
    return receipt;
  }

  private retrySuccessor(previousId: string, key: ReceiptKey, fingerprint: string | undefined): TaskReceipt | undefined {
    let link: RetryLink | undefined;
    if (this.db) {
      if (!hasRetries(this.db)) return;
      link = receiptStatement(this.db, "SELECT receipt_id AS receiptId,scope FROM receipt_retries WHERE previous_id=?").get(previousId) as unknown as RetryLink | undefined;
    } else link = this.memoryRetries.get(previousId);
    if (!link || link.scope !== receiptKeyScope(key.packageId, key.capabilityId, key.idempotencyKey)) return;
    const receipt = this.readForReplay(link.receiptId, fingerprint);
    if (!receipt || receipt.packageId !== key.packageId || receipt.capabilityId !== key.capabilityId ||
        (receipt.idempotencyKey !== undefined && receipt.idempotencyKey !== key.idempotencyKey)) {
      throw new DaemonRequestError(503, "Incomplete retry history for task receipt " + previousId);
    }
    return receipt;
  }

  private isRetry(id: string): boolean {
    return this.db ? hasRetries(this.db) && !!receiptStatement(this.db, "SELECT 1 FROM receipt_retries WHERE receipt_id=?").get(id) : this.memoryParents.has(id);
  }

  claim(input: ReceiptInput, forceRetryUnknown = false, retryOf?: string, followExisting = false): { created: boolean; receipt: TaskReceipt } {
    this.verifyLocation();
    const key = input.idempotencyKey;
    if (retryOf !== undefined && (!key || typeof retryOf !== "string" || !retryOf.length || retryOf.length > 128)) {
      throw new DaemonRequestError(400, "A reviewed retry requires an idempotency key and a receipt ID");
    }
    if (!key) return { created: true, receipt: this.create(input) };
    const selector = { packageId: input.packageId, capabilityId: input.capabilityId, idempotencyKey: key };
    type Decision = { reuse: TaskReceipt } | { previous?: TaskReceipt };
    const select = (): Decision => {
      if (retryOf !== undefined) {
        const successor = this.retrySuccessor(retryOf, selector, input.requestFingerprint);
        if (successor) return { reuse: successor };
      }
      const prior = this.readForReplay(selector, input.requestFingerprint);
      if (retryOf !== undefined && prior?.id !== retryOf) throw new DaemonRequestError(412, "Reviewed receipt does not match this idempotency key");
      if (!prior) return {};
      if (prior.requestFingerprint && prior.requestFingerprint !== input.requestFingerprint) return { reuse: prior };
      if (((prior.state === "failed" || prior.state === "cancelled") && (!followExisting || retryOf !== undefined)) ||
          (prior.state === "unknown" && (retryOf !== undefined || (forceRetryUnknown && !this.isRetry(prior.id))))) return { previous: prior };
      return { reuse: prior };
    };
    const reserve = (decision: Decision) => {
      if ("reuse" in decision) return { created: false, receipt: decision.reuse };
      const prior = decision.previous;
      if (!prior) return { created: true, receipt: this.create(input) };
      if (this.db) {
        const row = receiptStatement(this.db, `SELECT ${receiptColumns},owner_pid,owner_id FROM task_receipts WHERE id=? AND ${inFlight}`)
          .get(prior.id) as unknown as OwnedReceiptRow | undefined;
        if (row) {
          if (!stoppedReceipt(row, receiptOwnerObserver(this.filePath, true))) throw new Error("Task receipt is still owned by a running writer");
          const proofs = new RetiredReceiptOutcomes(this.filePath, true);
          try {
            const phase = row.state as DispatchPhase, value = proofs.get(row.owner_id, rowToReceipt(row), phase, true);
            if (value && row.owner_id) {
              if (value.state !== prior.state || !writeOutcome(this.db, prior.id, row.owner_id, value, phase)) throw new Error("Could not commit the prior receipt outcome");
            } else this.db.prepare(interruptReceipt + " AND id = ?").run(new Date().toISOString(), prior.id);
          } finally { proofs.close(); }
        }
      }
      const original = this.db ? undefined : this.memory.get(prior.id);
      this.releaseIdempotencyKey(prior.id);
      let receipt: TaskReceipt;
      try { receipt = this.create(input); }
      catch (error) {
        if (original) {
          original.idempotencyKey = key;
          original.updatedAt = prior.updatedAt;
          this.memory.set(prior.id, original);
          this.memoryKeys.set(memoryKey(prior.packageId, prior.capabilityId, key), prior.id);
          this.evictable.delete(prior.id);
        }
        throw error;
      }
      const link = { receiptId: receipt.id, scope: receiptKeyScope(input.packageId, input.capabilityId, key) };
      if (this.db) saveRetry(this.db, prior.id, link);
      else {
        this.memoryRetries.set(prior.id, link);
        this.memoryParents.set(receipt.id, prior.id);
      }
      receipt.retryOf = prior.id;
      return { created: true, receipt };
    };
    const decision = this.db && retryOf !== undefined ? readSnapshot(this.db, select) : select();
    if ("reuse" in decision && decision.reuse.outcomeSource) this.scheduleRetiredRecovery(25);
    if ("reuse" in decision || !this.db) return reserve(decision);
    this.setWriteDurability(true);
    // Only reservations need the write lock. Re-read after acquiring it to arbitrate competing retries.
    return writeTransaction(this.db, () => reserve(select()), () => this.verifyLocation());
  }

  create(input: ReceiptInput): TaskReceipt {
    this.verifyLocation();
    if (this.pendingRepairs.size >= this.maxMemoryEntries) throw new Error("Receipt storage has too many unrecorded outcomes");
    const now = new Date().toISOString();
    const receipt: TaskReceipt = {
      id: input.id ?? randomUUID(),
      packageId: input.packageId,
      capabilityId: input.capabilityId,
      protocol: input.protocol,
      dryRun: input.dryRun === true,
      state: "accepted",
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.requestFingerprint ? { requestFingerprint: input.requestFingerprint } : {}),
      createdAt: now,
      updatedAt: now,
    };
    if (this.db) {
      const db = this.db, path = this.filePath;
      this.setWriteDurability(!!receipt.idempotencyKey || input.retainResult === true || input.durable === true);
      const insert = () => {
        if (path && !this.lease) this.acquireOwner(path, db);
        receiptInserter(db)(receipt, this.ownerId);
      };
      if (db.isTransaction) insert(); else writeTransaction(db, insert, () => this.verifyLocation());
    } else {
      if (this.memory.has(receipt.id) || this.memoryRetries.has(receipt.id)) throw new Error("Duplicate task receipt " + receipt.id);
      const key = receipt.idempotencyKey && memoryKey(receipt.packageId, receipt.capabilityId, receipt.idempotencyKey);
      if (key && this.memoryKeys.has(key)) throw new Error("Duplicate task receipt idempotency key");
      const stored = structuredClone(receipt);
      if (this.memory.size >= this.maxMemoryEntries) {
        const oldest = this.evictable.values().next().value;
        if (oldest === undefined) throw new Error("In-memory task receipt capacity reached; persistent receipt storage is required");
        this.evictable.delete(oldest);
        this.memory.delete(oldest);
        this.memoryMonitors.delete(oldest);
        const previous = this.memoryParents.get(oldest);
        if (previous !== undefined) this.memoryRetries.delete(previous);
        this.memoryParents.delete(oldest);
      }
      this.memory.set(receipt.id, stored);
      if (key) this.memoryKeys.set(key, receipt.id);
    }
    return receipt;
  }

  markDispatched(id: string, expected?: TaskReceipt, durable = false): void {
    this.verifyLocation();
    const now = new Date().toISOString();
    if (this.db) {
      if (durable || expected) this.setWriteDurability(durable || !!expected?.idempotencyKey); else this.setReceiptDurability(id);
      const db = this.db;
      return writeTransaction(db, () => {
        const row = expected ? undefined : receiptStatement(db, `SELECT ${receiptColumns} FROM task_receipts WHERE id=? AND owner_id=?`).get(id, this.ownerId);
        const receipt = expected ?? (row && rowToReceipt(row as unknown as ReceiptRow));
        const updated = receiptStatement(db, "UPDATE task_receipts SET state='dispatched',updated_at=? WHERE id=? AND state='accepted' AND owner_id=?").run(now, id, this.ownerId);
        if (!receipt || receipt.id !== id || updated.changes !== 1 || !receiptStatement(db, "SELECT 1 FROM task_receipts WHERE " + identityMatch +
            " AND state='dispatched' AND updated_at=? AND owner_pid=? AND owner_id=?").get(...identityValues(receipt), now, process.pid, this.ownerId)) {
          throw new Error("Could not mark task receipt " + id + " as dispatched by this writer");
        }
      }, () => this.verifyLocation());
    } else {
      const existing = this.memory.get(id);
      if (existing?.state === "accepted") {
        existing.state = "dispatched";
        existing.updatedAt = now;
        return;
      }
    }
    throw new Error("Could not mark task receipt " + id + " as dispatched by this writer");
  }

  recordJob(id: string, { packageId, capabilityId, steps, handle }: DriverJobReference): void {
    const job = { packageId, capabilityId, steps, handle };
    const reference = JSON.stringify(job);
    if (this.db) {
      this.setWriteDurability(true);
      const saved = receiptStatement(this.db, `
        INSERT INTO receipt_jobs (receipt_id, reference)
        SELECT id, ? FROM task_receipts WHERE id = ? AND state = 'dispatched' AND owner_id = ?
        ON CONFLICT(receipt_id, reference) DO UPDATE SET reference = excluded.reference
        RETURNING 1 AS recorded
      `).get(reference, id, this.ownerId);
      if (!saved) throw new Error("Task receipt is no longer dispatched by this writer");
      return;
    }
    const receipt = this.memory.get(id);
    if (receipt?.state !== "dispatched") throw new Error("Task receipt is no longer dispatched by this writer");
    const jobs = receipt.jobs ??= [];
    if (!jobs.some(item => JSON.stringify(item) === reference)) jobs.push(structuredClone(job));
  }

  private async waitForReceiptWrite<T>(kind: ReceiptWriteKind, write: () => T, signal?: AbortSignal, recheck?: () => Promise<void>): Promise<T> {
    const db = this.db, end = performance.now() + 3000;
    let lostTurnDelay = 0;
    for (;;) {
      signal?.throwIfAborted();
      if (!db) return write();
      if (this.db !== db) throw new Error("Receipt store changed while waiting for a write");
      try { return withoutBusyWait(db, write); } catch (error) {
        const remaining = end - performance.now();
        if (!sqliteBusy(error) || remaining <= 0) throw error;
        // A different process can win the lock between a successful probe and the caller's own transaction.
        if (lostTurnDelay) await delay(Math.min(remaining, lostTurnDelay), undefined, { signal });
        await this.writeWaits.wait(kind, end, error, signal);
        signal?.throwIfAborted();
        if (recheck) await recheck();
        if (performance.now() >= end) throw error;
        lostTurnDelay = lostTurnDelay ? Math.min(100, lostTurnDelay * 2) : 5;
      }
    }
  }

  reserveExecution(input: ReceiptInput, forceRetryUnknown: boolean | undefined, retryOf: string | undefined, signal?: AbortSignal, recheck?: () => Promise<void>, followExisting = false) {
    return this.waitForReceiptWrite("reservations", () => this.claim(input, forceRetryUnknown, retryOf, followExisting), signal, recheck);
  }

  /** Follow only the original admission, even if a later reviewed retry takes over the logical key. */
  async waitForExecution(original: ReceiptIdentity & Pick<TaskReceipt, "state">, timeoutMs: number, signal: AbortSignal, readOnlyPath?: string): Promise<TaskReceipt> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new RangeError("Invalid receipt join timeout");
    const timer = AbortSignal.timeout(timeoutMs), stop = AbortSignal.any([signal, timer]);
    const read = () => {
      const lookup = () => this.readForReplay(original.id, original.requestFingerprint, false);
      const current = readOnlyPath ? readJoinedReceiptFile(readOnlyPath, original.id, original.requestFingerprint)
        : this.db ? withoutBusyWait(this.db, lookup) : lookup();
      if (!current || !sameReceipt(original, current)) {
        throw new TaskReceiptError(503, "Cannot verify the original receipt while joining the call", original.id);
      }
      return current;
    };
    const terminal = (r: TaskReceipt) => r.state !== "accepted" && r.state !== "dispatched";
    try {
      const key = resultWaitKey(original);
      return await this.resultWatches.next(readOnlyPath ?? this.filePath, readOnlyPath ? JSON.stringify([readOnlyPath, key]) : key, undefined, () => {
        const receipt = read(); return terminal(receipt) ? receipt : undefined;
      }, stop);
    } catch (error) {
      signal.throwIfAborted();
      if (timer.aborted && stop.reason === timer.reason) {
        let last: TaskReceipt | undefined;
        try { last = read(); } catch (failure) { if (!sqliteBusy(failure)) throw failure; }
        if (last && terminal(last)) return last;
        const state = last?.state ?? original.state;
        throw new TaskReceiptError(408, "Timed out waiting for task receipt " + original.id + " (last observed state " + state + ")", original.id, state);
      }
      if (error instanceof DaemonRequestError) throw error;
      throw new TaskReceiptError(503, "Could not follow the original task receipt", original.id);
    }
  }

  /** Each reader selects its own original attempt. Subsequent reads share an exact identity and the requested detail options. */
  waitForHistory(selector: string | ReceiptKey, timeoutMs: number, signal: AbortSignal,
    { availableJobs = false, includeResult = false, pathIfClosed, expected }: {
      availableJobs?: boolean; includeResult?: boolean; pathIfClosed?: string; expected?: ReceiptIdentity;
    } = {}): Promise<TaskReceipt> {
    const read = (target: string | ReceiptKey) => {
      let current = this.get(target, availableJobs, includeResult, true, expected);
      if (!current && pathIfClosed && this.filePath !== pathIfClosed) {
        current = readReceiptHistory(pathIfClosed, { ...(typeof target === "string" ? { receiptId: target } : { byKey: target }), availableJobs, includeResult, expected, limit: 1 }, 0)[0];
      }
      if (expected && (!current || !sameReceipt(expected, current))) throw new TaskReceiptError(503, "Cannot verify the selected task receipt", expected.id);
      return current;
    };
    return waitForTerminalReceipt(selector, timeoutMs, signal, read, (previous, stop) => {
      const target = previous?.id ?? selector;
      const path = this.db || (previous && this.memory.has(previous.id)) ? this.filePath : pathIfClosed;
      const lookup = typeof selector === "string" ? [selector] : [selector.packageId, selector.capabilityId, selector.idempotencyKey];
      const key = JSON.stringify([path, availableJobs, includeResult, previous ? identityValues(previous) : expected ? identityValues(expected) : lookup, !!previous]);
      return this.historyWatches.next(path, key, previous && { revision: previous.state }, () => {
        const current = read(target);
        if (previous && current && !sameReceipt(previous, current)) throw new TaskReceiptError(503, "Cannot verify the original task receipt", previous.id);
        return current;
      }, stop);
    });
  }

  /** Parallel leaves of one call share the committed transition, with independent admission and cancellation. */
  prepareDispatch(receipt: TaskReceipt, durable = false) {
    let confirmed = false;
    return {
      get confirmed() { return confirmed; },
      confirm: (signal: AbortSignal, recheck?: () => Promise<void>) => this.waitForReceiptWrite("dispatches", () => {
        if (!confirmed) { this.markDispatched(receipt.id, receipt, durable); confirmed = true; }
      }, signal, recheck),
    };
  }

  recordAcceptedJob(receiptId: string, job: DriverJobReference): Promise<void> {
    return this.waitForReceiptWrite("jobRecords", () => this.recordJob(receiptId, job));
  }

  async captureJobMonitor(receipt: TaskReceipt, rootRevision: string, monitor: DriverJobMonitor) {
    const id = await this.waitForReceiptWrite("jobRecords", () => this.recordJobMonitor(receipt, rootRevision, monitor));
    return (observation: JobObservation) => this.retainJobObservation(receipt.id, id, observation);
  }

  recordJobMonitor(receipt: TaskReceipt, rootRevision: string, monitor: DriverJobMonitor): string {
    const row = prepareMonitor(receipt, rootRevision, monitor), db = this.db;
    if (db) {
      this.setWriteDurability(true);
      writeTransaction(db, () => {
        const stored = receiptStatement(db, `SELECT ${receiptColumns} FROM task_receipts WHERE id=? AND state='dispatched' AND owner_id=?`)
          .get(receipt.id, this.ownerId) as unknown as ReceiptRow | undefined;
        if (!stored) throw new Error("Only the dispatching receipt owner can record a job monitor");
        unpackMonitor(rowToReceipt(stored), row); insertMonitor(db, receipt.id, row);
      });
    } else {
      const stored = this.memory.get(receipt.id);
      if (stored?.state !== "dispatched") throw new Error("Only a dispatched receipt can record a job monitor");
      unpackMonitor(stored, row);
      const rows = this.memoryMonitors.get(receipt.id) ?? new Map<string, MonitorRow>();
      if (!rows.has(row.id)) rows.set(row.id, row);
      this.memoryMonitors.set(receipt.id, rows);
    }
    this.jobWatches.registered(this.filePath, receipt.id, row.id);
    return row.id;
  }

  private monitorReceipt(db: DatabaseSync, id: string): TaskReceipt {
    // Original stores may lack fingerprint columns and cannot contain a verified monitor.
    if (!hasJobMonitors(db)) {
      if (!db.prepare("SELECT 1 FROM task_receipts WHERE id=?").get(id)) throw new DaemonRequestError(404, "Unknown receipt: " + id);
      throw new MissingJobMonitor(id);
    }
    const row = receiptStatement(db, `SELECT ${receiptColumns} FROM task_receipts WHERE id=?`).get(id) as unknown as ReceiptRow | undefined;
    if (!row) throw new DaemonRequestError(404, "Unknown receipt: " + id);
    return rowToReceipt(row);
  }

  getJobMonitor(receiptId: string, monitorId?: string, pathIfClosed?: string, includeResult = true, immediate = false): BoundJobMonitor {
    const read = (db: DatabaseSync) => readSnapshot(db, () => {
      try {
        const receipt = this.monitorReceipt(db, receiptId);
        return unpackMonitor(receipt, readMonitorRow(db, receipt, monitorId, includeResult), includeResult);
      } catch (error) {
        if (immediate && error instanceof MissingJobMonitor &&
            (liveStatements.has(db) || db.prepare("SELECT 1 FROM pragma_table_info('task_receipts') WHERE name='owner_id'").get())) {
          const row = receiptStatement(db, "SELECT state,owner_pid,owner_id FROM task_receipts WHERE id=? AND " + inFlight).get(receiptId);
          const path = db === this.db ? this.filePath : pathIfClosed;
          if (row?.owner_pid && receiptOwnerObserver(path)(Number(row.owner_pid), row.owner_id as string | null)) {
            error.activePhase = row.state as DispatchPhase;
          }
        }
        throw error;
      }
    });
    const opened = this.db;
    if (opened) return immediate ? withoutBusyWait(opened, () => read(opened)) : read(opened);
    const receipt = this.memory.get(receiptId);
    if (receipt) {
      try {
        const monitors = this.memoryMonitors.get(receiptId), id = selectMonitor(receiptId, monitors?.keys() ?? [], monitorId), row = monitors?.get(id);
        if (!row) throw new MissingJobMonitor(receiptId, true);
        return unpackMonitor(receipt, row, includeResult);
      } catch (error) {
        if (error instanceof MissingJobMonitor && (receipt.state === "accepted" || receipt.state === "dispatched")) error.activePhase = receipt.state;
        throw error;
      }
    }
    const db = pathIfClosed && openReceiptReader(pathIfClosed);
    if (!db) throw new DaemonRequestError(404, "Unknown receipt: " + receiptId);
    try { return read(db); } finally { db.close(); }
  }

  private watchJob(receiptId: string, monitorId: string | undefined, current: BoundJobMonitor | undefined,
    pathIfClosed: string, signal: AbortSignal): Promise<BoundJobMonitor> {
    const path = this.db || this.memory.has(receiptId) ? this.filePath : resolve(pathIfClosed);
    return this.jobWatches.next(path, receiptId, monitorId, current, () => {
      try { return this.getJobMonitor(receiptId, monitorId, pathIfClosed, false, true); }
      catch (error) {
        if (!current && error instanceof MissingJobMonitor && error.activePhase) return;
        if (error instanceof DaemonRequestError || sqliteBusy(error)) throw error;
        throw new TaskReceiptError(503, "Cannot verify the recorded job monitor", receiptId);
      }
    }, signal);
  }

  waitForJobChange(current: BoundJobMonitor, pathIfClosed: string, signal: AbortSignal): Promise<BoundJobMonitor> {
    return this.watchJob(current.receiptId, current.id, current, pathIfClosed, signal);
  }

  waitForJobRegistration(receiptId: string, monitorId: string | undefined, pathIfClosed: string, signal: AbortSignal): Promise<BoundJobMonitor> {
    return this.watchJob(receiptId, monitorId, undefined, pathIfClosed, signal);
  }

  getJobWaitLoad() { return this.jobWatches.load(); }
  getReceiptWriteLoad() { return { ...this.writeWaits.load(), opens: this.opening?.waits.load().opens ?? 0 }; }
  getCallJoinLoad() {
    const load = this.resultWatches.load();
    return { subscribers: load.subscriptions, receipts: load.groups, versionReaders: load.versionReaders };
  }

  getHistoryWaitLoad() { return this.historyWatches.load(); }

  /** Add optional query indexes to an existing writable store, outside the daemon's request thread. */
  prepareJobHistoryIndexes(): Promise<boolean> {
    if (this.indexUpgrade) return this.indexUpgrade.done;
    const db = this.db, path = this.filePath;
    if (!db || !path) return Promise.resolve(false);
    try {
      const missing = withoutBusyWait(db, () => {
        const indexes = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name GLOB 'ec_job_history_*'").all().map(r => r.name));
        const wanted = [receiptOrderIndex, ...Object.keys(handleHistoryIndexes), ...(hasJobMonitors(db) ? Object.keys(monitorHistoryIndexes) : [])];
        return wanted.filter(name => !indexes.has(name));
      });
      if (!missing.length) return Promise.resolve(true);
      this.verifyLocation();
      const info = receiptConnection(db)?.id;
      if (!info) return Promise.resolve(false);
      const cancellation = new SharedArrayBuffer(4);
      const worker = new Worker(new URL("./job-history-index-worker.js", import.meta.url), { execArgv: [],
        workerData: { path, dev: info.dev, ino: info.ino, birthtimeNs: info.birthtimeNs, cancellation, missing } });
      const done = new Promise<boolean>((resolve, reject) => {
        let complete = false, failure: Error | undefined;
        worker.once("message", value => { complete = value === true; }); worker.once("error", error => { failure = error; });
        worker.once("exit", code => {
          if (this.indexUpgrade?.done === done) this.indexUpgrade = undefined;
          if (failure) reject(failure); else resolve(code === 0 && complete);
        });
      });
      this.indexUpgrade = { done, stop: () => { Atomics.store(new Int32Array(cancellation), 0, 1); worker.postMessage("stop"); } };
      return done;
    } catch (error) { return Promise.reject(error); }
  }

  pageJobs(query: unknown = {}, pathIfClosed?: string, witness?: JobHistoryWitness): JobHistoryPage {
    const page = parseJobHistory(query), local = { receipts: this.memory, monitors: this.memoryMonitors };
    return this.readJobPage(pathIfClosed, db => jobHistoryPage(db, local, page), witness);
  }

  pageJobHandles(query: unknown = {}, pathIfClosed?: string, witness?: JobHistoryWitness): JobHandlePage {
    const page = parseHandleHistory(query);
    return this.readJobPage(pathIfClosed, db => handleHistoryPage(db, this.memory, page), witness);
  }

  private readJobPage<T>(pathIfClosed: string | undefined, select: (db?: DatabaseSync) => T, witness?: JobHistoryWitness): T {
    const mismatch = () => new DaemonRequestError(503, "The local receipt history could not be matched to the running daemon");
    const snapshot = (db: DatabaseSync) => readSnapshot(db, () => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_receipts'").get()) throw new DaemonRequestError(503, "Receipt database has no task_receipts table");
      if (witness !== undefined) {
        const confirmed = witness === null ? !db.prepare("SELECT 1 FROM task_receipts LIMIT 1").get() :
          db.prepare("SELECT 1 FROM task_receipts WHERE id=? AND package_id=? AND capability_id=? AND protocol=? AND dry_run=? AND created_at=?")
            .get(witness.id, witness.packageId, witness.capabilityId, witness.protocol, Number(witness.dryRun), witness.createdAt);
        if (!confirmed) throw mismatch();
      }
      return select(db);
    });
    try {
      const opened = this.db;
      if (opened) return withoutBusyWait(opened, () => snapshot(opened));
      const reader = pathIfClosed && openReceiptReader(pathIfClosed);
      if (!reader) {
        if (witness) throw mismatch();
        return select();
      }
      try { return snapshot(reader); } finally { reader.close(); }
    } catch (error) {
      if (error instanceof DaemonRequestError) throw error;
      throw new DaemonRequestError(503, sqliteBusy(error) ? "Receipt storage is busy" : "Could not read the job history");
    }
  }

  private openJobForSave(receiptId: string, monitorId: string, pathIfClosed?: string): void {
    if (!this.db && !this.memory.has(receiptId) && pathIfClosed) {
      this.getJobMonitor(receiptId, monitorId, pathIfClosed, false);
      this.open(pathIfClosed, { recoverRetired: false });
    }
  }

  async archiveSessionJob(receiptId: string, monitorId: string, path: string, revision: string | undefined, signal?: AbortSignal): Promise<BoundJobMonitor> {
    signal?.throwIfAborted();
    if (this.db && this.filePath !== resolve(path)) throw new TaskReceiptError(503, "This receipt store cannot confirm an archive at the requested path", receiptId);
    if (this.memory.has(receiptId)) {
      this.getJobMonitor(receiptId, monitorId, undefined, true);
      await this.openWhenAvailable(path, { signal, recoverRetired: false });
    }
    signal?.throwIfAborted();
    const stored = this.getJobMonitor(receiptId, monitorId, path, true, true);
    if (stored.observationRevision !== revision) throw new TaskReceiptError(409, "The archived job observation differs from the selected record", receiptId);
    return stored;
  }

  async retainJobObservation(receiptId: string, monitorId: string, observation: JobObservation, cache = false,
    pathIfClosed?: string, signal?: AbortSignal): Promise<SavedJobObservation | undefined> {
    const record = () => this.saveJobObservation(receiptId, monitorId, observation, cache);
    if (!pathIfClosed || (this.db && !this.sessionOnly)) return this.waitForReceiptWrite("jobRecords", record, signal);
    const timer = AbortSignal.timeout(3000), stop = signal ? AbortSignal.any([signal, timer]) : timer;
    stop.throwIfAborted();
    if (this.hasSessionReceipt(receiptId)) {
      // Keep the actual observation available to this client even if migration fails.
      const revision = await this.waitForReceiptWrite("jobRecords", () => {
        record(); return this.getJobMonitor(receiptId, monitorId, undefined, false, true).observationRevision;
      }, stop);
      const durable = await this.archiveSessionJob(receiptId, monitorId, pathIfClosed, revision, stop);
      return durable.observation;
    }
    const original = inspectReceiptFiles(pathIfClosed);
    if (!original) throw new TaskReceiptError(404, "Unknown receipt for this job observation", receiptId);
    try {
      try { this.getJobMonitor(receiptId, monitorId, pathIfClosed, false, true); }
      catch (error) {
        if (!sqliteBusy(error)) throw error;
        await this.waitForJobRegistration(receiptId, monitorId, pathIfClosed, stop);
      }
      await this.openWhenAvailable(pathIfClosed, { recoverRetired: false, signal: stop, expected: original });
      return await this.waitForReceiptWrite("jobRecords", record, stop);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ReceiptDatabaseChanged) throw new TaskReceiptError(503, "Receipt database changed before recording the observation", receiptId, undefined, undefined, true);
      if (timer.aborted) throw new TaskReceiptError(503, "Receipt storage remained busy while recording the job observation", receiptId);
      throw error;
    }
  }

  saveJobObservation(receiptId: string, monitorId: string, observation: JobObservation, cache = false, pathIfClosed?: string): SavedJobObservation | undefined {
    this.openJobForSave(receiptId, monitorId, pathIfClosed);
    if (this.db) {
      const db = this.db;
      this.setWriteDurability(true);
      const confirmed = writeTransaction(db, () => {
        const receipt = this.monitorReceipt(db, receiptId), row = readMonitorRow(db, receipt, monitorId, observation.state === "completed");
        const next = nextObservation(receipt, row, observation, cache);
        if (next !== row) updateObservation(db, receiptId, next);
        return unpackMonitor(receipt, next).observation;
      });
      this.jobWatches.committed(this.filePath, receiptId, monitorId);
      return confirmed;
    }
    const receipt = this.memory.get(receiptId), monitors = this.memoryMonitors.get(receiptId), row = monitors?.get(monitorId);
    if (!receipt || !monitors || !row) throw new TaskReceiptError(404, "Unknown job monitor for this receipt", receiptId);
    const next = nextObservation(receipt, row, observation, cache);
    monitors.set(monitorId, next);
    this.jobWatches.committed(undefined, receiptId, monitorId);
    return unpackMonitor(receipt, next).observation;
  }

  finish(id: string, outcome: ReceiptOutcome): TaskReceipt | undefined {
    const value = prepareOutcome(outcome);
    if (this.db) {
      this.setReceiptDurability(id);
      const row = writeOutcome(this.db, id, this.ownerId, value);
      if (row) {
        const receipt = rowToReceipt(row); this.resultWatches.wake(resultWaitKey(receipt));
        return withJobDetails(this.db, receipt);
      }
      const existing = this.get(id);
      if (existing?.state === "accepted" || existing?.state === "dispatched") {
        throw new Error("Could not finish task receipt " + id + " as its writer");
      }
      return existing;
    }
    const existing = this.memory.get(id);
    if (!existing) return undefined;
    if (existing.state !== "accepted" && existing.state !== "dispatched") return this.get(id);
    existing.state = outcome.state;
    existing.errorKind = outcome.errorKind;
    existing.error = outcome.error ? outcome.error.slice(0, 4096) : undefined;
    existing.durationMs = outcome.durationMs;
    if (value.resultJson !== null) {
      existing.cachedResult = JSON.parse(value.resultJson);
    }
    existing.updatedAt = value.finishedAt;
    if (!existing.idempotencyKey) this.evictable.add(id);
    this.resultWatches.wake(resultWaitKey(existing));
    return this.get(id);
  }

  finishExecution(receipt: TaskReceipt, phase: DispatchPhase, outcome: ReceiptOutcome, options: { waitForWriter?: boolean; reportRetention: true }): boolean | Promise<boolean>;
  finishExecution(receipt: TaskReceipt, phase: DispatchPhase, outcome: ReceiptOutcome, options?: { waitForWriter?: boolean; durable?: boolean }): void | Promise<void>;
  finishExecution(receipt: TaskReceipt, phase: DispatchPhase, outcome: ReceiptOutcome, options: { waitForWriter?: boolean; reportRetention?: boolean; durable?: boolean } = {}): boolean | void | Promise<boolean | void> {
    if (!this.db) {
      if (this.finish(receipt.id, outcome)?.state !== outcome.state) throw new Error("Stored receipt does not match the execution outcome");
      return options.reportRetention ? this.memory.get(receipt.id)?.cachedResult !== undefined : undefined;
    }
    const db = this.db, value = prepareOutcome(outcome);
    if (this.pendingRepairs.get(receipt.id)) throw new Error("A terminal observation is already pending for this receipt");
    let ownsPhase = true;
    try {
      if (options.waitForWriter) db.exec("PRAGMA busy_timeout = 0");
      try {
        if (options.reportRetention || options.durable) this.setWriteDurability(true); else this.setReceiptDurability(receipt.id);
        if (!writeOutcome(db, receipt.id, this.ownerId, value, phase, receipt)) {
          ownsPhase = !!receiptStatement(db, "SELECT 1 FROM task_receipts WHERE id=? AND owner_id=? AND state=?").get(receipt.id, this.ownerId, phase);
          throw new Error("Could not confirm the task receipt transition");
        }
        this.resultWatches.wake(resultWaitKey(receipt));
      } finally { if (options.waitForWriter) db.exec("PRAGMA busy_timeout = 3000"); }
      return options.reportRetention ? value.resultJson !== null : undefined;
    } catch (error) {
      if (!ownsPhase) throw error;
      const pending: PendingOutcome = { receipt: receiptMetadata(receipt), phase, value, bytes: value.resultJson === null ? 0 : Buffer.byteLength(value.resultJson) };
      if (this.lease) {
        try {
          this.lease.record(receipt, phase, value);
          pending.checkpointed = true;
        } catch { /* Retain the observed result in memory while the independent store is unavailable. */ }
      }
      if (this.pendingResultBytes + pending.bytes > 16 * maxResultBytes) {
        if (pending.checkpointed) pending.spilled = true;
        value.resultJson = null; pending.bytes = 0;
      }
      this.pendingResultBytes += pending.bytes;
      this.pendingRepairs.set(receipt.id, pending);
      if (options.waitForWriter && sqliteBusy(error)) {
        // Preserve the existing three-second foreground wait while allowing the daemon to serve other requests.
        return new Promise<boolean | void>((resolve, reject) => {
          const timeout = setTimeout(() => { pending.acknowledge = undefined; reject(error); }, 3000);
          pending.acknowledge = written => {
            clearTimeout(timeout);
            if (written) resolve(options.reportRetention ? !!pending.spilled || pending.value.resultJson !== null : undefined); else reject(error);
          };
          if (!this.repairTimer || this.repairDue > performance.now() + 10) this.scheduleRepair(10, 10);
        });
      }
      if (!this.repairTimer) this.repairOutcomes(100);
      throw error;
    }
  }

  /** The call has ended. Record only what its last confirmed dispatch transition proves. */
  reconcileUnrecorded(id: string): void {
    if (!this.db) {
      const receipt = this.memory.get(id);
      if (receipt?.state === "accepted" || receipt?.state === "dispatched") {
        this.finish(id, { state: receipt.state === "accepted" ? "failed" : "unknown", errorKind: "receipt_unavailable" });
      }
      return;
    }
    if (!this.pendingRepairs.has(id)) this.pendingRepairs.set(id, null);
    if (!this.repairTimer) this.repairOutcomes(100);
  }

  private scheduleRepair(delay: number, next: number): void {
    clearTimeout(this.repairTimer);
    this.repairDue = performance.now() + delay;
    this.repairTimer = setTimeout(() => {
      this.repairTimer = undefined;
      this.repairOutcomes(next);
    }, delay).unref();
  }

  private settlePending(id: string, proof: PendingOutcome | null, written: boolean): void {
    this.pendingResultBytes -= proof?.bytes ?? 0;
    if (proof && written) this.resultWatches.wake(resultWaitKey(proof.receipt));
    if (proof?.checkpointed && written) {
      try { this.lease?.forget(id); } catch { /* A committed receipt takes precedence; retirement releases the witness. */ }
    }
    proof?.acknowledge?.(written);
  }

  private pendingValue(proof: PendingOutcome): PreparedOutcome {
    if (!proof.spilled) return proof.value;
    const saved = this.lease?.read(proof.receipt, proof.phase);
    if (!saved) throw new Error("The checkpointed result is unavailable");
    return saved;
  }

  private repairOutcomes(delay: number, closing = false): void {
    const db = this.db;
    if (!db || !this.pendingRepairs.size) return;
    const previousCount = this.pendingRepairs.size;
    try {
      // Background repair must yield to the writer holding the database lock.
      db.exec("PRAGMA busy_timeout = 0");
      try {
        this.setWriteDurability(true);
        const owned = `WHERE id = ? AND owner_id = ? AND ${inFlight}`;
        const update = db.prepare(`UPDATE task_receipts SET
          state = CASE state WHEN 'accepted' THEN 'failed' ELSE 'unknown' END,
          error_kind = 'receipt_unavailable',
          error = CASE state WHEN 'accepted' THEN 'Execution stopped before dispatch.'
            ELSE 'Execution ended before its outcome could be recorded. Verify external state before retrying.' END,
          updated_at = ?, owner_id = NULL, owner_pid = NULL ${owned}`);
        const pending = db.prepare("SELECT state FROM task_receipts " + owned);
        const count = closing ? previousCount : Math.min(8, previousCount);
        for (let i = 0; i < count; i++) {
          const [id, proof] = this.pendingRepairs.entries().next().value!;
          this.pendingRepairs.delete(id);
          try {
            const apply = () => proof ? writeOutcome(db, id, this.ownerId, this.pendingValue(proof), proof.phase, proof.receipt) : update.run(new Date().toISOString(), id, this.ownerId).changes;
            // Only re-read a spilled payload once SQLite grants the primary writer reservation.
            const written = proof?.spilled ? writeTransaction(db, apply) : apply();
            const remaining = written ? undefined : pending.get(id, this.ownerId);
            if (written || !remaining || (proof && remaining.state !== proof.phase)) {
              this.settlePending(id, proof, Boolean(written));
              continue;
            }
          } catch { /* Retry this receipt after giving other receipts a turn. */ }
          this.pendingRepairs.set(id, proof);
        }
      } finally { db.exec("PRAGMA busy_timeout = 3000"); }
    } catch { /* Storage remains unavailable. The durable reservation still belongs to this writer. */ }
    if (!closing && this.pendingRepairs.size) {
      const next = this.pendingRepairs.size < previousCount ? 100 : Math.min(5000, delay * 2);
      this.scheduleRepair(delay, next);
    }
  }

  /** Commit one receipt to the primary database. This path never dispatches a capability or transfers its key. */
  recoverReceipt(id: string, pathIfClosed?: string, expected?: ReceiptIdentity): TaskReceipt {
    if (typeof id !== "string" || !id.length || id.length > 128) throw new DaemonRequestError(400, "Invalid task receipt ID");
    const unknown = () => new DaemonRequestError(404, "Unknown receipt: " + id);
    let found = false;
    try {
      if (!this.db) {
        const reader = pathIfClosed && openReceiptReader(pathIfClosed);
        if (!reader) throw unknown();
        const original = receiptConnection(reader)!;
        try {
          readSnapshot(reader, () => {
            const projection = expected ? historyLayout(reader).projection : "1";
            const row = reader.prepare("SELECT " + projection + " FROM task_receipts WHERE id=?").get(id) as unknown as ReceiptRow | undefined;
            if (!row) throw unknown();
            if (expected) verifySelectedRow(reader, row, expected);
          });
        }
        finally { reader.close(); }
        this.open(original.path, { recoverRetired: false, expected: original.id });
      }
      this.verifyLocation();
      const db = this.db!;
      db.exec("PRAGMA busy_timeout=0");
      try {
        const select = receiptStatement(db, `SELECT ${receiptColumns},owner_pid,owner_id FROM task_receipts WHERE id=?`);
        const first = select.get(id) as unknown as OwnedReceiptRow | undefined;
        if (!first) throw unknown();
        found = true;
        if (expected) verifySelectedRow(db, first, expected);
        if (first.state !== "accepted" && first.state !== "dispatched") return this.get(id, false, false, true, expected)!;
        const pending = this.pendingRepairs.get(id);
        this.setWriteDurability(true);
        const usedPending = writeTransaction(db, () => {
          const row = select.get(id) as unknown as OwnedReceiptRow | undefined;
          if (!row) throw unknown();
          if (expected) verifySelectedRow(db, row, expected);
          if (row.state !== "accepted" && row.state !== "dispatched") return false;
          const own = !!pending && row.owner_id === this.ownerId && row.state === pending.phase;
          if (!own && !stoppedReceipt(row, receiptOwnerObserver(this.filePath, true))) {
            throw new TaskReceiptError(409, "This receipt still belongs to a running writer", id, row.state);
          }
          const proofs = new RetiredReceiptOutcomes(this.filePath, true);
          try {
            const value = own ? this.pendingValue(pending) : proofs.get(row.owner_id, rowToReceipt(row), row.state, true);
            const written = value && row.owner_id ? writeOutcome(db, id, row.owner_id, value, row.state, own ? pending!.receipt : rowToReceipt(row)) :
              receiptStatement(db, interruptReceipt + " AND id=? AND owner_pid IS ? AND owner_id IS ?").run(new Date().toISOString(), id, row.owner_pid, row.owner_id).changes;
            if (!written) throw new Error("The primary receipt update was not confirmed");
            if (expected) {
              const updated = select.get(id) as unknown as OwnedReceiptRow | undefined;
              if (!updated) throw unknown();
              verifySelectedRow(db, updated, expected);
            }
          } finally { proofs.close(); }
          return own;
        }, () => this.verifyLocation());
        if (usedPending && pending) { this.pendingRepairs.delete(id); this.settlePending(id, pending, true); }
        const receipt = this.get(id, false, false, true, expected);
        if (!receipt || receipt.outcomeSource || receipt.state === "accepted" || receipt.state === "dispatched") throw new Error("Primary receipt is not settled");
        return receipt;
      } finally { db.exec("PRAGMA busy_timeout=3000"); }
    } catch (error) {
      if (error instanceof DaemonRequestError) throw error;
      const detail = "Cannot recover task receipt: " + (error instanceof Error ? error.message : String(error));
      throw found ? new TaskReceiptError(503, detail, id) : new DaemonRequestError(503, detail);
    }
  }

  get(selector: string | ReceiptKey, availableJobs = false, includeResult = false, immediate = false, expected?: ReceiptIdentity): TaskReceipt | undefined {
    if (this.db) {
      const query = typeof selector === "string" ? { receiptId: selector } : { byKey: selector };
      const db = this.db;
      const read = () => readSnapshot(db, () => selectHistory(db, { ...query, availableJobs, includeResult, expected, limit: 1 },
        receiptColumns + ", owner_pid, owner_id", this.filePath)[0]);
      const receipt = immediate ? withoutBusyWait(db, read) : read();
      if (receipt && this.sessionOnly) receipt.receiptStorage = "session";
      return receipt;
    }
    const mem = typeof selector === "string" ? this.memory.get(selector) : this.memoryByKey(selector);
    if (!mem) return;
    if (expected && (!sameReceipt(expected, mem) || (expected.idempotencyKey && !mem.idempotencyKey &&
        this.memoryRetries.get(mem.id)?.scope !== receiptKeyScope(expected.packageId, expected.capabilityId, expected.idempotencyKey)))) {
      throw new TaskReceiptError(412, "The receipt does not match the selected attempt", expected.id);
    }
    const retryOf = this.memoryParents.get(mem.id), retriedBy = this.memoryRetries.get(mem.id)?.receiptId;
    const receipt = { ...receiptMetadata(mem), ...(retryOf && { retryOf }), ...(retriedBy && { retriedBy }) };
    receipt.receiptStorage = "session";
    if (includeResult) {
      receipt.resultAvailable = mem.state === "completed" && Object.hasOwn(mem, "cachedResult");
      if (receipt.resultAvailable) { receipt.resultEvidence = "session"; receipt.cachedResult = structuredClone(mem.cachedResult); }
    }
    for (const [i, job] of (mem.jobs ?? []).entries()) {
      const raw = JSON.stringify(job);
      includeHandle(receipt, availableJobs && Buffer.byteLength(raw) > maxResultBytes ? null : raw, i + 1, availableJobs);
    }
    const monitors = summarizeMonitorRows(receipt, this.memoryMonitors.get(mem.id)?.values() ?? [], availableJobs);
    if (monitors.length) receipt.jobMonitors = monitors;
    return receipt;
  }

  list(limit = 50, state?: TaskReceiptState): TaskReceipt[] {
    const bounded = boundedReceiptLimit(limit);
    if (this.db) {
      const db = this.db;
      const rows = readSnapshot(db, () => selectHistory(db, { limit: bounded, state }, receiptColumns + ", owner_pid, owner_id", this.filePath));
      if (this.sessionOnly) for (const r of rows) r.receiptStorage = "session";
      return rows;
    }
    return [...this.memory.values()]
      .filter(receipt => state === undefined || receipt.state === state)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, bounded)
      .map(r => ({ ...receiptMetadata(r), receiptStorage: "session" }));
  }

  close(): void {
    this.resultWatches.close();
    this.historyWatches.close();
    this.opening?.waits.close(); this.opening = undefined;
    this.writeWaits.close();
    this.indexUpgrade?.stop(); this.indexUpgrade = undefined;
    this.jobWatches.close();
    clearTimeout(this.retiredTimer); this.retiredTimer = undefined;
    this.retiredScan.cursors.clear(); this.retiredScan.afterOwner = undefined;
    clearTimeout(this.repairTimer);
    this.repairTimer = undefined;
    for (const receipt of this.memory.values()) {
      if (receipt.state === "accepted" || receipt.state === "dispatched") {
        this.finish(receipt.id, { state: "unknown", errorKind: "daemon_restarted", error: interruptedMessage });
      }
    }
    if (this.db) {
      let settled = false;
      try {
        this.repairOutcomes(0, true);
        this.db.exec("PRAGMA busy_timeout = 0");
        const own = " AND owner_pid = ? AND owner_id = ?";
        const remaining = this.db.prepare("SELECT 1 FROM task_receipts WHERE " + inFlight + own + " LIMIT 1");
        if (remaining.get(process.pid, this.ownerId)) {
          this.setWriteDurability(true);
          if (![...this.pendingRepairs.values()].some(pending => pending?.checkpointed)) {
            this.db.prepare(interruptReceipt + own).run(new Date().toISOString(), process.pid, this.ownerId);
          }
          settled = !remaining.get(process.pid, this.ownerId);
        } else settled = true;
      } catch (error) {
        // Releasing the independent writer lock also proves retirement when the main DB is unavailable.
        if (!this.lease) throw error;
      } finally {
        liveStatements.delete(this.db);
        try { this.db.close(); } finally { this.lease?.close(settled); }
        this.db = undefined;
        this.lease = undefined;
        this.fullSync = undefined;
        for (const pending of this.pendingRepairs.values()) pending?.acknowledge?.(false);
        this.pendingRepairs.clear();
        this.pendingResultBytes = 0;
      }
    }
  }
}
