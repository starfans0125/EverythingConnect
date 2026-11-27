import type { DatabaseSync } from "node:sqlite";
import { verifyAuditCheckpoint, type AuditCheckpointView } from "./audit-checkpoint.js";
import type { PreparedAudit } from "./audit-store.js";
import type { AuditEntry, AuditFilter, AuditSnapshot } from "./safety-guard.js";

import { approvalHeader, auditFields as fields, isAuditEntry, matchesAudit, type AuditDetail, type AuditListItem, type AuditOverview, type AuditSelection } from "./audit-view.js";
import { DaemonRequestError } from "./request-error.js";
import { auditListItem, auditProofLayout, readPrimaryObservation, readPrimarySummary, type AuditProofLayout, type PrimaryObservation } from "./audit-primary-proof.js";
export { matchesAudit, summarizeAudit } from "./audit-view.js";

export { auditListItem } from "./audit-primary-proof.js";
export interface AuditProjection<T> {
  compact: boolean;
  primary: (row: PrimaryObservation, storeId: string | undefined) => T;
  project: (entry: AuditEntry) => T;
  fromSummary?: (item: AuditListItem) => T;
}
export const fullAudit: AuditProjection<AuditEntry> = { compact: false, primary: readPrimaryObservation, project: entry => entry };
export const compactAudit: AuditProjection<AuditListItem> = { compact: true, primary: readPrimarySummary, project: auditListItem, fromSummary: item => item };

export function summarizeAuditSnapshot(snapshot: AuditSnapshot, filter: AuditFilter): AuditOverview {
  const receipts = new Map(snapshot.entries.map(entry => [entry.id, entry.receiptId]));
  return { format: "ec-audit-overview/1", entries: snapshot.entries.map(auditListItem),
    pendingApprovals: snapshot.pendingApprovals.filter(p => !filter.receiptId || (p.receiptId ?? receipts.get(p.id)) === filter.receiptId)
      .map(p => approvalHeader(p, p.receiptId ?? receipts.get(p.id))),
    ...(snapshot.notificationIssue && { notificationIssue: snapshot.notificationIssue }) };
}

export function selectedAudit(entry: AuditEntry | undefined, selection: AuditSelection): AuditDetail {
  if (!entry) throw new DaemonRequestError(404, "No retained audit matches " + selection.auditId);
  if (!isAuditEntry(entry) || !matchesAudit(entry, selection)) throw new DaemonRequestError(502, "Received a different audit observation");
  const { entryRevision } = auditListItem(entry);
  if (selection.entryRevision !== undefined && selection.entryRevision !== entryRevision) throw new DaemonRequestError(412, "The selected audit observation has changed");
  return { format: "ec-audit-detail/1", entryRevision, entry };
}

type Item<T> = { order: bigint; id: string; item: T };
const newest = (a: { order: bigint; id: string }, b: { order: bigint; id: string }) =>
  a.order > b.order ? -1 : a.order < b.order ? 1 : a.id === b.id ? 0 : a.id > b.id ? -1 : 1;

function selection(table: string, column: string, filter: AuditFilter, lower?: bigint, floor?: bigint) {
  const terms: string[] = [], params: (string | bigint)[] = [];
  if (lower !== undefined) { terms.push("sequence>=?"); params.push(lower); }
  if (floor !== undefined) { terms.push("sequence>?"); params.push(floor); }
  const selectors = Object.entries(fields).filter(([key]) => filter[key as keyof typeof fields] !== undefined);
  if (selectors.length) terms.push("json_valid(" + column + ")");
  for (const [key, field] of selectors) {
    terms.push("json_extract(" + column + ",'$." + field + "')=?"); params.push(filter[key as keyof typeof fields]!);
  }
  return { sql: "SELECT sequence FROM " + table + (terms.length ? " WHERE " + terms.join(" AND ") : ""), params };
}

