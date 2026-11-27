import { z } from "zod";
import type { CallRequest } from "./runtime.js";
import { DaemonRequestError } from "./request-error.js";
export { TaskReceiptError } from "./request-error.js";
export { waitForCallResult } from "./client-receipt-wait.js";

export const callProtocol = z.enum(["cli", "mcp", "acp", "openapi", "http", "studio"]);
export const callJoinHeader = "x-ec-call-join";
export const callJoinSelection = z.strictObject({
  version: z.literal(1), receiptId: z.string().min(1).max(128), createdAt: z.iso.datetime(),
  state: z.enum(["accepted", "dispatched"]), writerProtocol: z.string().min(1).max(32), protocol: callProtocol,
  sessionStrategy: z.enum(["stateless", "daemon-pooled"]), requestFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});
export type CallJoinSelection = z.infer<typeof callJoinSelection>;

export function acknowledgedCall(response: unknown, protocol: CallJoinSelection["protocol"]): CallJoinSelection | undefined {
  const selector = response && typeof response === "object" && "joinReceipt" in response ? response.joinReceipt : undefined;
  const parsed = callJoinSelection.safeParse(selector);
  if (parsed.success && parsed.data.protocol === protocol) return parsed.data;
}

export function observedCallRequest({ approveDestructive: _approval, forceRetryUnknown: _force, retryOf: _retry, ...follow }: CallRequest) {
  return follow;
}

/** Keep the original call's entire argument allowance available on a follow request. */
export function encodeCallJoin(selection: CallJoinSelection): string {
  const bytes = new TextEncoder().encode(JSON.stringify(selection));
  if (bytes.length > 1536) throw new DaemonRequestError(400, "Call join receipt is too large");
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeCallJoin(header: string | string[] | undefined): CallJoinSelection {
  if (typeof header === "string" && header.length <= 2048 && /^[A-Za-z0-9_-]+$/.test(header)) {
    try {
      const bytes = Uint8Array.from(atob(header.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
      return callJoinSelection.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    }
    catch { /* Report a bounded request error for invalid selectors. */ }
  }
  throw new DaemonRequestError(400, "A valid call join receipt is required");
}
