import { z } from "zod";
import { taskReceiptStates, type ReceiptReference } from "./receipt-identity.js";
import { receiptReferenceSchema } from "./receipt-reference-schema.js";
export { receiptReferenceSchema } from "./receipt-reference-schema.js";
import { DaemonRequestError, TaskReceiptError } from "./request-error.js";
export { TaskReceiptError } from "./request-error.js";
import type { CallRequest, CallResult } from "./runtime.js";

export const callReceiptHeader = "x-ec-receipt-request";
export const callReceiptMediaType = "application/x-ndjson";
export type AdmissionObserver = (reference: ReceiptReference, source: "created" | "matched") => void;
const admission = z.strictObject({ format: z.literal("ec-call-admission/1"), requestId: z.uuidv4(), source: z.enum(["created", "matched"]),
  reference: receiptReferenceSchema });
const failure = z.strictObject({ status: z.number().int().min(400).max(599), message: z.string(), receiptId: z.string(),
  receiptState: z.enum(taskReceiptStates).optional(), auditId: z.string().optional(), receiptStoreUnavailable: z.literal(true).optional() });

/** A foreground call sends exactly one committed identity and one outcome on the same connection. */
export async function readCallReceiptStream(chunks: AsyncIterable<Uint8Array>, requestId: string, request: CallRequest,
  announce: (reference: ReceiptReference) => void, expectedFingerprint?: string): Promise<CallResult> {
  let reference: ReceiptReference | undefined, result: CallResult | undefined, bytes = 0;
  const text: string[] = [], decoder = new TextDecoder("utf-8", { fatal: true });
  const invalid = (message: string) => reference ? new TaskReceiptError(502, message, reference.receipt.id) : new DaemonRequestError(502, message);
  try {
    for await (const chunk of chunks) {
      let start = 0;
      while (start < chunk.length) {
        if (result) throw invalid("Unexpected data after the call result");
        const line = chunk.indexOf(10, start), end = line < 0 ? chunk.length : line;
        bytes += end - start;
        if (bytes > (reference ? 64 : 8) * 1024 * 1024) throw invalid("Call receipt stream frame exceeds its size limit");
        let frame: unknown;
        try {
          text.push(decoder.decode(chunk.subarray(start, end), { stream: line < 0 }));
          if (line < 0) break;
          frame = JSON.parse(text.join(""));
        } catch { throw invalid("Invalid JSON in the call receipt stream"); }
        text.length = 0; bytes = 0; start = line + 1;
        if (!reference) {
          const parsed = admission.safeParse(frame);
          if (!parsed.success || parsed.data.requestId !== requestId) throw invalid("Invalid call admission acknowledgement");
          const { receipt } = parsed.data.reference;
          if (receipt.packageId !== request.packageId || receipt.capabilityId !== request.capabilityId || receipt.dryRun !== !!request.dryRun ||
              receipt.idempotencyKey !== request.idempotencyKey || !receipt.requestFingerprint || !/^[a-f0-9]{64}$/.test(receipt.requestFingerprint) ||
              (expectedFingerprint && receipt.requestFingerprint !== expectedFingerprint) ||
              (parsed.data.source === "created" ? receipt.protocol !== (request.protocol ?? "http") : !request.idempotencyKey)) {
            throw invalid("The acknowledged receipt does not match the call");
          }
          reference = parsed.data.reference;
          announce(structuredClone(reference));
        } else {
          if (!frame || typeof frame !== "object") throw invalid("Invalid call result frame");
          if ("callError" in frame) {
            const error = failure.safeParse(frame.callError);
            if (!error.success || error.data.receiptId !== reference.receipt.id) throw invalid("The error does not match the admitted call");
            const e = error.data; throw new TaskReceiptError(e.status, e.message, e.receiptId, e.receiptState, e.auditId, e.receiptStoreUnavailable);
          }
          const value = frame as CallResult;
          if (value.receiptId !== reference.receipt.id || typeof value.ok !== "boolean" || value.receiptStorage === "session" ||
              (value.ok ? value.receiptState !== "completed" : !["unknown", "cancelled", "failed"].includes(value.receiptState ?? ""))) {
            throw invalid("The result does not match the admitted call");
          }
          result = value;
        }
      }
    }
    if (!result) throw invalid("The call receipt stream ended before a complete result");
    return result;
  } catch (error) {
    if (error instanceof DaemonRequestError || !reference) throw error;
    throw new TaskReceiptError(503, "Lost the connection after admission. Read the selected receipt to check its outcome.", reference.receipt.id);
  }
}
