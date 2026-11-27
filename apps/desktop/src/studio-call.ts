import type { CallRequest, JoinedCallReceipt, ReceiptReference } from "@everything-connect/daemon";
import { api, ApiError, apiResponse, type CallResult } from "./api.js";

async function* responseChunks(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  try {
    for (;;) { const next = await reader.read(); if (next.done) return; yield next.value; }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

/** Switching forms may detach an observer. Only an acknowledged follow accepts its abort signal. */
export async function studioCall(body: CallRequest, observer: AbortSignal, announce: (receipt: JoinedCallReceipt) => void,
  admitted?: (reference: ReceiptReference) => void): Promise<CallResult> {
  if (admitted && body.joinWaitMs === undefined) {
    const { readCallReceiptStream, callReceiptMediaType, TaskReceiptError } = await import("@everything-connect/daemon/call-receipt");
    observer.throwIfAborted();
    const requestId = crypto.randomUUID(), request = { ...body, protocol: "studio" as const };
    const response = await apiResponse("call/receipt", { method: "POST", body: request, receiptRequestId: requestId });
    if (!response.body || response.headers.get("content-type")?.split(";")[0] !== callReceiptMediaType) {
      await response.body?.cancel(); throw new ApiError(502, "守护进程返回的受理回执格式不符。");
    }
    try {
      return await readCallReceiptStream(responseChunks(response.body), requestId, request, ref => { if (!observer.aborted) admitted(ref); });
    } catch (error) {
      if (error instanceof TaskReceiptError) throw new ApiError(error.status, error.message, undefined, error.receiptId, undefined, error.receiptStoreUnavailable);
      throw error;
    }
  }
  if (body.joinWaitMs === undefined) return api<CallResult>("call", { method: "POST", body });
  const { acknowledgedCall, encodeCallJoin, observedCallRequest, TaskReceiptError, waitForCallResult } = await import("@everything-connect/daemon/call-join");
  observer.throwIfAborted();
  const response = await apiResponse("call", { method: "POST", body: { ...body, protocol: "studio" }, joinHeader: "1" });
  const payload = await response.json();
  if (response.status === 200 && typeof payload?.ok === "boolean") return payload as CallResult;
  const selected = response.status === 202 && acknowledgedCall(payload, "studio");
  if (!selected) throw new ApiError(502, "无法核对守护进程返回的等候回执。");
  observer.throwIfAborted();
  announce({ receiptId: selected.receiptId, receiptState: selected.state });
  const follow = observedCallRequest({ ...body, protocol: "studio" }), header = encodeCallJoin(selected);
  try {
    return await waitForCallResult(selected, body.joinWaitMs, Math.min(2_147_483_647, body.joinWaitMs + 1000), observer, async (waitMs, signal) => {
      try {
        return await api<CallResult>("call/follow", { method: "POST", body: { ...follow, joinWaitMs: waitMs }, joinHeader: header, signal });
      } catch (error) {
        if (error instanceof ApiError) throw new TaskReceiptError(error.status, error.message, error.receiptId ?? selected.receiptId,
          undefined, undefined, error.receiptStoreUnavailable);
        throw error;
      }
    }, error => error instanceof TypeError);
  } catch (error) {
    observer.throwIfAborted();
    if (error instanceof TaskReceiptError) throw new ApiError(error.status, error.message, undefined, selected.receiptId, undefined, error.receiptStoreUnavailable);
    throw error;
  }
}
