import type { ApprovalSummary, AuditEntry, AuditFilter, AuditSnapshot } from "./safety-guard.js";

export type AuditSummary = Pick<AuditEntry, "id" | "receiptId" | "packageId" | "capabilityId" | "protocol" | "safetyLevel" |
  "dryRun" | "status" | "observedOutcome" | "timestamp" | "completedAt" | "durationMs" | "auditSource"> & { evidenceCount: number };
export interface AuditListItem extends AuditSummary { entryRevision: string }
type ApprovalHeader = Omit<ApprovalSummary, "args"> & { receiptId?: string };
export interface AuditOverview {
  format: "ec-audit-overview/1";
  entries: AuditListItem[];
  pendingApprovals: ApprovalHeader[];
  notificationIssue?: AuditSnapshot["notificationIssue"];
}

export function summarizeAudit(entry: AuditEntry): AuditSummary {
  return { id: entry.id, receiptId: entry.receiptId, packageId: entry.packageId, capabilityId: entry.capabilityId,
    protocol: entry.protocol, safetyLevel: entry.safetyLevel, dryRun: entry.dryRun, status: entry.status, observedOutcome: entry.observedOutcome, timestamp: entry.timestamp,
    completedAt: entry.completedAt, durationMs: entry.durationMs, evidenceCount: entry.evidenceUsed.length, auditSource: entry.auditSource };
}
export function auditContentJson(entry: AuditEntry): string {
  const { auditSource: _location, ...observed } = entry;
  return JSON.stringify(observed);
}
export const approvalHeader = ({ id, packageId, capabilityId, createdAt }: ApprovalHeader, receiptId?: string): ApprovalHeader =>
  ({ id, packageId, capabilityId, createdAt, ...(receiptId && { receiptId }) });
export const auditFields = { auditId: "id", receiptId: "receiptId", packageId: "packageId", capabilityId: "capabilityId", protocol: "protocol", status: "status" } as const;
export function matchesAudit(entry: AuditEntry | AuditSummary, filter: AuditFilter): boolean {
  return Object.entries(auditFields).every(([key, field]) => {
    const wanted = filter[key as keyof typeof auditFields];
    return wanted === undefined || entry[field] === wanted;
  });
}

const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" && value.length > 0;
const keys = new Set(["id", "receiptId", "packageId", "capabilityId", "protocol", "safetyLevel", "dryRun", "status", "observedOutcome", "timestamp",
  "completedAt", "durationMs", "evidenceCount", "auditSource", "entryRevision"]);
export function matchesAuditOverview(value: unknown, filter: AuditFilter): value is AuditOverview {
  if (!object(value)) return false;
  const view = value as AuditOverview;
  if (view.format !== "ec-audit-overview/1" || !Array.isArray(view.entries) || !Array.isArray(view.pendingApprovals) ||
      Object.keys(view).some(k => !["format", "entries", "pendingApprovals", "notificationIssue"].includes(k)) || view.entries.length > (filter.limit ?? 10_256)) return false;
  const issue = view.notificationIssue;
  if (issue !== undefined && (!object(issue) || Object.keys(issue).some(k => !["event", "count", "lastAt"].includes(k)) ||
      !["call:finished", "audit:updated"].includes(issue.event) || !Number.isSafeInteger(issue.count) || issue.count < 1 || !text(issue.lastAt))) return false;
  return view.entries.every(item => object(item) && Object.keys(item).every(k => keys.has(k)) &&
    text(item.id) && text(item.packageId) && text(item.capabilityId) && text(item.timestamp) && (item.receiptId === undefined || text(item.receiptId)) &&
    (item.completedAt === undefined || text(item.completedAt)) && (item.auditSource === undefined || ["writer-checkpoint", "session"].includes(item.auditSource)) &&
    (item.observedOutcome === undefined || ["completed", "failed", "cancelled", "unknown"].includes(item.observedOutcome)) &&
    ["cli", "mcp", "acp", "openapi", "http", "studio"].includes(item.protocol) && ["read-only", "mutating", "destructive"].includes(item.safetyLevel) &&
    ["completed", "failed", "blocked", "pending-approval"].includes(item.status) && typeof item.dryRun === "boolean" &&
    Number.isFinite(item.durationMs) && item.durationMs >= 0 && Number.isSafeInteger(item.evidenceCount) && item.evidenceCount >= 0 &&
    typeof item.entryRevision === "string" && /^[a-f0-9]{64}$/.test(item.entryRevision) && matchesAudit(item, filter)) &&
    view.pendingApprovals.every(p => object(p) && Object.keys(p).every(k => ["id", "receiptId", "packageId", "capabilityId", "createdAt"].includes(k)) &&
      text(p.id) && text(p.packageId) && text(p.capabilityId) && text(p.createdAt) && (p.receiptId === undefined || text(p.receiptId)) && (!filter.auditId || p.id === filter.auditId) &&
      (!filter.receiptId || p.receiptId === filter.receiptId));
}
