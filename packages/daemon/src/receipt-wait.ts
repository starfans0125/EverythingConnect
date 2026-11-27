import { setTimeout as delay } from "node:timers/promises";
import { untilAborted } from "@everything-connect/drivers";
import { DaemonRequestError, TaskReceiptError } from "./request-error.js";
import { sqliteBusy } from "./receipt-files.js";
import type { ReceiptKey, TaskReceipt } from "./receipt-store.js";

export const receiptWaitHeader = "x-ec-receipt-wait";
export type ReceiptIdentity = Pick<TaskReceipt, "id" | "packageId" | "capabilityId" | "protocol" | "dryRun" | "idempotencyKey" | "requestFingerprint" | "createdAt">;

export function receiptIdentity({ id, packageId, capabilityId, protocol, dryRun, idempotencyKey, requestFingerprint, createdAt }: ReceiptIdentity): ReceiptIdentity {
  return { id, packageId, capabilityId, protocol, dryRun, idempotencyKey, requestFingerprint, createdAt };
}

export function sameReceipt(original: ReceiptIdentity, current: TaskReceipt): boolean {
  const released = current.idempotencyKey === undefined && (current.state === "failed" || current.state === "cancelled" || current.state === "unknown");
  return current.id === original.id && current.packageId === original.packageId && current.capabilityId === original.capabilityId &&
    current.protocol === original.protocol && current.dryRun === original.dryRun && current.createdAt === original.createdAt &&
    current.requestFingerprint === original.requestFingerprint && (released || current.idempotencyKey === original.idempotencyKey);
}

export async function waitForTerminalReceipt(
  selector: string | ReceiptKey, timeoutMs: number, signal: AbortSignal,
  read: (target: string | ReceiptKey, signal: AbortSignal) => TaskReceipt | undefined | Promise<TaskReceipt | undefined>,
  change?: (previous: TaskReceipt | undefined, signal: AbortSignal, remainingMs: number) => Promise<TaskReceipt | undefined> | undefined,
): Promise<TaskReceipt> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new RangeError("Invalid receipt wait timeout");
  const end = performance.now() + timeoutMs, timer = AbortSignal.timeout(timeoutMs);
  const stop = AbortSignal.any([signal, timer]);
  let last: TaskReceipt | undefined;
  let intervalMs = 50, first = true;
  const nextPoll = async () => {
    await delay(intervalMs, undefined, { signal: stop });
    intervalMs = Math.min(1000, intervalMs * 2);
  };
  try {
    for (;;) {
      stop.throwIfAborted();
      // A retry may move the key to a different receipt while we wait.
      let receipt: TaskReceipt | undefined;
      const watch = first ? undefined : change?.(last, stop, Math.max(1, Math.ceil(end - performance.now())));
      if (!first && !watch) await nextPoll();
      first = false;
      try { receipt = await untilAborted(watch ?? Promise.resolve(read(last?.id ?? selector, stop)), stop); }
      catch (error) { if (!sqliteBusy(error)) throw error; }
      stop.throwIfAborted();
      if (receipt) {
        if (last && !sameReceipt(last, receipt)) throw new TaskReceiptError(503, "Cannot verify the original task receipt", last.id);
        if (receipt.state !== "accepted" && receipt.state !== "dispatched") return receipt;
        if (receipt.state !== last?.state) intervalMs = 50;
        last = receipt;
      }
      if (!receipt && watch) await nextPoll();
    }
  } catch (error) {
    if (timer.aborted && stop.reason === timer.reason) {
      const detail = last ? last.id + " (last observed state " + last.state + ")"
        : typeof selector === "string" ? selector : "for " + selector.packageId + "/" + selector.capabilityId;
      const message = "Timed out waiting for task receipt " + detail;
      if (last) throw new TaskReceiptError(408, message, last.id, last.state);
      throw new DaemonRequestError(408, message);
    }
    stop.throwIfAborted();
    throw error;
  }
}
