import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { auditFileIdentity } from "./audit-database.js";

const count = z.number().int().nonnegative();
const fileSpace = z.strictObject({
  databaseBytes: count, walBytes: count, sharedMemoryBytes: count, rollbackJournalBytes: count,
  pageSize: z.number().int().min(512).max(65536).refine(n => (n & (n - 1)) === 0),
  pageCount: count, freePages: count, reusableBytes: count, autoVacuum: z.enum(["none", "full", "incremental"]),
}).refine(s => s.freePages <= s.pageCount && s.reusableBytes === s.freePages * s.pageSize);
export const auditStorageSchema = z.strictObject({
  format: z.literal("ec-audit-storage/1"), storeId: z.uuidv4().nullable(), primary: fileSpace.nullable(), checkpoint: fileSpace.nullable(),
}).refine(s => (!s.storeId || !!s.primary) && (!s.checkpoint || !!s.storeId));
export type AuditStorage = z.infer<typeof auditStorageSchema>;

/** Sample file lengths separately from the pages visible to this SQLite snapshot (which may live in the WAL). */
export function auditFileSpace(db: DatabaseSync, path: string): NonNullable<AuditStorage["primary"]> {
  const row = db.prepare("SELECT page_size,page_count,freelist_count,auto_vacuum FROM pragma_page_size,pragma_page_count,pragma_freelist_count,pragma_auto_vacuum").get()!;
  const pageSize = Number(row.page_size), freePages = Number(row.freelist_count);
  const length = (suffix: string) => Number(auditFileIdentity(path + suffix)?.size ?? 0n);
  return fileSpace.parse({ databaseBytes: length(""), walBytes: length("-wal"), sharedMemoryBytes: length("-shm"),
    rollbackJournalBytes: length("-journal"), pageSize, pageCount: row.page_count, freePages, reusableBytes: pageSize * freePages,
    autoVacuum: ["none", "full", "incremental"][Number(row.auto_vacuum)] });
}
