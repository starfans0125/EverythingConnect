import { afterEach, expect, it, vi } from "vitest";
import type { AuditEntry } from "@everything-connect/daemon";
import { auditContentJson, summarizeAudit } from "@everything-connect/daemon/audit-view";
import { textDigest } from "./api.js";
import { createAuditRefresh, getAuditEntry, getAuditOverview } from "./studio-audit.js";

const entry: AuditEntry = { id: "audit", receiptId: "receipt", packageId: "reports", capabilityId: "read", protocol: "cli", safetyLevel: "read-only",
  timestamp: "2026-11-20T00:00:00.000Z", dryRun: false, status: "completed", durationMs: 0, args: { title: "one" }, evidenceUsed: [], resultSummary: "saved" };
const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
afterEach(() => vi.unstubAllGlobals());

it("lets a slow overview finish and coalesces later events for the same filter", async () => {
  const reads: { done: () => void; signal: AbortSignal; changes: ReadonlySet<string> }[] = [];
  const refresh = createAuditRefresh((_filter, signal, changes) => new Promise<void>(done => reads.push({ done, signal, changes })));
  const filter = {}, first = refresh.reload(filter); await Promise.resolve();
  const later = refresh.reload(filter);
  for (let i = 0; i < 50; i++) expect(refresh.reload(filter)).toBe(later);
  refresh.approvalChanged("resolved");
  expect(reads).toHaveLength(1); expect(reads[0].signal.aborted).toBe(false); expect([...reads[0].changes]).toEqual(["resolved"]);
  reads[0].done(); await first; await Promise.resolve();
  expect(reads).toHaveLength(2); expect(reads[1].changes.size).toBe(0);
  reads[1].done(); await later;
});

it("supersedes old filters and drops queued reads on a filter change or unmount", async () => {
  const reads: { done: () => void; signal: AbortSignal }[] = [];
  const refresh = createAuditRefresh((_filter, signal) => new Promise<void>(done => reads.push({ done, signal })));
  const filter = {}, previous = refresh.reload(filter), queued = refresh.reload(filter);
  await Promise.resolve();
  const nextFilter = { status: "failed" } as const, current = refresh.reload(nextFilter);
  await Promise.resolve(); expect(reads[0].signal.aborted).toBe(true);
  reads[0].done(); await Promise.all([previous, queued]); expect(reads).toHaveLength(2);
  const again = refresh.reload(nextFilter);
  refresh.cancel(); expect(reads[1].signal.aborted).toBe(true);
  reads[1].done(); await Promise.all([current, again]); expect(reads).toHaveLength(2);
});

it("checks both the selected identity and the actual body before releasing audit details", async () => {
  const revision = await textDigest(auditContentJson(entry)), selection = { auditId: entry.id, receiptId: entry.receiptId, entryRevision: revision };
  const response = (body: AuditEntry) => reply(200, { format: "ec-audit-detail/1", entry: body, entryRevision: revision });
  const fetch = vi.fn().mockResolvedValueOnce(response({ ...entry, receiptId: "other" }))
    .mockResolvedValueOnce(response({ ...entry, args: { title: "other" } })).mockResolvedValueOnce(response({ ...entry, auditSource: "writer-checkpoint" }));
  vi.stubGlobal("fetch", fetch);
  await expect(getAuditEntry(selection)).rejects.toMatchObject({ status: 502 });
  await expect(getAuditEntry(selection)).rejects.toMatchObject({ status: 502 });
  expect(await getAuditEntry(selection)).toMatchObject({ args: entry.args, auditSource: "writer-checkpoint" });
});

it("projects an older daemon's matching history while propagating current refusals and wrong scopes", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply(404, { error: "Unknown API route or method" }))
    .mockResolvedValueOnce(reply(200, { entries: [entry], pendingApprovals: [] })).mockResolvedValueOnce(reply(403, { error: "denied" }));
  vi.stubGlobal("fetch", fetch);
  const view = await getAuditOverview({ auditId: entry.id });
  expect(view.entries[0]).toMatchObject({ ...JSON.parse(JSON.stringify(summarizeAudit(entry))), entryRevision: await textDigest(auditContentJson(entry)) });
  expect(JSON.stringify(view)).not.toContain("title");
  await expect(getAuditOverview({ auditId: entry.id })).rejects.toMatchObject({ status: 403 });
  fetch.mockResolvedValueOnce(reply(200, view));
  await expect(getAuditOverview({ receiptId: "different" })).rejects.toMatchObject({ status: 502 });
  expect(fetch).toHaveBeenCalledTimes(4);
});
