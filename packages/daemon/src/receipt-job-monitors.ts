import type { DatabaseSync } from "node:sqlite";
import { canonicalJson, sha256Hex } from "@everything-connect/ir";
import type { DriverJobMonitor, JobObservation } from "@everything-connect/drivers";
import { z } from "zod";
import { DaemonRequestError, TaskReceiptError } from "./request-error.js";
import { maxResultBytes } from "./receipt-outcome.js";
import { monitorHistoryIndexes } from "./job-history-indexes.js";
import type { TaskReceipt } from "./receipt-store.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const definition = z.strictObject({ rootRevision: hash, cacheResults: z.boolean(), monitor: z.strictObject({
  packageId: z.string().min(1), capabilityId: z.string().min(1), steps: z.array(z.string().min(1)), handle: z.union([z.string().min(1), z.number()]).optional(),
  capabilityRevision: hash, proof: z.strictObject({ version: z.literal(1), nonce: z.uuid(), requestDigest: hash, method: z.enum(["GET","POST"]),
    address: z.enum(["template","response-header"]), authorization: z.boolean(), notBefore: z.number().int().nonnegative() }),
}) });
const status = z.strictObject({ state: z.enum(["completed","failed","pending","unavailable"]), observedAt: z.iso.datetime(),
  nextCheckAt: z.number().int().nonnegative().optional(), error: z.string().max(4096).optional(), httpStatus: z.number().int().min(100).max(599).optional(),
  resultDigest: hash.optional(), outputAvailable: z.boolean().optional() });
type Status = z.infer<typeof status>;
export type JobObservationSummary = Omit<Status, "resultDigest">;
export type SavedJobObservation = JobObservationSummary & { output?: unknown };
export interface JobMonitorSummary {
  id: string; packageId: string; capabilityId: string; steps: string[]; handle?: string | number;
  method: "GET" | "POST"; address: "template" | "response-header"; notBefore: number; observation?: JobObservationSummary;
}
export interface BoundJobMonitor extends z.infer<typeof definition> {
  id: string; receiptId: string; root: Pick<TaskReceipt, "packageId" | "capabilityId" | "protocol">; observation?: SavedJobObservation;
  observationRevision?: string;
}
export interface MonitorRow { id: string; descriptor: string; observation: string | null; seal: string | null; result: string | null }
export type MonitorReceipt = Pick<TaskReceipt, "id" | "packageId" | "capabilityId" | "createdAt" | "protocol" | "dryRun" | "requestFingerprint">;

export class MissingJobMonitor extends TaskReceiptError {
  activePhase?: "accepted" | "dispatched";
  constructor(receiptId: string, specific = false) {
    super(specific ? 404 : 409, specific ? "Unknown job monitor for this receipt" : "No verified job monitor was recorded for this receipt", receiptId);
  }
}

const monitorId = (r: MonitorReceipt, descriptor: string) => sha256Hex(JSON.stringify(["receipt-job-monitor/1", r.id, r.packageId, r.capabilityId,
  r.protocol, r.dryRun, r.createdAt, r.requestFingerprint ?? null, descriptor]));
const statusSeal = (id: string, text: string) => sha256Hex(JSON.stringify(["job-observation/1", id, text]));
export const jobRootRevision = (packageId: string, sessionStrategy: string, fingerprint: string) => sha256Hex(JSON.stringify([packageId, sessionStrategy, fingerprint]));
const invalid = (id: string) => new TaskReceiptError(503, "Cannot verify job observation evidence for receipt " + id, id);
export const hasJobMonitors = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='receipt_job_monitors'").get();

export function prepareMonitor(receipt: TaskReceipt, rootRevision: string, monitor: DriverJobMonitor): MonitorRow {
  const descriptor = canonicalJson(definition.parse({ rootRevision, cacheResults: !!receipt.idempotencyKey, monitor }));
  if (Buffer.byteLength(descriptor) > maxResultBytes) throw new Error("Job monitor exceeds the receipt size limit");
  return { id: monitorId(receipt, descriptor), descriptor, observation: null, seal: null, result: null };
}

function checkedStatus(row: MonitorRow, receiptId: string): Status | undefined {
  if (row.observation === null && row.seal === null) return;
  if (!row.observation || statusSeal(row.id, row.observation) !== row.seal) throw invalid(receiptId);
  const parsed = status.safeParse(JSON.parse(row.observation));
  if (!parsed.success) throw invalid(receiptId);
  return parsed.data;
}

