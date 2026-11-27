import type { AuditEntry, AuditFilter } from "./safety-guard.js";

export function summarizeAudit(entry: AuditEntry) {
  return { id: entry.id, receiptId: entry.receiptId, packageId: entry.packageId, capabilityId: entry.capabilityId,
    protocol: entry.protocol, safetyLevel: entry.safetyLevel, dryRun: entry.dryRun, status: entry.status, observedOutcome: entry.observedOutcome, timestamp: entry.timestamp,
    completedAt: entry.completedAt, durationMs: entry.durationMs, evidenceCount: entry.evidenceUsed.length, auditSource: entry.auditSource };
}
export type AuditSummary = ReturnType<typeof summarizeAudit>;
export const auditFields = { auditId: "id", receiptId: "receiptId", packageId: "packageId", capabilityId: "capabilityId", protocol: "protocol", status: "status" } as const;
export function matchesAudit(entry: AuditEntry | AuditSummary, filter: AuditFilter): boolean {
  return Object.entries(auditFields).every(([key, field]) => {
    const wanted = filter[key as keyof typeof auditFields];
    return wanted === undefined || entry[field] === wanted;
  });
}