export function primaryEntries<T>(db: DatabaseSync, filter: AuditFilter, limit: number, lower: bigint | undefined,
  storeId: string | undefined, layout: AuditProofLayout, floor: bigint, projection: AuditProjection<T>): Item<T>[] {
  if (!limit) return [];
  const data = selection("audit_entries", "entry", filter, lower);
  // Look up both the current and originally recorded identity. A moved or missing row cannot turn into an empty lookup.
  const proof = layout.proofs ? selection("audit_primary_proofs", "summary", filter, lower, floor) : undefined;
  const selected = data.sql + (proof ? " UNION " + proof.sql : "") + " ORDER BY sequence DESC LIMIT ?";
  const compact = projection.compact && layout.proofs && layout.marker && layout.projectionVersion !== undefined;
  // Any SQL edit invalidates the token. A schema change also forces a full verification for older tokens.
  const trusted = compact ? "t.version=" + layout.projectionVersion + " AND t.seal=p.seal AND e.audit_seal=p.seal" : "0";
  const query = db.prepare("WITH selected AS (" + selected + ") SELECT s.sequence,(" + trusted + ") AS projected," +
    (compact ? "CASE WHEN " + trusted + " THEN NULL ELSE e.entry END" : "e.entry") + " AS entry," +
    (layout.marker ? "e.audit_seal" : "NULL") + " AS marker," + (proof ? "p.summary,p.body_hash,p.seal" : "NULL AS summary,NULL AS body_hash,NULL AS seal") +
    " FROM selected s LEFT JOIN audit_entries e ON e.sequence=s.sequence" +
    (proof ? " LEFT JOIN audit_primary_proofs p ON p.sequence=s.sequence" : "") +
    (compact ? " LEFT JOIN audit_projection_tokens t ON t.sequence=s.sequence" : "") + " ORDER BY s.sequence DESC");
  query.setReadBigInts(true);
  return query.all(...data.params, ...(proof?.params ?? []), limit).map(row => ({
    order: row.sequence as bigint, id: "", item: projection.primary(row as unknown as PrimaryObservation, storeId),
  }));
}

