import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DriverDispatcher, JobObservationError, type DriverExecutionContext, type JobObservation, type JobObservationContext } from "@everything-connect/drivers";
import type { ConnectPackage } from "@everything-connect/ir";
import { z } from "zod";
import { PackageRegistry } from "./registry.js";
import { ReceiptStore, sqliteBusy } from "./receipt-store.js";
import { jobRootRevision, type BoundJobMonitor } from "./receipt-job-monitors.js";
import { DaemonRequestError, TaskReceiptError } from "./request-error.js";
import { fingerprintCapability, parseRequest } from "./runtime.js";

const contextSchema = z.strictObject({ args: z.record(z.string(), z.json()).optional(), statusUrl: z.string().min(1).max(16384).optional() });
export const parseJobObservationContext = (value: unknown) => parseRequest(contextSchema, value);
export const observeJobSchema = z.strictObject({ receiptId: z.string().min(1).max(128), monitorId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  context: contextSchema.optional(), waitMs: z.number().int().min(1).max(2_147_483_647).optional(),
  recordedOnly: z.boolean().optional(), refresh: z.boolean().optional(), save: z.boolean().optional(), includeOutput: z.boolean().optional(),
}).refine(r => !r.recordedOnly || !(r.refresh || r.save || r.context), "A recorded-only read does not take live observation options");
export type ObserveJobRequest = z.input<typeof observeJobSchema>;
export interface ObservedJob {
  receiptId: string; monitorId: string; packageId: string; capabilityId: string; steps: string[]; handle?: string | number;
  state: "accepted" | JobObservation["state"]; source: "recorded" | "service" | "schedule" | "observer"; observedAt?: string;
  output?: unknown; outputAvailable?: boolean; error?: string; httpStatus?: number; nextCheckAt?: number; waitExpired?: true; pollLimitReached?: true; saved?: boolean;
  saveStatus?: number; saveError?: string;
}

function currentLeaf(registry: PackageRegistry, bound: BoundJobMonitor): ConnectPackage {
  const original = registry.get(bound.root.packageId), capability = original?.capabilities.find(c => c.id === bound.root.capabilityId);
  const leaf = registry.get(bound.monitor.packageId);
  if (!original || !capability || !leaf) throw new TaskReceiptError(412, "The original job capability is no longer registered", bound.receiptId);
  const p = bound.root.protocol;
  if (p !== "http" && p !== "studio" && !original.exposedProtocols[p as keyof typeof original.exposedProtocols]) {
    throw new TaskReceiptError(403, "The original job protocol is no longer exposed", bound.receiptId);
  }
  let revision: string | undefined;
  try { revision = jobRootRevision(original.id, original.sessionStrategy, fingerprintCapability(capability, original, id => registry.get(id))); }
  catch { /* A missing dependency cannot prove the original pipeline. */ }
  if (revision !== bound.rootRevision) throw new TaskReceiptError(412, "The original job definition has changed", bound.receiptId);
  return leaf;
}

const isTerminal = (state: string | undefined) => state === "completed" || state === "failed";

function recordedReport(bound: BoundJobMonitor, include: boolean): ObservedJob {
  const { monitor } = bound;
  const report: ObservedJob = { receiptId: bound.receiptId, monitorId: bound.id, packageId: monitor.packageId, capabilityId: monitor.capabilityId,
    steps: monitor.steps, ...(monitor.handle !== undefined && { handle: monitor.handle }), source: "recorded",
    ...(bound.observation ?? { state: "accepted", nextCheckAt: monitor.proof.notBefore }) };
  if (!include) { delete report.output; if (report.state === "failed") delete report.error; }
  return report;
}

