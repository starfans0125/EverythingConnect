import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { auditFileIdentity, auditTransaction } from "./audit-database.js";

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
export const auditDatabaseSchema = z.enum(["primary", "checkpoint"]);
export type AuditDatabase = z.infer<typeof auditDatabaseSchema>;
export const auditCompactSelection = z.strictObject({ database: auditDatabaseSchema, ifStoreId: z.uuidv4().optional() });
export type AuditCompactSelection = z.infer<typeof auditCompactSelection>;
export const auditCompactionSchema = z.strictObject({
  format: z.literal("ec-audit-compaction/1"), database: auditDatabaseSchema, storeId: z.uuidv4().nullable(),
  status: z.enum(["absent", "complete", "writer-busy", "checkpoint-busy"]),
  operation: z.enum(["none", "incremental", "rebuilt"]), before: fileSpace.nullable(), after: fileSpace.nullable(),
  summaries: z.strictObject({ refreshed: count, unverified: count }),
}).refine(s => s.status === "absent" ? !s.before && !s.after && s.operation === "none" : !!s.before && !!s.after);
export type AuditCompaction = z.infer<typeof auditCompactionSchema>;

export function needsAuditCheckpoint(file: NonNullable<AuditStorage["primary"]>): boolean {
  const slack = file.databaseBytes - file.pageCount * file.pageSize;
  return file.walBytes > 0 && (slack >= 1024 * 1024 || file.walBytes > 4 * 1024 * 1024);
}

export function configureNewAuditFile(db: DatabaseSync): void {
  if (db.prepare("PRAGMA page_count").get()?.page_count === 0) db.exec("PRAGMA auto_vacuum=INCREMENTAL");
}

const pageStats = "SELECT page_size,page_count,freelist_count,auto_vacuum FROM pragma_page_size,pragma_page_count,pragma_freelist_count,pragma_auto_vacuum";
const minReusableBytes = 1024 * 1024, batchBytes = 256 * 1024;

export function auditReclaimBatch(db: DatabaseSync): number {
  const s = db.prepare(pageStats).get()!, free = Number(s.freelist_count), size = Number(s.page_size);
  if (s.auto_vacuum !== 2 || free * size < minReusableBytes || free * 4 < Number(s.page_count)) return 0;
  return Math.max(1, Math.floor(batchBytes / size));
}

/** Reclaim one idle batch, leaving small freelists available to subsequent calls. */
export function reclaimAuditPages(db: DatabaseSync, verify: () => void): boolean {
  if (!auditReclaimBatch(db)) return false;
  auditTransaction(db, () => {
    verify();
    const pages = auditReclaimBatch(db);
    if (pages) db.exec("PRAGMA incremental_vacuum(" + pages + ")");
    verify();
  });
  return auditReclaimBatch(db) > 0;
}

/** Sample file lengths separately from the pages visible to this SQLite snapshot (which may live in the WAL). */
export function auditFileSpace(db: DatabaseSync, path: string): NonNullable<AuditStorage["primary"]> {
  const row = db.prepare(pageStats).get()!;
  const pageSize = Number(row.page_size), freePages = Number(row.freelist_count);
  const length = (suffix: string) => Number(auditFileIdentity(path + suffix)?.size ?? 0n);
  return fileSpace.parse({ databaseBytes: length(""), walBytes: length("-wal"), sharedMemoryBytes: length("-shm"),
    rollbackJournalBytes: length("-journal"), pageSize, pageCount: row.page_count, freePages, reusableBytes: pageSize * freePages,
    autoVacuum: ["none", "full", "incremental"][Number(row.auto_vacuum)] });
}