/** Rank the retained history before applying the user's filter. Only materialize candidate payloads. */
export function auditHistoryView<T>(db: DatabaseSync, capacity: number, floor: bigint, pending: AuditCheckpointView | undefined,
  memory: ReadonlyMap<string, PreparedAudit>, filter: AuditFilter, storeId: string | undefined, projection: AuditProjection<T>): T[] {
  const limit = Math.min(capacity, Math.max(0, filter.limit ?? capacity));
  if (!limit || filter.status === "pending-approval") return [];
  const layout = auditProofLayout(db);
  const ranksSql = "SELECT sequence FROM audit_entries" + (layout.proofs ? " UNION SELECT sequence FROM audit_primary_proofs WHERE sequence>?" : "") + " ORDER BY sequence DESC";
  const rankParams = layout.proofs ? [floor] : [];
  const heads = pending?.heads(capacity) ?? [];
  if (!heads.length && !memory.size) {
    // Old or concurrently opened writers can have different capacities.
    let lower: bigint | undefined;
    if (Object.keys(fields).some(k => filter[k as keyof typeof fields] !== undefined)) {
      const boundary = db.prepare(ranksSql + " LIMIT 1 OFFSET ?");
      boundary.setReadBigInts(true); lower = boundary.get(...rankParams, capacity - 1)?.sequence as bigint | undefined;
    }
    return primaryEntries(db, filter, limit, lower, storeId, layout, floor, projection).map(r => r.item);
  }
  type Extra = { order: bigint; id: string; source: "writer-checkpoint" | "session" };
  const extras = new Map<string, Extra>();
  const primary = db.prepare("SELECT 1 FROM audit_entries WHERE json_valid(entry) AND json_extract(entry,'$.id')=? LIMIT 1");
  const equal = db.prepare("SELECT min(entry=?) AS same FROM audit_entries WHERE json_valid(entry) AND json_extract(entry,'$.id')=?");
  const copies = db.prepare("SELECT entry FROM audit_entries WHERE json_valid(entry) AND json_extract(entry,'$.id')=?");
  const headers = new Map<string, ReturnType<AuditCheckpointView["summary"]>>();
  function checkpointHeader(id: string) {
    if (!headers.has(id)) headers.set(id, pending!.summary(id));
    return headers.get(id);
  }
  function checkpointCouldMatch(id: string): boolean {
    const header = checkpointHeader(id);
    if (!header || matchesAudit(header.item, filter)) return true;
    if (header.clean) return false;
    // A changed body can also claim the queried identity. Treat that claim as a reason to verify, never as evidence to return.
    const record = pending!.get(id);
    if (!record) throw new Error("Missing audit checkpoint " + id);
    try {
      const current = JSON.parse(record.encoded);
      return !!current && typeof current === "object" && matchesAudit(current, filter);
    } catch { return false; }
  }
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
      if (ref.source === "writer-checkpoint" && !checkpointCouldMatch(ref.id) &&
          !primaryEntries(db, { ...filter, auditId: ref.id }, 1, undefined, storeId, layout, floor, compactAudit).length) return;
      if (conflictingPrimary(ref.id, load())) throw new Error("Conflicting audit observations for " + ref.id);
    } else if (!extras.has(ref.id)) extras.set(ref.id, ref);
    else if (!filter.auditId || filter.auditId === ref.id) {
      const local = memory.get(ref.id)!;
      if (!matchesAudit(JSON.parse(local.encoded), filter) && !checkpointCouldMatch(ref.id)) return;
      const checkpoint = pending!.get(ref.id)!;
      if (local.encoded !== checkpoint.encoded) {
        verifyAuditCheckpoint(checkpoint);
        throw new Error("Conflicting pending audit " + ref.id);
      }
    }
  }
  for (const h of heads) include({ ...h, source: "writer-checkpoint" });
  for (const m of memory.values()) include({ id: m.id, order: m.order, source: "session" });
  const sequence = db.prepare(ranksSql + " LIMIT ?"); sequence.setReadBigInts(true);
  const ranks: { order: bigint; id: string; extra?: Extra }[] = sequence.all(...rankParams, capacity).map(row => ({ order: row.sequence as bigint, id: "" }));
  for (const extra of extras.values()) ranks.push({ order: extra.order, id: extra.id, extra });
  const kept = ranks.sort(newest).slice(0, capacity);
  let lower: bigint | undefined;
  for (const row of kept) if (!row.extra) lower = row.order;
  const items = lower !== undefined ? primaryEntries(db, filter, limit, lower, storeId, layout, floor, projection) : [];
  let extraCount = 0;
  for (const { extra } of kept) {
    if (!extra || (filter.auditId && filter.auditId !== extra.id)) continue;
    const header = extra.source === "writer-checkpoint" ? checkpointHeader(extra.id) : undefined;
    if (extra.source === "writer-checkpoint" && !checkpointCouldMatch(extra.id)) continue;
    if (header?.clean && projection.fromSummary) {
      items.push({ order: extra.order, id: extra.id, item: projection.fromSummary({ ...header.item, auditSource: extra.source }) });
    } else {
      const item = extra.source === "session" ? JSON.parse(memory.get(extra.id)!.encoded) as AuditEntry : verifyAuditCheckpoint(pending!.get(extra.id)!);
      if (!matchesAudit(item, filter)) continue;
      items.push({ order: extra.order, id: extra.id, item: projection.project({ ...item, auditSource: extra.source }) });
    }
    if (++extraCount === limit) break;
  }
  return items.sort(newest).slice(0, limit).map(row => row.item);
}

function mergeAuditRows<T extends Pick<AuditEntry, "id" | "timestamp" | "durationMs" | "completedAt">>(session: T[], saved: T[], limit?: number): T[] {
  if (!session.length) return saved;
  if (!saved.length) return session;
  const ids = new Set(saved.map(entry => entry.id));
  const finished = (entry: T) => entry.completedAt ? Date.parse(entry.completedAt) : Date.parse(entry.timestamp) + entry.durationMs;
  const entries = [...saved, ...session.filter(entry => !ids.has(entry.id))].sort((a, b) => finished(b) - finished(a));
  return entries.slice(0, limit);
}

export function mergeAuditSnapshot(session: AuditSnapshot, saved: AuditEntry[], limit?: number): AuditSnapshot {
  return { ...session, entries: mergeAuditRows(session.entries, saved, limit) };
}

export function mergeAuditOverview(session: AuditOverview, saved: AuditListItem[], limit?: number): AuditOverview {
  return { ...session, entries: mergeAuditRows(session.entries, saved, limit) };
}
