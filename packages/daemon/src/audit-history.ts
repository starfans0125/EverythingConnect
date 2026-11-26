import type { DatabaseSync } from "node:sqlite";
import { verifyAuditCheckpoint, type AuditCheckpointView } from "./audit-checkpoint.js";
import type { PreparedAudit } from "./audit-store.js";
import type { AuditEntry, AuditFilter, AuditSnapshot } from "./safety-guard.js";

export function summarizeAudit(entry: AuditEntry) {
  return { id: entry.id, receiptId: entry.receiptId, packageId: entry.packageId, capabilityId: entry.capabilityId,
    protocol: entry.protocol, safetyLevel: entry.safetyLevel, dryRun: entry.dryRun, status: entry.status, observedOutcome: entry.observedOutcome, timestamp: entry.timestamp,
    completedAt: entry.completedAt, durationMs: entry.durationMs, evidenceCount: entry.evidenceUsed.length, auditSource: entry.auditSource };
}

const fields = { auditId: "id", receiptId: "receiptId", packageId: "packageId", capabilityId: "capabilityId", protocol: "protocol", status: "status" } as const;
export function matchesAudit(entry: AuditEntry, filter: AuditFilter): boolean {
  return Object.entries(fields).every(([key, field]) => {
    const wanted = filter[key as keyof typeof fields];
    return wanted === undefined || entry[field] === wanted;
  });
}
type Item = { order: bigint; id: string; item: AuditEntry };
const newest = (a: { order: bigint; id: string }, b: { order: bigint; id: string }) =>
  a.order > b.order ? -1 : a.order < b.order ? 1 : a.id === b.id ? 0 : a.id > b.id ? -1 : 1;

function primaryEntries(db: DatabaseSync, filter: AuditFilter, limit: number, lower?: bigint): Item[] {
  if (!limit) return [];
  const terms: string[] = [], params: (string | bigint)[] = [];
  if (lower !== undefined) { terms.push("sequence>=?"); params.push(lower); }
  for (const [key, field] of Object.entries(fields)) {
    const wanted = filter[key as keyof typeof fields];
    if (wanted !== undefined) { terms.push("json_extract(entry,'$." + field + "')=?"); params.push(wanted); }
  }
  if (filter.auditId || filter.receiptId || filter.packageId) terms.push("json_valid(entry)");
  const sql = "SELECT sequence,entry FROM audit_entries" + (terms.length ? " WHERE " + terms.join(" AND ") : "") + " ORDER BY sequence DESC LIMIT ?";
  const query = db.prepare(sql); query.setReadBigInts(true);
  return query.all(...params, limit).map(row => ({ order: row.sequence as bigint, id: "", item: JSON.parse(String(row.entry)) as AuditEntry }));
}

