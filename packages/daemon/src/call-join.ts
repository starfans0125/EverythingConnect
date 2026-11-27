import { z } from "zod";
import { DaemonRequestError } from "./request-error.js";

export const callProtocol = z.enum(["cli", "mcp", "acp", "openapi", "http", "studio"]);
export const callJoinHeader = "x-ec-call-join";
export const callJoinSelection = z.strictObject({
  version: z.literal(1), receiptId: z.string().min(1).max(128), createdAt: z.iso.datetime(),
  state: z.enum(["accepted", "dispatched"]), writerProtocol: z.string().min(1).max(32), protocol: callProtocol,
  sessionStrategy: z.enum(["stateless", "daemon-pooled"]), requestFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});
export type CallJoinSelection = z.infer<typeof callJoinSelection>;

/** Keep the original call's entire argument allowance available on a follow request. */
export function encodeCallJoin(selection: CallJoinSelection): string {
  return Buffer.from(JSON.stringify(selection)).toString("base64url");
}

export function decodeCallJoin(header: string | string[] | undefined): CallJoinSelection {
  if (typeof header === "string" && header.length <= 2048 && /^[A-Za-z0-9_-]+$/.test(header)) {
    try { return callJoinSelection.parse(JSON.parse(Buffer.from(header, "base64url").toString("utf8"))); }
    catch { /* Report a bounded request error for invalid selectors. */ }
  }
  throw new DaemonRequestError(400, "A valid call join receipt is required");
}
