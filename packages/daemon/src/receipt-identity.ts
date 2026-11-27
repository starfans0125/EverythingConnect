import type { ReceiptKey, TaskReceipt } from "./receipt-store.js";
import { z } from "zod";

export const taskReceiptStates = ["accepted", "dispatched", "completed", "failed", "cancelled", "unknown"] as const;
export type ReceiptIdentity = Pick<TaskReceipt, "id" | "packageId" | "capabilityId" | "protocol" | "dryRun" | "idempotencyKey" | "requestFingerprint" | "createdAt">;
export const receiptIdentitySchema = z.strictObject({ id: z.string().min(1).max(128), createdAt: z.string(), packageId: z.string(),
  capabilityId: z.string(), protocol: z.string(), dryRun: z.boolean(), idempotencyKey: z.string().optional(), requestFingerprint: z.string().optional() });
export const receiptReferenceSchema = z.strictObject({ format: z.literal("ec-receipt-reference/1"), receipt: receiptIdentitySchema });
export type ReceiptReference = z.infer<typeof receiptReferenceSchema>;

export function receiptIdentity({ id, packageId, capabilityId, protocol, dryRun, idempotencyKey, requestFingerprint, createdAt }: ReceiptIdentity): ReceiptIdentity {
  return { id, packageId, capabilityId, protocol, dryRun, idempotencyKey, requestFingerprint, createdAt };
}

export function receiptReference(receipt: ReceiptIdentity): ReceiptReference {
  return { format: "ec-receipt-reference/1", receipt: receiptIdentity(receipt) };
}

export function sameReceipt(original: ReceiptIdentity, current: TaskReceipt): boolean {
  const released = current.idempotencyKey === undefined && (current.state === "failed" || current.state === "cancelled" || current.state === "unknown");
  return current.id === original.id && current.packageId === original.packageId && current.capabilityId === original.capabilityId &&
    current.protocol === original.protocol && current.dryRun === original.dryRun && current.createdAt === original.createdAt &&
    current.requestFingerprint === original.requestFingerprint && (released || current.idempotencyKey === original.idempotencyKey);
}

/** Bind a history response to its selector and requested body before giving it to a caller. */
export function matchesReceiptView(selector: string | ReceiptKey, value: unknown, includeResult: boolean, expected?: ReceiptIdentity): value is TaskReceipt {
  if (!value || typeof value !== "object") return false;
  const row = value as TaskReceipt;
  if (typeof row.id !== "string" || !row.id || typeof row.packageId !== "string" || typeof row.capabilityId !== "string" ||
      typeof row.protocol !== "string" || typeof row.dryRun !== "boolean" || typeof row.createdAt !== "string" ||
      typeof row.updatedAt !== "string" || !taskReceiptStates.includes(row.state)) return false;
  if (typeof selector === "string" ? row.id !== selector : row.packageId !== selector.packageId ||
      row.capabilityId !== selector.capabilityId || row.idempotencyKey !== selector.idempotencyKey) return false;
  if (expected && !sameReceipt(expected, row)) return false;
  const hasBody = Object.hasOwn(row, "cachedResult");
  if (!includeResult) return !hasBody;
  if (row.resultAvailable !== hasBody) return false;
  if (row.resultEvidence !== undefined && !["verified", "unsealed", "writer-checkpoint", "session"].includes(row.resultEvidence)) return false;
  return !hasBody || (row.state === "completed" && row.cachedResult !== undefined && row.resultOmitted === undefined);
}
