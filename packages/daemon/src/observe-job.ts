import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DriverDispatcher, JobObservationError, type DriverExecutionContext, type JobObservation } from "@everything-connect/drivers";
import type { ConnectPackage } from "@everything-connect/ir";
import { z } from "zod";
import { PackageRegistry } from "./registry.js";
import { ReceiptStore, sqliteBusy } from "./receipt-store.js";
import { jobRootRevision, MissingJobMonitor, type BoundJobMonitor } from "./receipt-job-monitors.js";
import { DaemonRequestError, TaskReceiptError } from "./request-error.js";
import { fingerprintCapability, parseRequest } from "./runtime.js";

const contextSchema = z.strictObject({ args: z.record(z.string(), z.json()).optional(), statusUrl: z.string().min(1).max(16384).optional() });
export const parseJobObservationContext = (value: unknown) => parseRequest(contextSchema, value);
export const observeJobSchema = z.strictObject({ receiptId: z.string().min(1).max(128), monitorId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  context: contextSchema.optional(), waitMs: z.number().int().min(1).max(2_147_483_647).optional(),
  until: z.enum(["accepted", "outcome"]).optional(),
  recordedOnly: z.boolean().optional(), refresh: z.boolean().optional(), save: z.boolean().optional(), includeOutput: z.boolean().optional(),
}).refine(r => !(r.recordedOnly || r.until === "accepted") || !(r.refresh || r.save || r.context), "A recorded-only read does not take live observation options");
export type ObserveJobRequest = z.input<typeof observeJobSchema>;
export interface ObservedJob {
  receiptId: string; monitorId: string; packageId: string; capabilityId: string; steps: string[]; handle?: string | number;
  state: "accepted" | JobObservation["state"]; source: "recorded" | "service" | "schedule" | "observer"; observedAt?: string;
  output?: unknown; outputAvailable?: boolean; error?: string; httpStatus?: number; nextCheckAt?: number; waitExpired?: true; pollLimitReached?: true; saved?: boolean;
  saveStatus?: number; saveError?: string; waitError?: string;
  receiptStorage?: "session";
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

async function waitForSavedJob(bound: BoundJobMonitor, store: ReceiptStore, path: string,
  ready: (value: BoundJobMonitor) => boolean, signal: AbortSignal): Promise<BoundJobMonitor> {
  let current = bound;
  while (!ready(current)) current = await store.waitForJobChange(current, path, signal);
  return current;
}

function jobReadError(error: unknown, receiptId: string): DaemonRequestError {
  if (error instanceof DaemonRequestError) return error;
  return new TaskReceiptError(503, sqliteBusy(error) ? "Receipt storage is busy" : "Cannot verify the recorded job monitor", receiptId);
}

async function selectRecordedJob(store: ReceiptStore, path: string, request: ObserveJobRequest, include: boolean,
  timer?: AbortSignal, caller?: AbortSignal): Promise<BoundJobMonitor> {
  const { receiptId, monitorId } = request;
  const read = () => store.getJobMonitor(receiptId, monitorId, path, !request.refresh && (include || request.save === true), !!timer);
  try { return read(); }
  catch (error) {
    if (!timer || !(sqliteBusy(error) || (error instanceof MissingJobMonitor && error.activePhase))) throw jobReadError(error, receiptId);
  }
  const signal = caller ? AbortSignal.any([caller, timer]) : timer;
  try { return await store.waitForJobRegistration(receiptId, monitorId, path, signal); }
  catch (error) {
    caller?.throwIfAborted();
    if (!timer.aborted) throw jobReadError(error, receiptId);
  }
  try { return read(); }
  catch (error) {
    if (error instanceof MissingJobMonitor && error.activePhase) throw new TaskReceiptError(408, "Timed out waiting for an accepted job monitor", receiptId, error.activePhase);
    if (sqliteBusy(error)) throw new TaskReceiptError(503, "Receipt storage remained busy through the job wait", receiptId);
    throw jobReadError(error, receiptId);
  }
}

/** Inspect a job inside a specific receipt. The original task and its idempotency reservation are never transitioned here. */
export async function observeRecordedJob(registry: PackageRegistry, dispatcher: DriverDispatcher, store: ReceiptStore, input: unknown,
  context: DriverExecutionContext = {}): Promise<ObservedJob> {
  const request = parseRequest(observeJobSchema, input), path = join(registry.stateDir, "receipts.sqlite");
  const read = (output: boolean, monitorId = request.monitorId, prior?: BoundJobMonitor, immediate = !!request.waitMs) => {
    try { return store.getJobMonitor(request.receiptId, monitorId, path, output, immediate); }
    catch (error) {
      if (prior && sqliteBusy(error)) return prior;
      throw jobReadError(error, request.receiptId);
    }
  };
  context.signal?.throwIfAborted();
  const include = request.includeOutput !== false;
  const timer = request.waitMs ? AbortSignal.timeout(request.waitMs) : undefined;
  const bound = await selectRecordedJob(store, path, request, include, timer, context.signal);
  context.signal?.throwIfAborted();
  const { monitor } = bound;
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, ...(context.signal ? [context.signal] : []), ...(timer ? [timer] : [])]);
  const metadata = (prior: BoundJobMonitor) => read(false, bound.id, prior);
  const ready = (snapshot: BoundJobMonitor) => isTerminal(snapshot.observation?.state) &&
    !(request.save && monitor.proof.method === "GET" && snapshot.observation?.state === "completed" && !snapshot.observation.outputAvailable);
  const archiveSession = async (report: ObservedJob, snapshot: BoundJobMonitor): Promise<ObservedJob> => {
    try {
      const stored = await store.archiveSessionJob(bound.receiptId, bound.id, path, snapshot.observationRevision, signal);
      return { ...recordedReport(stored, include), saved: true };
    } catch (error) {
      context.signal?.throwIfAborted();
      return { ...report, saved: false, ...(timer?.aborted && { waitExpired: true }), saveStatus: error instanceof DaemonRequestError ? error.status : 503,
        saveError: error instanceof DaemonRequestError ? error.message : "Could not confirm the job observation in persistent receipt storage" };
    }
  };
  const fromReceipt = (snapshot: BoundJobMonitor): ObservedJob | Promise<ObservedJob> => {
    // A shared metadata read does not include the body. Verify it on demand before returning a saved result.
    if ((include || request.save) && snapshot.observation?.outputAvailable && !Object.hasOwn(snapshot.observation, "output")) {
      snapshot = read(true, bound.id);
    }
    const report = recordedReport(snapshot, include);
    if (store.hasSessionReceipt(bound.receiptId)) {
      report.receiptStorage = "session";
      if (request.save) return archiveSession(report, snapshot);
    }
    if (request.save) report.saved = true;
    return report;
  };
  if (!request.refresh && ready(bound)) return fromReceipt(bound);
  if (request.until === "accepted" || (request.recordedOnly && !request.waitMs)) return fromReceipt(bound);
  if (!request.recordedOnly && monitor.proof.method !== "GET") {
    throw new TaskReceiptError(409, "Live observation requires the accepted job to have a GET monitor", bound.receiptId);
  }

  const base = { receiptId: bound.receiptId, monitorId: bound.id, packageId: monitor.packageId, capabilityId: monitor.capabilityId,
    steps: monitor.steps, ...(monitor.handle !== undefined && { handle: monitor.handle }) };
  let last: ObservedJob = { ...base, source: "observer", state: "unavailable", error: "No job status response was received" };
  async function poll(): Promise<ObservedJob> {
    let earliest = Math.max(monitor.proof.notBefore, bound.observation?.nextCheckAt ?? 0), polls = 0, transient = 0;
    let previous = bound;
    await registry.refresh(); signal.throwIfAborted();
    for (;;) {
      const leaf = currentLeaf(registry, bound), cap = leaf.capabilities.find(c => c.id === monitor.capabilityId);
      const maxPolls = cap?.binding.type === "http" ? cap.binding.job?.maxPolls ?? 60 : 1;
      const observation = await dispatcher.observeJob(leaf, monitor, request.context ?? {}, { ...context, signal,
        async beforeDriverStart(entry) {
          await context.beforeDriverStart?.(entry);
          await registry.refresh(); currentLeaf(registry, bound); entry.signal.throwIfAborted();
        },
      }, { notBefore: earliest, afterQueue: () => read(false, bound.id, undefined, true).observation?.nextCheckAt ?? 0 }, include || request.save === true);
      const source = observation.state === "deferred" ? "schedule" : observation.state === "unavailable" && !observation.httpStatus ? "observer" : "service";
      if (observation.state === "completed") {
        last = { ...base, source, state: "completed", observedAt: observation.observedAt, ...(include && { output: observation.output }) };
      } else {
        last = { ...base, source, ...observation };
        if (last.state === "failed" && !include) delete last.error;
      }
      if (store.hasSessionReceipt(bound.receiptId)) last.receiptStorage = "session";
      if (request.save && observation.state !== "deferred") {
        try {
          const stored = await store.retainJobObservation(bound.receiptId, bound.id, observation, true, path, signal);
          if (!stored || stored.state !== observation.state || (!isTerminal(stored.state) && stored.observedAt !== observation.observedAt)) {
            if (timer && !request.refresh && isTerminal(stored?.state) && !isTerminal(observation.state)) {
              const latest = metadata(previous);
              if (ready(latest)) return fromReceipt(latest);
            }
            return { ...last, saved: false, saveStatus: 409, saveError: "A newer or terminal job observation is already recorded" };
          }
          last.saved = true;
          if (!store.hasSessionReceipt(bound.receiptId)) delete last.receiptStorage;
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
      // Another process may have archived the result or received a longer Retry-After while this reader was asleep.
      previous = metadata(previous);
      if (!request.refresh && ready(previous)) return fromReceipt(previous);
      earliest = Math.max(earliest, previous.observation?.nextCheckAt ?? 0);
    }
  }
  try {
    if (request.recordedOnly) return fromReceipt(await waitForSavedJob(bound, store, path, ready, signal));
    if (!timer || request.refresh) return await poll();
    return await Promise.race([poll(), waitForSavedJob(bound, store, path, ready, signal).then(fromReceipt)]);
  } catch (error) {
    context.signal?.throwIfAborted();
    if (timer?.aborted) {
      if (!request.refresh) {
        const latest = metadata(bound);
        if (ready(latest)) return fromReceipt(latest);
        if (request.recordedOnly) last = await fromReceipt(latest);
      }
      return { ...last, waitExpired: true };
    }
    if (error instanceof JobObservationError) throw new TaskReceiptError(error.status, error.message, bound.receiptId);
    if (error instanceof Error && error.name === "TimeoutError") return { ...base, source: "observer", state: "unavailable", error: "Job status read timed out" };
    throw error;
  } finally { stop.abort(); }
}
