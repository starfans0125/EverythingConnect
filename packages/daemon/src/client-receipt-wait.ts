import type { CallJoinSelection } from "./call-join.js";
import type { ObservedJob, ObserveJobRequest } from "./observe-job.js";
import { DaemonRequestError, TaskReceiptError } from "./request-error.js";
import type { CallResult } from "./runtime.js";

export const maxReceiptWaitSlice = (transportTimeout: number) => Math.max(1, transportTimeout - Math.min(1000, Math.ceil(transportTimeout / 4)));

function waitWindow(duration: number, transportTimeout: number, caller: AbortSignal) {
  const end = performance.now() + duration;
  // Leave enough time for the last HTTP response to carry the server's final observation.
  const transportEnd = AbortSignal.timeout(Math.min(2_147_483_647, duration + Math.min(100, transportTimeout)));
  return { left: () => Math.ceil(end - performance.now()), transportEnd, signal: AbortSignal.any([caller, transportEnd]),
    maxSlice: maxReceiptWaitSlice(transportTimeout) };
}

async function backOff(ms: number, remaining: number, caller: AbortSignal): Promise<void> {
  if (remaining <= 0) return;
  await new Promise<void>((resolve, reject) => {
    caller.throwIfAborted();
    const timer = setTimeout(() => { caller.removeEventListener("abort", abort); resolve(); }, Math.min(ms, remaining));
    function abort() { clearTimeout(timer); reject(caller.reason); }
    caller.addEventListener("abort", abort, { once: true });
  });
}

/** Repeat only passive reads. The first acknowledged monitor ID is carried across connections and time slices. */
export async function waitForRecordedOutcome(request: ObserveJobRequest, duration: number, transportTimeout: number, caller: AbortSignal,
  read: (body: ObserveJobRequest, signal: AbortSignal) => Promise<ObservedJob>, recoverable: (error: unknown) => boolean): Promise<ObservedJob> {
  const window = waitWindow(duration, transportTimeout, caller), { transportEnd, signal, maxSlice } = window;
  let monitorId = request.monitorId, last: ObservedJob | undefined, missing: TaskReceiptError | undefined, disconnected = false, backoff = 25;
  for (;;) {
    caller.throwIfAborted();
    const left = window.left();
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
    await backOff(backoff, window.left(), caller);
    backoff = Math.min(500, backoff * 2);
  }
}

/** The caller has already received the exact admission. Only the supplied passive read can be retried. */
export async function waitForCallResult(selection: CallJoinSelection, duration: number, transportTimeout: number, caller: AbortSignal,
  read: (waitMs: number, signal: AbortSignal) => Promise<CallResult>, recoverable: (error: unknown) => boolean): Promise<CallResult> {
  const window = waitWindow(duration, transportTimeout, caller), id = selection.receiptId;
  let lastTimeout: TaskReceiptError | undefined, disconnected = false, backoff = 25;
  for (;;) {
    caller.throwIfAborted();
    const left = window.left(), slice = Math.min(window.maxSlice, left);
    if (left <= 0 || window.transportEnd.aborted) {
      if (lastTimeout && !disconnected) throw lastTimeout;
      throw new TaskReceiptError(disconnected ? 503 : 408, disconnected ? "Could not reconnect to verify the selected call result" :
        "Timed out waiting for task receipt " + id, id, lastTimeout?.receiptState ?? selection.state);
    }
    try {
      const result = await read(slice, window.signal);
      if (!result || result.receiptId !== id || result.receiptState !== "completed" || result.ok !== true ||
          result.joined !== true || result.deduplicated !== true) {
        throw new TaskReceiptError(502, "Received an unexpected result for the selected call", id);
      }
      return result;
    } catch (error) {
      caller.throwIfAborted();
      if (error instanceof TaskReceiptError && error.receiptId !== id) throw new TaskReceiptError(502, "Received an error for a different task receipt", id);
      if (error instanceof TaskReceiptError && error.status === 408) {
        if (slice === left) throw error;
        lastTimeout = error; disconnected = false; backoff = 25; continue;
      }
      const expired = window.transportEnd.aborted && (error === window.transportEnd.reason || (error instanceof Error && error.name === "AbortError"));
      if (!recoverable(error) && !expired) {
        if (error instanceof TaskReceiptError) throw error;
        if (error instanceof DaemonRequestError) throw new TaskReceiptError(error.status, error.message, id);
        throw new TaskReceiptError(502, "Could not read the response for the selected call", id);
      }
      disconnected = true;
    }
    await backOff(backoff, window.left(), caller);
    backoff = Math.min(500, backoff * 2);
  }
}
