import type { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "@everything-connect/ir";
import { z } from "zod";
import { hasJobMonitors, monitorColumns, unpackMonitor, type MonitorReceipt, type MonitorRow } from "./receipt-job-monitors.js";
import { DaemonRequestError } from "./request-error.js";
import { jobFieldSql, jobStateSql, receiptOrderIndex } from "./job-history-indexes.js";

export const jobHistoryStates = ["open", "all", "accepted", "pending", "unavailable", "completed", "failed"] as const;
const querySchema = z.strictObject({ state: z.enum(jobHistoryStates).default("open"), limit: z.number().int().min(1).max(100).default(30),
  packageId: z.string().min(1).max(1024).optional(), capabilityId: z.string().min(1).max(1024).optional(),
  handle: z.string().min(1).max(512 * 1024).optional(), cursor: z.string().min(1).max(2048).optional() });
export type JobHistoryQuery = z.input<typeof querySchema>;
export interface JobHistoryItem {
  receiptId: string; receiptCreatedAt: string; rootPackageId: string; rootCapabilityId: string;
  monitorId: string; packageId: string; capabilityId: string; steps: string[]; handle?: string | number;
  state: Exclude<typeof jobHistoryStates[number], "all" | "open">; method: "GET" | "POST";
  observedAt?: string; nextCheckAt?: number; outputAvailable?: boolean;
}
export interface JobHistoryPage {
  items: JobHistoryItem[]; unreadable?: { receiptId: string; monitorId: string }[]; nextCursor?: string;
}
const position = z.tuple([z.iso.datetime(), z.string().min(1).max(128), z.string().regex(/^[a-f0-9]{64}$/)]);
type Position = z.infer<typeof position>;
interface Entry { key: Position; item?: JobHistoryItem; bytes: number }
export interface MemoryJobHistory { receipts: ReadonlyMap<string, MonitorReceipt>; monitors: ReadonlyMap<string, ReadonlyMap<string, MonitorRow>> }
const maxPageBytes = 1024 * 1024;

export function parseJobHistory(input: unknown) {
  const parsed = querySchema.safeParse(input);
  if (!parsed.success) throw new DaemonRequestError(400, "Invalid job history filters or page size");
  const query = parsed.data, { state, packageId, capabilityId, handle, cursor } = query;
  const scope = sha256Hex(JSON.stringify(["job-history/1", state, packageId ?? null, capabilityId ?? null, handle ?? null]));
  let after: Position | undefined;
  if (cursor !== undefined) {
    try {
      const bytes = Buffer.from(cursor, "base64url");
      if (bytes.toString("base64url") !== cursor) throw new Error();
      after = z.tuple([z.literal(scope), position]).parse(JSON.parse(bytes.toString("utf8")))[1];
    } catch { throw new DaemonRequestError(400, "Invalid job cursor for these filters"); }
  }
  return { ...query, after, scope };
}
type Page = ReturnType<typeof parseJobHistory>;
const textOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const compare = (a: Position, b: Position) => textOrder(b[0], a[0]) || textOrder(b[1], a[1]) || textOrder(b[2], a[2]);
const lostAnchor = () => new DaemonRequestError(409, "Job history cursor is unavailable. Refresh from the first page");

function entry(receipt: MonitorReceipt, row: MonitorRow, query: Page): Entry | undefined {
  const key: Position = [receipt.createdAt, receipt.id, row.id];
  if (!position.safeParse(key).success) throw new DaemonRequestError(503, "Cannot identify a job history record");
  try {
    const { monitor, observation } = unpackMonitor(receipt, row), state = observation?.state ?? "accepted";
    if ((query.state === "open" && (state === "completed" || state === "failed")) ||
        (query.state !== "all" && query.state !== "open" && query.state !== state) ||
        (query.packageId !== undefined && query.packageId !== monitor.packageId) || (query.capabilityId !== undefined && query.capabilityId !== monitor.capabilityId) ||
        (query.handle !== undefined && (monitor.handle === undefined || String(monitor.handle) !== query.handle))) return;
    const item: JobHistoryItem = { receiptId: receipt.id, receiptCreatedAt: receipt.createdAt, rootPackageId: receipt.packageId, rootCapabilityId: receipt.capabilityId,
      monitorId: row.id, packageId: monitor.packageId, capabilityId: monitor.capabilityId, steps: monitor.steps, handle: monitor.handle, state, method: monitor.proof.method,
      observedAt: observation?.observedAt, nextCheckAt: observation ? observation.nextCheckAt : monitor.proof.notBefore, outputAvailable: observation?.outputAvailable };
    return { key, item, bytes: Buffer.byteLength(JSON.stringify(item)) };
  } catch { return { key, bytes: Buffer.byteLength(receipt.id) + Buffer.byteLength(row.id) + 40 }; }
}

function memoryEntries(source: MemoryJobHistory, page: Page): Entry[] {
  const keys: Position[] = [];
  for (const [receiptId, rows] of source.monitors) {
    const r = source.receipts.get(receiptId);
    if (!r) throw new DaemonRequestError(503, "Cannot find the owner of recorded job evidence");
    for (const id of rows.keys()) {
      const key: Position = [r.createdAt, r.id, id];
      if (!page.after || compare(key, page.after) > 0) keys.push(key);
    }
  }
  keys.sort(compare);
  const results: Entry[] = []; let bytes = 0;
  for (const [, receipt, id] of keys) {
    const value = entry(source.receipts.get(receipt)!, source.monitors.get(receipt)!.get(id)!, page);
    if (value) { results.push(value); bytes += value.bytes; }
    if (results.length > page.limit || (bytes > maxPageBytes && results.length > 1)) break;
  }
  return results;
}

// Guard JSON extraction on old or damaged evidence. Selected records are checked against their receipt and seal before disclosure.
const stateValue = jobStateSql("m.");
const field = (name: "packageId" | "capabilityId" | "handle") => jobFieldSql(name, "m.");
const joinOwner = " FROM receipt_job_monitors m JOIN task_receipts r ON r.id=m.receipt_id";

function databaseEntries(db: DatabaseSync, page: Page, shadowed: ReadonlyMap<string, MonitorReceipt>): Entry[] {
  const where: string[] = [], bindings: (string | number)[] = [];
  const indexes = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name GLOB 'ec_job_history_*'").all().map(r => r.name));
  const selective = page.handle !== undefined ? "ec_job_history_handle" : page.packageId ? "ec_job_history_leaf" :
    page.state !== "all" && page.state !== "completed" ? "ec_job_history_state" : undefined;
  const byTime = !selective && indexes.has(receiptOrderIndex);
  const from = byTime ? " FROM task_receipts r INDEXED BY " + receiptOrderIndex + " CROSS JOIN receipt_job_monitors m ON m.receipt_id=r.id" :
    selective && indexes.has(selective) ? " FROM receipt_job_monitors m INDEXED BY " + selective + " CROSS JOIN task_receipts r ON r.id=m.receipt_id" : joinOwner;
  if (page.state === "open") where.push(stateValue + " IN ('accepted','pending','unavailable')");
  else if (page.state !== "all") { where.push(stateValue + "=?"); bindings.push(page.state); }
  for (const key of ["packageId", "capabilityId"] as const) if (page[key] !== undefined) { where.push(field(key) + "=?"); bindings.push(page[key]); }
  if (page.handle !== undefined) {
    const number = Number(page.handle), numeric = Number.isFinite(number) && String(number) === page.handle;
    where.push(field("handle") + (numeric ? " IN (?,?)" : "=?")); bindings.push(page.handle); if (numeric) bindings.push(number);
  }
  if (page.after) {
    if (byTime) { where.push("(r.created_at,r.id)<=(?,?)"); bindings.push(page.after[0], page.after[1]); }
    where.push("(r.created_at,r.id,m.id)<(?,?,?)"); bindings.push(...page.after);
  }
  if (shadowed.size) { where.push("m.receipt_id NOT IN (SELECT value FROM json_each(?))"); bindings.push(JSON.stringify([...shadowed.keys()])); }
  const sql = "SELECT " + monitorColumns(false) + ",m.receipt_id,r.created_at,r.package_id,r.capability_id,r.protocol,r.dry_run,r.request_fingerprint" +
    from + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY r.created_at DESC,r.id DESC,m.id DESC LIMIT ?";
  const results: Entry[] = []; let bytes = 0;
  for (const row of db.prepare(sql).iterate(...bindings, page.limit + 1)) {
    const receipt: MonitorReceipt = { id: String(row.receipt_id), createdAt: String(row.created_at), packageId: String(row.package_id),
      capabilityId: String(row.capability_id), protocol: String(row.protocol), dryRun: row.dry_run === 1, requestFingerprint: row.request_fingerprint as string | undefined };
    const value = entry(receipt, row as unknown as MonitorRow, page);
    if (value) { results.push(value); bytes += value.bytes; }
    if (bytes > maxPageBytes && results.length > 1) break;
  }
  return results;
}

/** Page by immutable receipt creation order. A continuation remains usable when an anchor's observed state changes. */
export function jobHistoryPage(db: DatabaseSync | undefined, source: MemoryJobHistory, page: Page): JobHistoryPage {
  if (db && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_receipts'").get()) throw new DaemonRequestError(503, "Receipt database has no task_receipts table");
  const hasMonitors = db && hasJobMonitors(db);
  if (page.after) {
    const [created, receipt, id] = page.after, local = source.receipts.get(receipt);
    const present = local ? local.createdAt === created && source.monitors.get(receipt)?.has(id) :
      hasMonitors && db.prepare("SELECT 1" + joinOwner + " WHERE m.receipt_id=? AND m.id=? AND r.created_at=?").get(receipt, id, created);
    if (!present) throw lostAnchor();
  }
  const rows = memoryEntries(source, page);
  if (hasMonitors) rows.push(...databaseEntries(db, page, source.receipts));
  rows.sort((a, b) => compare(a.key, b.key));
  const result: JobHistoryPage = { items: [] }; let count = 0, bytes = 0, last: Position | undefined;
  for (const row of rows) {
    if (last && (count === page.limit || bytes + row.bytes > maxPageBytes)) {
      result.nextCursor = Buffer.from(JSON.stringify([page.scope, last])).toString("base64url"); break;
    }
    if (row.item) result.items.push(row.item);
    else (result.unreadable ??= []).push({ receiptId: row.key[1], monitorId: row.key[2] });
    last = row.key; count++; bytes += row.bytes;
  }
  return result;
}
