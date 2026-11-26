import { z } from "zod";
import { DaemonRequestError } from "./request-error.js";

export const jobPageFields = { limit: z.number().int().min(1).max(100).default(30), packageId: z.string().min(1).max(1024).optional(),
  capabilityId: z.string().min(1).max(1024).optional(), handle: z.string().min(1).max(512 * 1024).optional(), cursor: z.string().min(1).max(2048).optional() };
export const maxJobPageBytes = 1024 * 1024;
const sourceReceipt = z.object({ id: z.string().min(1).max(128), packageId: z.string(), capabilityId: z.string(), protocol: z.string(),
  dryRun: z.boolean(), createdAt: z.iso.datetime() });
export type JobHistoryWitness = z.infer<typeof sourceReceipt> | null;
export function readHistoryWitness(value: unknown): JobHistoryWitness {
  const check = z.array(sourceReceipt).max(1).safeParse(value);
  if (!check.success) throw new DaemonRequestError(502, "Cannot verify the running daemon's receipt history");
  return check.data[0] ?? null;
}

export function decodeJobCursor<T>(cursor: string | undefined, scope: string, key: z.ZodType<T>): T | undefined {
  if (cursor === undefined) return;
  try {
    const bytes = Buffer.from(cursor, "base64url"); if (bytes.toString("base64url") !== cursor) throw new Error();
    return z.tuple([z.literal(scope), key]).parse(JSON.parse(bytes.toString("utf8")))[1];
  } catch { throw new DaemonRequestError(400, "Invalid job cursor for these filters"); }
}
export const encodeJobCursor = (scope: string, key: unknown) => Buffer.from(JSON.stringify([scope, key])).toString("base64url");
export const jobTextOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
export const missingJobAnchor = () => new DaemonRequestError(409, "Job history cursor is unavailable. Refresh from the first page");

export function addHandleFilter(expression: string, handle: string, where: string[], bindings: (string | number | bigint)[]): void {
  const number = Number(handle), numeric = Number.isFinite(number) && String(number) === handle;
  where.push(expression + (numeric ? " IN (?,?)" : "=?")); bindings.push(handle);
  if (numeric) bindings.push(number);
}
