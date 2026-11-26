import type { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "@everything-connect/ir";
import { z } from "zod";
import { addHandleFilter, decodeJobCursor, encodeJobCursor, jobPageFields, jobTextOrder, maxJobPageBytes, missingJobAnchor } from "./job-history-page.js";
import { maxResultBytes } from "./receipt-outcome.js";
import { handleFieldSql, receiptOrderIndex } from "./job-history-indexes.js";
import { DaemonRequestError } from "./request-error.js";
import type { TaskReceipt } from "./receipt-store.js";

const schema = z.strictObject(jobPageFields);
const reference = z.object({ packageId: z.string().min(1), capabilityId: z.string().min(1), steps: z.array(z.string()), handle: z.union([z.string(), z.number()]) });
const anchorSchema = z.tuple([z.iso.datetime(), z.string().min(1).max(128), z.number().int().positive(), z.union([z.literal("oversized"), z.string().regex(/^[a-f0-9]{64}$/)])]);
export type JobHandleQuery = z.input<typeof schema>;
export type JobHandleItem = z.infer<typeof reference> & { receiptId: string; receiptCreatedAt: string; rootPackageId: string; rootCapabilityId: string };
export interface JobHandlePage { items: JobHandleItem[]; unreadable?: { receiptId: string; ordinal: number }[]; nextCursor?: string; source?: "local-receipts" }

export function parseHandleHistory(input: unknown) {
  const valid = schema.safeParse(input);
  if (!valid.success) throw new DaemonRequestError(400, "Invalid saved handle filters or page size");
  const q = valid.data, scope = sha256Hex(JSON.stringify(["receipt-handles/1", q.packageId ?? null, q.capabilityId ?? null, q.handle ?? null]));
  return { ...q, scope, after: decodeJobCursor(q.cursor, scope, anchorSchema) };
}
type Page = ReturnType<typeof parseHandleHistory>;
type Owner = Pick<TaskReceipt, "id" | "createdAt" | "packageId" | "capabilityId">;
interface Entry { owner: Owner; order: bigint; local: boolean; tag: string; bytes: number; item?: JobHandleItem }
const tag = (raw: string | null) => raw === null ? "oversized" : sha256Hex(raw);
const compareOwners = (a: Owner, b: Owner) => jobTextOrder(b.createdAt, a.createdAt) || jobTextOrder(b.id, a.id);
const safeReference = "CASE WHEN octet_length(j.reference)<=" + maxResultBytes + " THEN j.reference END";

export function readRecordedHandle(raw: string | null): z.infer<typeof reference> | undefined {
  try { if (raw !== null) return reference.parse(JSON.parse(raw)); } catch { /* The caller reports the affected record. */ }
}

function collect(owner: Owner, raw: string | null, order: bigint, local: boolean, q: Page): Entry | undefined {
  const ref = readRecordedHandle(raw);
  if (!ref) return { owner, order, local, tag: tag(raw), bytes: 160 };
  if ((q.packageId && ref.packageId !== q.packageId) || (q.capabilityId && ref.capabilityId !== q.capabilityId) ||
      (q.handle !== undefined && String(ref.handle) !== q.handle)) return;
  const item = { receiptId: owner.id, receiptCreatedAt: owner.createdAt, rootPackageId: owner.packageId, rootCapabilityId: owner.capabilityId, ...ref };
  return { owner, order, local, tag: tag(raw), item, bytes: Buffer.byteLength(JSON.stringify(item)) };
}

function boundedReference(value: unknown) {
  const raw = JSON.stringify(value);
  return Buffer.byteLength(raw) <= maxResultBytes ? raw : null;
}

/** Legacy references are only evidence of a service handle. No status, monitor or output is inferred. */
export function handleHistoryPage(db: DatabaseSync | undefined, memory: ReadonlyMap<string, TaskReceipt>, q: Page): JobHandlePage {
  const hasTable = db && !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='receipt_jobs'").get();
  let afterSequence = 0n;
  if (q.after) {
    const [created, id, ordinal, token] = q.after, owner = memory.get(id);
    if (owner) {
      const ref = owner.jobs?.[ordinal - 1];
      if (!ref || owner.createdAt !== created || tag(boundedReference(ref)) !== token) throw missingJobAnchor();
    } else {
      const row = hasTable && db.prepare("SELECT CAST(j.sequence AS TEXT) AS seq," + safeReference + " AS ref FROM receipt_jobs j JOIN task_receipts r ON r.id=j.receipt_id " +
        "WHERE j.receipt_id=? AND r.created_at=? ORDER BY j.sequence LIMIT 1 OFFSET ?").get(id, created, ordinal - 1);
      if (!row || tag(row.ref as string | null) !== token) throw missingJobAnchor();
      afterSequence = BigInt(String(row.seq));
    }
  }
  const rows: Entry[] = []; let bytes = 0;
  const owners = [...memory.values()].filter(r => r.jobs?.length).sort(compareOwners);
  local: for (const r of owners) {
    if (q.after && (r.createdAt > q.after[0] || (r.createdAt === q.after[0] && jobTextOrder(r.id, q.after[1]) > 0))) continue;
    const refs = r.jobs!, last = q.after?.[1] === r.id ? Math.min(q.after[2] - 1, refs.length) : refs.length;
    for (let i = last - 1; i >= 0; i--) {
      const hit = collect(r, boundedReference(refs[i]), BigInt(i + 1), true, q);
      if (hit) { rows.push(hit); bytes += hit.bytes; }
      if (rows.length > q.limit || (rows.length > 1 && bytes > maxJobPageBytes)) break local;
    }
  }
  if (hasTable) {
    const where: string[] = [], args: (string | number | bigint)[] = [];
    const indexes = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name GLOB 'ec_job_history_*'").all().map(r => r.name));
    const selective = q.handle !== undefined ? "ec_job_history_ref_handle" : q.packageId ? "ec_job_history_ref_leaf" : undefined;
    const byTime = !selective && indexes.has(receiptOrderIndex);
    const from = byTime ? " FROM task_receipts r INDEXED BY " + receiptOrderIndex + " CROSS JOIN receipt_jobs j ON j.receipt_id=r.id" :
      selective && indexes.has(selective) ? " FROM receipt_jobs j INDEXED BY " + selective + " CROSS JOIN task_receipts r ON r.id=j.receipt_id" :
        " FROM receipt_jobs j JOIN task_receipts r ON r.id=j.receipt_id";
    for (const name of ["packageId", "capabilityId"] as const) if (q[name]) { where.push(handleFieldSql(name, "j.") + "=?"); args.push(q[name]); }
    if (q.handle !== undefined) addHandleFilter(handleFieldSql("handle", "j."), q.handle, where, args);
    if (q.after) {
      if (byTime) { where.push("(r.created_at,r.id)<=(?,?)"); args.push(q.after[0], q.after[1]); }
      where.push("(r.created_at,r.id,j.sequence)<(?,?,?)"); args.push(q.after[0], q.after[1], afterSequence);
    }
    if (memory.size) { where.push("r.id NOT IN (SELECT value FROM json_each(?))"); args.push(JSON.stringify([...memory.keys()])); }
    const select = "SELECT CAST(j.sequence AS TEXT) AS seq," + safeReference + " AS ref,r.id,r.created_at,r.package_id,r.capability_id" + from +
      (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY r.created_at DESC,r.id DESC,j.sequence DESC LIMIT ?";
    let diskBytes = 0, count = 0;
    for (const r of db.prepare(select).iterate(...args, q.limit + 1)) {
      const owner = { id: String(r.id), createdAt: String(r.created_at), packageId: String(r.package_id), capabilityId: String(r.capability_id) };
      const hit = collect(owner, r.ref as string | null, BigInt(String(r.seq)), false, q);
      if (hit) { rows.push(hit); diskBytes += hit.bytes; count++; }
      if (count > 1 && diskBytes > maxJobPageBytes) break;
    }
  }
  rows.sort((a, b) => compareOwners(a.owner, b.owner) || (a.order > b.order ? -1 : a.order < b.order ? 1 : 0));
  const ordinal = (row: Entry) => row.local ? Number(row.order) : Number(db!.prepare("SELECT count(*) AS n FROM receipt_jobs WHERE receipt_id=? AND sequence<=?").get(row.owner.id, row.order)!.n);
  const page: JobHandlePage = { items: [] }; let last: Entry | undefined, count = 0; bytes = 0;
  for (const row of rows) {
    if (last && (count >= q.limit || bytes + row.bytes > maxJobPageBytes)) {
      page.nextCursor = encodeJobCursor(q.scope, [last.owner.createdAt, last.owner.id, ordinal(last), last.tag]); break;
    }
    if (row.item) page.items.push(row.item);
    else (page.unreadable ??= []).push({ receiptId: row.owner.id, ordinal: ordinal(row) });
    last = row; count++; bytes += row.bytes;
  }
  return page;
}