export function unpackMonitor(receipt: MonitorReceipt, row: MonitorRow, includeResult = false): BoundJobMonitor {
  if (monitorId(receipt, row.descriptor) !== row.id) throw invalid(receipt.id);
  const value = definition.safeParse(JSON.parse(row.descriptor));
  if (!value.success) throw invalid(receipt.id);
  const bound: BoundJobMonitor = { ...value.data, id: row.id, receiptId: receipt.id,
    root: { packageId: receipt.packageId, capabilityId: receipt.capabilityId, protocol: receipt.protocol } }, observed = checkedStatus(row, receipt.id);
  if (observed) {
    const { resultDigest, ...metadata } = observed;
    bound.observationRevision = row.seal!;
    bound.observation = metadata;
    if (includeResult && metadata.outputAvailable) {
      if (row.result === null || sha256Hex(row.result) !== resultDigest) throw invalid(receipt.id);
      bound.observation.output = JSON.parse(row.result);
    }
  }
  return bound;
}

export function monitorSummary(bound: BoundJobMonitor): JobMonitorSummary {
  const { packageId, capabilityId, steps, handle, proof } = bound.monitor;
  const { output: _output, error: _error, ...observed } = bound.observation ?? {};
  return { id: bound.id, packageId, capabilityId, steps: [...steps], ...(handle !== undefined && { handle }),
    method: proof.method, address: proof.address, notBefore: proof.notBefore, ...(bound.observation && { observation: observed as JobObservationSummary }) };
}

export function insertMonitor(db: DatabaseSync, receiptId: string, row: MonitorRow): void {
  if (!hasJobMonitors(db)) {
    db.exec(`CREATE TABLE receipt_job_monitors (
    receipt_id TEXT NOT NULL REFERENCES task_receipts(id), id TEXT NOT NULL, descriptor TEXT NOT NULL,
    observation TEXT, seal TEXT, result TEXT, PRIMARY KEY(receipt_id,id)
  ) STRICT, WITHOUT ROWID`);
    for (const sql of Object.values(monitorHistoryIndexes)) db.exec(sql);
  }
  const added = db.prepare("INSERT INTO receipt_job_monitors VALUES(?,?,?,?,?,?) ON CONFLICT(receipt_id,id) DO NOTHING")
    .run(receiptId, row.id, row.descriptor, row.observation, row.seal, row.result);
  if (!db.prepare("SELECT 1 FROM receipt_job_monitors WHERE receipt_id=? AND id=? AND descriptor=?").get(receiptId, row.id, row.descriptor)) {
    throw new Error("Could not confirm the accepted job monitor");
  }
  if ((added.changes || row.observation !== null) && !db.prepare("SELECT 1 FROM receipt_job_monitors WHERE receipt_id=? AND id=? AND observation IS ? AND seal IS ? AND result IS ?")
    .get(receiptId, row.id, row.observation, row.seal, row.result)) throw new Error("Could not confirm the recorded job evidence");
}

export function monitorColumns(includeResult: boolean): string {
  return `m.id, CASE WHEN octet_length(m.descriptor)<=${maxResultBytes} THEN m.descriptor END AS descriptor,
    CASE WHEN octet_length(m.observation)>32768 THEN 'invalid' ELSE m.observation END AS observation,
    CASE WHEN octet_length(m.seal)>64 THEN 'invalid' ELSE m.seal END AS seal,
    ${includeResult ? "CASE WHEN octet_length(m.result)<="+maxResultBytes+" THEN m.result END" : "NULL"} AS result`;
}

function rows(db: DatabaseSync, receiptId: string, includeResult: boolean, id?: string): MonitorRow[] {
  if (!hasJobMonitors(db)) return [];
  const loaded = db.prepare(`SELECT ${monitorColumns(includeResult)} FROM receipt_job_monitors m WHERE receipt_id=?${id ? " AND id=?" : ""} ORDER BY id`);
  return loaded.all(...(id ? [receiptId, id] : [receiptId])) as unknown as MonitorRow[];
}

export function summarizeMonitorRows(receipt: TaskReceipt, records: Iterable<MonitorRow>, availableJobs = false): JobMonitorSummary[] {
  const summaries: JobMonitorSummary[] = [];
  for (const row of records) {
    try { summaries.push(monitorSummary(unpackMonitor(receipt, row))); }
    catch (error) {
      if (!availableJobs) throw error instanceof DaemonRequestError ? error : invalid(receipt.id);
      (receipt.jobEvidenceIssues ??= []).push({ kind: "monitor", ...(hash.safeParse(row.id).success && { monitorId: row.id }) });
    }
  }
  return summaries;
}