/** Inspect a job inside a specific receipt. The original task and its idempotency reservation are never transitioned here. */
export async function observeRecordedJob(registry: PackageRegistry, dispatcher: DriverDispatcher, store: ReceiptStore, input: unknown,
  context: DriverExecutionContext = {}): Promise<ObservedJob> {
  const request = parseRequest(observeJobSchema, input), path = join(registry.stateDir, "receipts.sqlite");
  const read = (output: boolean, monitorId = request.monitorId, prior?: BoundJobMonitor) => {
    try { return store.getJobMonitor(request.receiptId, monitorId, path, output); }
    catch (error) {
      if (prior && sqliteBusy(error)) return prior;
      if (error instanceof DaemonRequestError) throw error;
      throw new TaskReceiptError(503, "Cannot verify the recorded job monitor", request.receiptId);
    }
  };
  context.signal?.throwIfAborted();
  const include = request.includeOutput !== false;
  const bound = read(!request.refresh && (include || request.save === true)), { monitor } = bound;
  const timer = request.waitMs ? AbortSignal.timeout(request.waitMs) : undefined;
  const signal = context.signal && timer ? AbortSignal.any([context.signal, timer]) : timer ?? context.signal;
  if (request.recordedOnly) {
    let current = bound, interval = 40;
    while (timer && !isTerminal(current.observation?.state) && !timer.aborted) {
      try { await delay(interval, undefined, { signal }); }
      catch (error) { context.signal?.throwIfAborted(); if (!timer.aborted) throw error; }
      const next = read(include, bound.id, current);
      interval = next.observation?.observedAt === current.observation?.observedAt ? Math.min(500, interval * 2) : 40;
      current = next;
    }
    return { ...recordedReport(current, include), ...(timer?.aborted && !isTerminal(current.observation?.state) && { waitExpired: true }) };
  }
  const base = { receiptId: bound.receiptId, monitorId: bound.id, packageId: monitor.packageId, capabilityId: monitor.capabilityId,
    steps: monitor.steps, ...(monitor.handle !== undefined && { handle: monitor.handle }) };
  const needsBody = request.save && monitor.proof.method === "GET" && bound.observation?.state === "completed" && !bound.observation.outputAvailable;
  if (!request.refresh && !needsBody && isTerminal(bound.observation?.state)) {
    const report = recordedReport(bound, include);
    if (request.save) report.saved = true;
    return report;
  }
  if (monitor.proof.method !== "GET") throw new TaskReceiptError(409, "Live observation requires the accepted job to have a GET monitor", bound.receiptId);
  const recovery: JobObservationContext = request.context ?? {};
  let last: ObservedJob = { ...base, source: "observer", state: "unavailable", error: "No job status response was received" };
  let earliest = Math.max(monitor.proof.notBefore, bound.observation?.nextCheckAt ?? 0), polls = 0, transient = 0;
  try {
    await registry.refresh(); signal?.throwIfAborted();
    for (;;) {
      const leaf = currentLeaf(registry, bound), cap = leaf.capabilities.find(c => c.id === monitor.capabilityId);
      const maxPolls = cap?.binding.type === "http" ? cap.binding.job?.maxPolls ?? 60 : 1;
      const observation = await dispatcher.observeJob(leaf, monitor, recovery, { ...context, signal,
        async beforeDriverStart(entry) {
          await context.beforeDriverStart?.(entry);
          await registry.refresh(); currentLeaf(registry, bound); entry.signal.throwIfAborted();
        },
      }, earliest, include || request.save === true);
      const source = observation.state === "deferred" ? "schedule" : observation.state === "unavailable" && !observation.httpStatus ? "observer" : "service";
      if (observation.state === "completed") {
        last = { ...base, source, state: "completed", observedAt: observation.observedAt, ...(include && { output: observation.output }) };
      } else {
        last = { ...base, source, ...observation };
        if (last.state === "failed" && !include) delete last.error;
      }
      if (request.save && observation.state !== "deferred") {
        try {
          const stored = await store.retainJobObservation(bound.receiptId, bound.id, observation, true, path, signal);
          if (!stored || stored.state !== observation.state || (!isTerminal(stored.state) && stored.observedAt !== observation.observedAt)) {
            return { ...last, saved: false, saveStatus: 409, saveError: "A newer or terminal job observation is already recorded" };
          }
          last.saved = true;
          if (observation.state === "completed") last.outputAvailable = stored.outputAvailable;
        } catch (error) {
          context.signal?.throwIfAborted();
          return { ...last, saved: false, ...(timer?.aborted && { waitExpired: true }),
            saveStatus: error instanceof DaemonRequestError ? error.status : 503,
            saveError: error instanceof DaemonRequestError ? error.message : "Could not confirm the observation in receipt storage" };
        }
      }
      if (observation.state !== "deferred") polls++;
      if (!timer || isTerminal(observation.state)) return last;
      if (polls >= maxPolls) return { ...last, pollLimitReached: true };
      if (observation.state === "unavailable") {
        const permanent = observation.httpStatus !== undefined && observation.httpStatus !== 429 && observation.httpStatus < 500;
        if (permanent || ++transient > 2) return last;
      } else if (observation.state === "pending") transient = 0;
      earliest = Math.max(earliest, last.nextCheckAt ?? Date.now() + 250);
      await delay(Math.min(2_147_483_647, Math.max(1, earliest - Date.now())), undefined, { signal });
    }
  } catch (error) {
    context.signal?.throwIfAborted();
    if (timer?.aborted) return { ...last, waitExpired: true };
    if (error instanceof JobObservationError) throw new TaskReceiptError(error.status, error.message, bound.receiptId);
    if (error instanceof Error && error.name === "TimeoutError") return { ...base, source: "observer", state: "unavailable", error: "Job status read timed out" };
    throw error;
  }
}