/** Rank the retained history before applying the user's filter. Only materialize candidate payloads. */
export function auditHistoryView(db: DatabaseSync, capacity: number, floor: bigint, pending: AuditCheckpointView | undefined,
  memory: ReadonlyMap<string, PreparedAudit>, filter: AuditFilter): AuditEntry[] {
  const limit = Math.min(capacity, Math.max(0, filter.limit ?? capacity));
  if (!limit || filter.status === "pending-approval") return [];
  const heads = pending?.heads(capacity) ?? [];
  if (!heads.length && !memory.size) {
    // Old or concurrently opened writers can have different capacities.
    let lower: bigint | undefined;
    if (Object.keys(fields).some(k => filter[k as keyof typeof fields] !== undefined)) {
      const boundary = db.prepare("SELECT sequence FROM audit_entries ORDER BY sequence DESC LIMIT 1 OFFSET ?");
      boundary.setReadBigInts(true); lower = boundary.get(capacity - 1)?.sequence as bigint | undefined;
    }
    return primaryEntries(db, filter, limit, lower).map(r => r.item);
  }
  type Extra = { order: bigint; id: string; source: "writer-checkpoint" | "session" };
  const extras = new Map<string, Extra>();
  const primary = db.prepare("SELECT 1 FROM audit_entries WHERE json_valid(entry) AND json_extract(entry,'$.id')=? LIMIT 1");
  const equal = db.prepare("SELECT min(entry=?) AS same FROM audit_entries WHERE json_valid(entry) AND json_extract(entry,'$.id')=?");
  const copies = db.prepare("SELECT entry FROM audit_entries WHERE json_valid(entry) AND json_extract(entry,'$.id')=?");
  function conflictingPrimary(id: string, original: string): boolean {
    if (equal.get(original, id)?.same !== 0) return false;
    if (matchesAudit(JSON.parse(original), filter)) return true;
    for (const copy of copies.iterate(id)) if (matchesAudit(JSON.parse(String(copy.entry)), filter)) return true;
    return false;
  }
  function include(ref: Extra) {
    if (ref.order <= floor) return;
    const load = () => {
      if (ref.source === "session") return memory.get(ref.id)!.encoded;
      const row = pending!.get(ref.id)!; verifyAuditCheckpoint(row); return row.encoded;
    };
    if (primary.get(ref.id)) {
      if (filter.auditId && filter.auditId !== ref.id) return;
      if (conflictingPrimary(ref.id, load())) throw new Error("Conflicting audit observations for " + ref.id);
    } else if (!extras.has(ref.id)) extras.set(ref.id, ref);
    else if (!filter.auditId || filter.auditId === ref.id) {
      const local = memory.get(ref.id)!, checkpoint = pending!.get(ref.id)!;
      if (local.encoded !== checkpoint.encoded &&
          (matchesAudit(verifyAuditCheckpoint(checkpoint), filter) || matchesAudit(JSON.parse(local.encoded), filter))) {
        throw new Error("Conflicting pending audit " + ref.id);
      }
    }
  }
  for (const h of heads) include({ ...h, source: "writer-checkpoint" });
  for (const m of memory.values()) include({ id: m.id, order: m.order, source: "session" });
  const sequence = db.prepare("SELECT sequence FROM audit_entries ORDER BY sequence DESC LIMIT ?"); sequence.setReadBigInts(true);
  const ranks: { order: bigint; id: string; extra?: Extra }[] = sequence.all(capacity).map(row => ({ order: row.sequence as bigint, id: "" }));
  for (const extra of extras.values()) ranks.push({ order: extra.order, id: extra.id, extra });
  const kept = ranks.sort(newest).slice(0, capacity);
  let lower: bigint | undefined;
  for (const row of kept) if (!row.extra) lower = row.order;
  const items = lower !== undefined ? primaryEntries(db, filter, limit, lower) : [];
  let extraCount = 0;
  for (const { extra } of kept) {
    if (!extra || (filter.auditId && filter.auditId !== extra.id)) continue;
    const item = extra.source === "session" ? JSON.parse(memory.get(extra.id)!.encoded) as AuditEntry : verifyAuditCheckpoint(pending!.get(extra.id)!);
    if (matchesAudit(item, filter)) {
      items.push({ order: extra.order, id: extra.id, item: { ...item, auditSource: extra.source } });
      if (++extraCount === limit) break;
    }
  }
  return items.sort(newest).slice(0, limit).map(row => row.item);
}

export function mergeAuditSnapshot(session: AuditSnapshot, saved: AuditEntry[], limit?: number): AuditSnapshot {
  if (!session.entries.length) return { ...session, entries: saved };
  if (!saved.length) return session;
  const ids = new Set(saved.map(entry => entry.id));
  const finished = (entry: AuditEntry) => entry.completedAt ? Date.parse(entry.completedAt) : Date.parse(entry.timestamp) + entry.durationMs;
  const entries = [...saved, ...session.entries.filter(entry => !ids.has(entry.id))].sort((a, b) => finished(b) - finished(a));
  return { ...session, entries: entries.slice(0, limit) };
}
