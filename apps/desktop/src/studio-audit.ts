import type { AuditDetail, AuditEntry, AuditFilter, AuditOverview, AuditSelection, AuditSnapshot } from "@everything-connect/daemon";
import { approvalHeader, auditContentJson, matchesAuditDetail, matchesAuditOverview, matchesAuditSnapshot, summarizeAudit } from "@everything-connect/daemon/audit-view";
import { api, ApiError, auditPath, textDigest } from "./api.js";

const unsupported = (error: unknown) => error instanceof ApiError && error.status === 404 && error.serverMessage === "Unknown API route or method";

export function createAuditRefresh(read: (filter: AuditFilter, signal: AbortSignal, changedApprovals: ReadonlySet<string>) => Promise<void>) {
  type Request = { filter: AuditFilter; controller: AbortController; changes: Set<string>; done: Promise<void>; next?: Promise<void> };
  let active: Request | undefined;
  function reload(filter: AuditFilter): Promise<void> {
    if (active?.filter === filter) {
      const current = active;
      const follow = () => {
        if (active !== current) return;
        active = undefined;
        return reload(filter);
      };
      return current.next ??= current.done.then(follow, follow);
    }
    active?.controller.abort();
    const controller = new AbortController(), changes = new Set<string>();
    const done = Promise.resolve().then(() => { if (!controller.signal.aborted) return read(filter, controller.signal, changes); });
    const request: Request = { filter, controller, changes, done };
    active = request;
    const clear = () => { if (active === request && !request.next) active = undefined; };
    void done.then(clear, clear);
    return done;
  }
  return { reload, approvalChanged(id: string) { active?.changes.add(id); },
    cancel() { active?.controller.abort(); active = undefined; } };
}

async function legacyAudit(filter: AuditFilter, signal?: AbortSignal) {
  const snapshot = await api<AuditSnapshot>(auditPath("audit", filter), { signal });
  if (!matchesAuditSnapshot(snapshot, filter)) throw new ApiError(502, "返回的审计记录与查询条件不匹配。");
  return snapshot;
}

export async function getAuditOverview(filter: AuditFilter = {}, signal?: AbortSignal): Promise<AuditOverview> {
  let view: AuditOverview;
  try { view = await api<AuditOverview>(auditPath("audit/summary", filter), { signal }); }
  catch (error) {
    if (!unsupported(error)) throw error;
    const snapshot = await legacyAudit(filter, signal);
    const entries: AuditOverview["entries"] = [];
    for (let at = 0; at < snapshot.entries.length; at += 4) {
      signal?.throwIfAborted();
      entries.push(...await Promise.all(snapshot.entries.slice(at, at + 4).map(async item =>
        ({ ...summarizeAudit(item), entryRevision: await textDigest(auditContentJson(item)) }))));
    }
    const receipts = new Map(entries.map(entry => [entry.id, entry.receiptId]));
    view = { format: "ec-audit-overview/1", entries, pendingApprovals: snapshot.pendingApprovals.map(p => approvalHeader(p, p.receiptId ?? receipts.get(p.id))),
      ...(snapshot.notificationIssue && { notificationIssue: snapshot.notificationIssue }) };
  }
  if (!matchesAuditOverview(view, filter)) throw new ApiError(502, "返回的审计列表与查询条件不匹配。");
  return view;
}

export async function getAuditEntry(selection: AuditSelection, signal?: AbortSignal): Promise<AuditEntry> {
  let detail: AuditDetail;
  try { detail = await api<AuditDetail>("audit/detail", { method: "POST", body: selection, signal }); }
  catch (error) {
    if (!unsupported(error)) throw error;
    const { entryRevision, ...filter } = selection;
    const { entries: [entry] } = await legacyAudit({ ...filter, limit: 1 }, signal);
    if (!entry) throw new ApiError(404, "当前保留的历史中没有这条审计。");
    const revision = await textDigest(auditContentJson(entry));
    if (entryRevision && revision !== entryRevision) throw new ApiError(412, "这条审计已更新，请刷新列表。");
    detail = { format: "ec-audit-detail/1", entry, entryRevision: revision };
  }
  if (!matchesAuditDetail(detail, selection) || await textDigest(auditContentJson(detail.entry)) !== detail.entryRevision) {
    throw new ApiError(502, "审计正文与选中的记录不匹配。");
  }
  return detail.entry;
}