export function monitorSummaries(db: DatabaseSync, receipt: TaskReceipt, availableJobs = false): JobMonitorSummary[] {
  return summarizeMonitorRows(receipt, rows(db, receipt.id, false), availableJobs);
}

export function selectMonitor(receiptId: string, ids: Iterable<string>, requested?: string): string {
  if (requested !== undefined) {
    if (!hash.safeParse(requested).success) throw new DaemonRequestError(400, "Invalid job monitor ID");
    return requested;
  }
  let selected: string | undefined;
  for (const id of ids) {
    if (selected !== undefined) throw new TaskReceiptError(409, "Multiple job monitors were recorded. Select a monitor ID from this receipt", receiptId);
    selected = id;
  }
  if (!selected) throw new MissingJobMonitor(receiptId);
  return selected;
}

export function readMonitorRow(db: DatabaseSync, receipt: TaskReceipt, requested?: string, includeResult = true): MonitorRow {
  const ids = requested === undefined && hasJobMonitors(db) ? db.prepare("SELECT id FROM receipt_job_monitors WHERE receipt_id=? LIMIT 2").all(receipt.id).map(row => String(row.id)) : [];
  const selected = selectMonitor(receipt.id, ids, requested), row = rows(db, receipt.id, includeResult, selected)[0];
  if (!row) throw new MissingJobMonitor(receipt.id, true);
  return row;
}

/** A service observation is attached to the accepted leaf. It never modifies the enclosing call outcome. */
export function nextObservation(receipt: TaskReceipt, row: MonitorRow, value: JobObservation, cache: boolean): MonitorRow {
  const bound = unpackMonitor(receipt, row), prior = checkedStatus(row, receipt.id);
  if (value.state === "deferred") return row;
  let result: string | null = null, digest: string | undefined;
  if (value.state === "completed") {
    let encoded: string;
    try { encoded = canonicalJson(value.output); } catch { encoded = JSON.stringify(value.output); }
    if (typeof encoded !== "string") throw new Error("Invalid observed job result");
    digest = sha256Hex(encoded);
    if ((cache || bound.cacheResults) && Buffer.byteLength(encoded) <= maxResultBytes) result = encoded;
  }
  let next: Status = status.parse({ state: value.state, observedAt: value.observedAt,
    ...("error" in value && { error: value.error.slice(0,4096) }), ...("httpStatus" in value && { httpStatus: value.httpStatus }),
    ...("nextCheckAt" in value && { nextCheckAt: value.nextCheckAt }), ...(digest && { resultDigest: digest, outputAvailable: result !== null }) });
  if (prior?.state === "completed" || prior?.state === "failed") {
    if (next.state !== "completed" && next.state !== "failed") return row;
    if (prior.state !== next.state || prior.resultDigest !== next.resultDigest || prior.error !== next.error) {
      throw new TaskReceiptError(409, "A different terminal job observation is already recorded", receipt.id);
    }
    if (prior.outputAvailable) {
      if (row.result !== null && sha256Hex(row.result) === prior.resultDigest) return row;
      if (cache && result !== null) return { ...row, result };
      throw invalid(receipt.id);
    }
    if (result === null) return row;
    next = { ...prior, outputAvailable: true };
  } else if (prior && next.state !== "completed" && next.state !== "failed") {
    const later = next.observedAt < prior.observedAt ? prior : next;
    next = { ...later, nextCheckAt: Math.max(prior.nextCheckAt ?? 0, next.nextCheckAt ?? 0) };
  }
  const observation = JSON.stringify(next);
  return { ...row, observation, seal: statusSeal(row.id, observation), result };
}

export function updateObservation(db: DatabaseSync, receiptId: string, row: MonitorRow): void {
  const saved = db.prepare("UPDATE receipt_job_monitors SET observation=?,seal=?,result=? WHERE receipt_id=? AND id=? AND descriptor=?")
    .run(row.observation, row.seal, row.result, receiptId, row.id, row.descriptor);
  if (saved.changes !== 1 || !db.prepare("SELECT 1 FROM receipt_job_monitors WHERE receipt_id=? AND id=? AND descriptor=? AND observation=? AND seal=? AND result IS ?")
    .get(receiptId, row.id, row.descriptor, row.observation, row.seal, row.result)) throw new Error("Job observation was not confirmed by receipt storage");
}
