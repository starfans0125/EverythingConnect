import { z } from "zod";

export const receiptIdentitySchema = z.strictObject({ id: z.string().min(1).max(128), createdAt: z.string(), packageId: z.string(),
  capabilityId: z.string(), protocol: z.string(), dryRun: z.boolean(), idempotencyKey: z.string().optional(), requestFingerprint: z.string().optional() });
export const receiptReferenceSchema = z.strictObject({ format: z.literal("ec-receipt-reference/1"), receipt: receiptIdentitySchema });
