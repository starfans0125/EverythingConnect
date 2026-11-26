import { setTimeout as delay } from "node:timers/promises";
import type { ObservedJob, ObserveJobRequest } from "./observe-job.js";
import { DaemonRequestError, TaskReceiptError } from "./request-error.js";

/** Repeat only passive reads. The first acknowledged monitor ID is carried across connections and time slices. */
export async function waitForRecordedOutcome(request: ObserveJobRequest, duration: number, transportTimeout: number, caller: AbortSignal,
  read: (body: ObserveJobRequest, signal: AbortSignal) => Promise<ObservedJob>, recoverable: (error: unknown) => boolean): Promise<ObservedJob> {
  const end = performance.now() + duration;
  // Give the final local HTTP response time to deliver its snapshot after the server-side wait expires.
  const transportEnd = AbortSignal.timeout(Math.min(2_147_483_647, duration + Math.min(100, transportTimeout)));
  const signal = AbortSignal.any([caller, transportEnd]);
  const maxSlice = Math.max(1, transportTimeout - Math.min(1000, Math.ceil(transportTimeout / 4)));
  let monitorId = request.monitorId, last: ObservedJob | undefined, missing: TaskReceiptError | undefined, disconnected = false, backoff = 25;
  for (;;) {
    caller.throwIfAborted();
    const left = Math.ceil(end - performance.now());
    if (left <= 0 || transportEnd.aborted) {
      if (last) return { ...last, waitExpired: true, ...(disconnected && { waitError: "The receipt connection was unavailable at the end of the wait" }) };
      if (missing && !disconnected) throw missing;
      throw new TaskReceiptError(disconnected ? 503 : 408, disconnected ? "Could not reconnect to verify the job before the wait expired" :
        "Timed out waiting for an accepted job monitor", request.receiptId);
    }
    const slice = Math.min(left, maxSlice), acceptance = !monitorId || request.until === "accepted";
    try {
      const seen = await read({ ...request, recordedOnly: true, monitorId, until: acceptance ? "accepted" : request.until, waitMs: slice }, signal);
      if (!seen || seen.source !== "recorded" || seen.receiptId !== request.receiptId || !/^[a-f0-9]{64}$/.test(seen.monitorId) ||
          (monitorId && seen.monitorId !== monitorId)) throw new DaemonRequestError(502, "Received evidence for an unexpected job monitor");
      monitorId = seen.monitorId; last = seen; disconnected = false; backoff = 25;
      if (request.until === "accepted" || seen.state === "completed" || seen.state === "failed" || (seen.waitExpired && slice === left)) return seen;
      if (acceptance || seen.waitExpired) continue;
    } catch (error) {
      caller.throwIfAborted();
      if (error instanceof TaskReceiptError && error.receiptId === request.receiptId && error.status === 408 && acceptance) {
        if (slice === left) throw error;
        missing = error; disconnected = false; continue;
      }
      const transportExpired = transportEnd.aborted && (error === transportEnd.reason || (error instanceof Error && error.name === "AbortError"));
      if (!recoverable(error) && !transportExpired) throw error;
      disconnected = true;
    }
    const pause = Math.min(backoff, end - performance.now());
    if (pause > 0) await delay(pause, undefined, { signal: caller }).catch(error => { caller.throwIfAborted(); throw error; });
    backoff = Math.min(500, backoff * 2);
  }
}
