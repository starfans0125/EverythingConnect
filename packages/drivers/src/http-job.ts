import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { errorMessage, selectPointer, sha256Hex, type Binding, type HttpJobPolling, type Inputs, type JsonSchema } from "@everything-connect/ir";
import { JobObservationError, parseOutput, responseText, type DriverOutcome, type HttpMonitorProof, type JobObservation,
  type JobObservationContext, type JobObservationListener } from "./core.js";
import { authorizationFor, fetchControlled, fixedHttpOrigin, prepareHttp, urlFor } from "./http-request.js";

function classifyJobStatus(payload: unknown, job: HttpJobPolling):
  | { state: "terminal"; output: unknown }
  | { state: "failed"; error: string }
  | { state: "pending" } {
  const stateVal = selectPointer(payload, job.statePointer);
  const stateStr = typeof stateVal === "string" || typeof stateVal === "number" ? String(stateVal) : undefined;
  if (stateStr !== undefined) {
    if (job.failureStates?.includes(stateStr)) {
      const errDetail = job.errorPointer !== undefined ? selectPointer(payload, job.errorPointer) : undefined;
      return { state: "failed", error: typeof errDetail === "string" ? errDetail : `Async job failed with state '${stateStr}'` };
    }
    if (job.terminalStates.includes(stateStr)) {
      const result = job.resultPointer !== undefined ? selectPointer(payload, job.resultPointer) : payload;
      return { state: "terminal", output: result === undefined ? payload : result };
    }
  }
  return { state: "pending" };
}

function jobPollDelay(headers: Headers, intervalMs: number): number {
  const value = headers.get("retry-after");
  if (!value) return intervalMs;
  let ms: number;
  if (/^\d+$/.test(value)) ms = Number(value) * 1000;
  else if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/.test(value)) {
    // The obsolete asctime HTTP-date form has no explicit zone and also denotes UTC.
    ms = Date.parse(value.endsWith("GMT") ? value : value + " GMT") - Date.now();
  } else return intervalMs;
  return Number.isNaN(ms) ? intervalMs : Math.max(intervalMs, Math.min(2_147_483_647, ms));
}

function jobStatusUrl(job: HttpJobPolling, params: Inputs, response: Response): URL {
  if (job.statusUrlTemplate) return urlFor(job.statusUrlTemplate, params, ["http:", "https:"]);
  const location = job.statusUrlHeader && response.headers.get(job.statusUrlHeader);
  if (!location) throw new Error("Missing job status URL response header");
  const source = new URL(response.url);
  const url = new URL(location, source);
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== source.origin || url.username || url.password) {
    throw new Error("Job status URL response header must reference the responding HTTP origin");
  }
  return url;
}

const usableJobHandle = (value: unknown) => value !== undefined && value !== null &&
  !(typeof value === "string" && (!value.trim() || value === "." || value === ".."));

function monitorDigest(nonce: string, method: string, target: URL, authorization: string | null): string {
  const url = new URL(target); url.hash = "";
  return sha256Hex(JSON.stringify(["http-job-observation/1", nonce, method, url.href, authorization]));
}

export type MonitorAccepted = (proof: HttpMonitorProof, handle?: string | number) => JobObservationListener | void | Promise<JobObservationListener | void>;
interface PreparedJobRead { url: URL; headers: Headers; job: HttpJobPolling; redirects: "none" | "same-origin" }

