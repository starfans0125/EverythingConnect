import { setTimeout as delay } from "node:timers/promises";
import { sqliteBusy } from "./receipt-files.js";

/** Yield to the lock owner and keep one deadline across attempts. */
export async function retrySqliteBusy<T>(work: () => T | Promise<T>, signal?: AbortSignal, timeoutMs = 5000): Promise<T> {
  const end = performance.now() + timeoutMs;
  for (let backoff = 5; ; backoff = Math.min(50, backoff * 2)) {
    signal?.throwIfAborted();
    try { return await work(); }
    catch (error) {
      const left = end - performance.now();
      if (!sqliteBusy(error) || left <= 0) throw error;
      try { await delay(Math.min(backoff, left), undefined, { signal }); }
      catch (aborted) { signal?.throwIfAborted(); throw aborted; }
      signal?.throwIfAborted();
      if (performance.now() >= end) throw error;
    }
  }
}