/** Verify each caller's context before it can start or join a status GET. */
export function prepareJobObservation(binding: Binding<"http">, schema: JsonSchema, proof: HttpMonitorProof, handle: string | number | undefined,
  context: JobObservationContext): PreparedJobRead {
  const job = binding.job;
  if (!job || proof.version !== 1 || proof.method !== "GET" || (job.method ?? "GET") !== "GET") {
    throw new JobObservationError(409, "This job has no recorded GET monitor");
  }
  const args = context.args ?? {}, params = { ...args, ...(handle !== undefined && { jobId: handle, handle }) };
  const recipe = job.resumeUrlTemplate ?? job.statusUrlTemplate;
  if (context.statusUrl === undefined && !recipe) throw new JobObservationError(400, "Supply the original status URL returned by the service");
  let url: URL, auth: string | null = null;
  try {
    url = context.statusUrl === undefined ? urlFor(recipe!, params, ["http:", "https:"]) : new URL(context.statusUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid status URL");
    const source = fixedHttpOrigin(binding.urlTemplate);
    if (job.statusUrlTemplate && url.origin !== fixedHttpOrigin(job.statusUrlTemplate)) throw new Error("Different status origin");
    if (job.statusUrlHeader && url.origin !== source && !(binding.followRedirects === "https" && url.protocol === "https:")) throw new Error("Different response origin");
    if (proof.authorization && url.origin === source) auth = authorizationFor(binding, args, schema);
  } catch { throw new JobObservationError(400, "Cannot reconstruct the recorded monitor from the supplied observation context"); }
  if (monitorDigest(proof.nonce, "GET", url, auth) !== proof.requestDigest) {
    throw new JobObservationError(412, "Status address or authorization does not match the accepted job");
  }
  const headers = new Headers({ accept: "application/json" });
  if (auth) headers.set("authorization", auth);
  return { url, headers, job, redirects: binding.followRedirects && binding.followRedirects !== "none" ? "same-origin" : "none" };
}

export async function readPreparedJob({ url, headers, job, redirects }: PreparedJobRead, signal: AbortSignal): Promise<JobObservation> {
  const interval = job.pollIntervalMs ?? 250;
  let res: Response, raw: string;
  try {
    // The accepted monitor establishes its own origin. A later redirect cannot introduce another service.
    res = await fetchControlled(url, { method: "GET", headers }, redirects, signal);
    if (!res.ok) {
      const observedAt = new Date(), nextCheckAt = observedAt.getTime() + jobPollDelay(res.headers, interval);
      await res.body?.cancel().catch(() => undefined);
      return { state: "unavailable", observedAt: observedAt.toISOString(), error: "Job status returned HTTP " + res.status, httpStatus: res.status, nextCheckAt };
    }
    raw = await responseText(res);
  } catch {
    signal.throwIfAborted();
    return { state: "unavailable", observedAt: new Date().toISOString(), error: "The recorded job status could not be read", nextCheckAt: Date.now() + interval };
  }
  const observedAt = new Date().toISOString(), nextCheckAt = Date.now() + jobPollDelay(res.headers, interval);
  const result = classifyJobStatus(raw.trim() ? parseOutput(raw) : null, job);
  if (result.state === "terminal") return { state: "completed", observedAt, output: result.output };
  if (result.state === "failed") return { state: "failed", observedAt, error: result.error };
  return { state: "pending", observedAt, nextCheckAt };
}

export async function pollHttpJob(
  response: Response, request: ReturnType<typeof prepareHttp>, input: Inputs,
  followMode: Binding<"http">["followRedirects"],
  job: HttpJobPolling,
  signal: AbortSignal,
  onAccepted?: (handle: string | number) => unknown,
  onMonitor?: MonitorAccepted,
): Promise<DriverOutcome> {
  let handle: unknown = job.handleHeader ? response.headers.get(job.handleHeader) ?? undefined : undefined;
  let lastPayload: unknown = null;
  const unknown = (error: string, rawText?: string): DriverOutcome => ({
    ok: false, output: lastPayload, errorKind: "job_unknown", error,
    ...(usableJobHandle(handle) && (typeof handle === "string" || typeof handle === "number") ? { jobHandle: handle } : {}),
    ...(rawText !== undefined ? { rawText } : {}),
  });
  if (typeof handle === "string" && usableJobHandle(handle)) {
    try { await onAccepted?.(handle); }
    catch (error) {
      await response.body?.cancel().catch(() => undefined);
      return unknown("Could not record accepted job: " + errorMessage(error));
    }
  }
  // A header-only 202 can keep its body open indefinitely. The monitor is already available.
  let initialJson: unknown = null;
  if (response.status === 202 && job.statusUrlHeader && response.headers.has(job.statusUrlHeader) && job.handlePointer === undefined &&
      (!job.handleHeader || usableJobHandle(handle))) {
    await response.body?.cancel().catch(() => undefined);
  } else {
    try {
      const rawText = await responseText(response);
      initialJson = rawText ? parseOutput(rawText) : null;
    } catch (error) { return unknown("Could not read accepted job response: " + errorMessage(error)); }
  }
  lastPayload = initialJson;
  const initialCheck = classifyJobStatus(initialJson, job);
  if (initialCheck.state === "terminal") {
    return { ok: true, output: initialCheck.output, rawText: JSON.stringify(initialCheck.output) };
  }
  if (initialCheck.state === "failed") {
    return { ok: false, output: initialJson, errorKind: "job_failed", error: initialCheck.error };
  }

  if (job.handlePointer !== undefined) handle = selectPointer(initialJson, job.handlePointer);
  if ((job.handleHeader || job.handlePointer !== undefined) && !usableJobHandle(handle)) return unknown("Accepted job response did not contain a usable job handle");
  if (job.handlePointer !== undefined && (typeof handle === "number" || typeof handle === "string")) {
    try { await onAccepted?.(handle); }
    catch (error) { return unknown("Could not record accepted job: " + errorMessage(error)); }
  }
  const pollParams: Inputs = {
    ...input,
    ...(handle !== undefined ? { jobId: handle, handle } : {}),
    ...(initialJson && typeof initialJson === "object" && !Array.isArray(initialJson) ? { response: initialJson } : {}),
  };
  let pollUrl: URL;
  try { pollUrl = jobStatusUrl(job, pollParams, response); }
  catch (error) { return unknown("Cannot resolve the accepted job's status URL: " + errorMessage(error)); }
  const pollMethod = job.method ?? "GET";
  const pollHeaders = new Headers();
  const auth = request.headers.get("authorization");
  if (auth && pollUrl.origin === request.url.origin) pollHeaders.set("authorization", auth);
  pollHeaders.set("accept", "application/json");

  const maxPolls = job.maxPolls ?? 60;
  const intervalMs = job.pollIntervalMs ?? 250;
  let waitMs = jobPollDelay(response.headers, intervalMs);
  let observe: JobObservationListener | void = undefined;
  if (onMonitor) {
    const nonce = randomUUID(), auth = pollHeaders.get("authorization");
    observe = await onMonitor({ version: 1, nonce, method: pollMethod, address: job.statusUrlHeader ? "response-header" : "template",
      authorization: auth !== null, notBefore: Date.now() + waitMs, requestDigest: monitorDigest(nonce, pollMethod, pollUrl, auth) },
      (typeof handle === "string" || typeof handle === "number") && usableJobHandle(handle) ? handle : undefined);
  }
  let transientFailures = 0;
  let reportedPending = false;
  const retryStatusGet = () => {
    if (pollMethod !== "GET" || ++transientFailures > 2) return false;
    waitMs = Math.max(waitMs, intervalMs * 2 ** (transientFailures - 1));
    return true;
  };

  for (let attempt = 0; attempt < maxPolls; attempt++) {
    let res: Response;
    let rawText: string;
    try {
      await delay(waitMs, undefined, { signal });
      waitMs = intervalMs;
      res = await fetchControlled(pollUrl, { method: pollMethod, headers: pollHeaders }, followMode, signal);
      waitMs = jobPollDelay(res.headers, intervalMs);
      if (!res.ok) {
        const httpStatus = res.status, retry = (httpStatus === 429 || httpStatus >= 500) && retryStatusGet();
        const observedAt = new Date(), nextCheckAt = observedAt.getTime() + waitMs;
        if (retry) await res.body?.cancel().catch(() => undefined);
        if (res.headers.has("retry-after")) await observe?.({ state: "unavailable", observedAt: observedAt.toISOString(),
          error: "Job status returned HTTP " + httpStatus, httpStatus, nextCheckAt });
        if (retry) continue;
        // Preserve the diagnostic when available. An incomplete error body cannot turn a known HTTP status into another GET.
        return unknown("Async job status polling returned HTTP " + httpStatus, await responseText(res).catch(() => undefined));
      }
      rawText = await responseText(res);
    } catch (err) {
      if (signal.aborted) return unknown("Observation of accepted job stopped: " + errorMessage(signal.reason));
      if (retryStatusGet()) continue;
      return unknown("Async job status became unreachable: " + errorMessage(err));
    }
    transientFailures = 0;
    const empty = !rawText.trim() && res.status === 202;
    if (!empty) lastPayload = parseOutput(rawText);
    const check = empty ? { state: "pending" as const } : classifyJobStatus(lastPayload, job);
    if (check.state === "terminal") {
      await observe?.({ state: "completed", observedAt: new Date().toISOString(), output: check.output });
      return { ok: true, output: check.output, rawText };
    }
    if (check.state === "failed") {
      await observe?.({ state: "failed", observedAt: new Date().toISOString(), error: check.error });
      return { ok: false, output: lastPayload, rawText, errorKind: "job_failed", error: check.error };
    }
    if (observe && (!reportedPending || res.headers.has("retry-after"))) {
      await observe({ state: "pending", observedAt: new Date().toISOString(), nextCheckAt: Date.now() + waitMs });
      reportedPending = true;
    }
  }

  return unknown(`Async job did not reach a terminal state within ${maxPolls} polls`);
}
