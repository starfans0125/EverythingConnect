import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync, type BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);
export type AuditFileId = Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">;
export function auditFileId({ dev, ino, birthtimeNs }: AuditFileId): AuditFileId { return { dev, ino, birthtimeNs }; }
export function auditFileIdentity(path: string): BigIntStats | undefined {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1n || (process.getuid && (info.uid !== BigInt(process.getuid()) || (info.mode & 0o077n))))) {
    throw new Error("Audit database files must be private regular files: " + path);
  }
  return info;
}

export function verifyAuditFile(path: string, original: AuditFileId): void {
  const current = auditFileIdentity(path);
  if (!current || current.dev !== original.dev || current.ino !== original.ino || current.birthtimeNs !== original.birthtimeNs) throw new Error("Audit database was replaced: " + path);
}

export function prepareAuditFile(path: string, mode: "create" | "write" | "read", expected?: AuditFileId) {
  let info = auditFileIdentity(path);
  if (expected && (info?.dev !== expected.dev || info.ino !== expected.ino || info.birthtimeNs !== expected.birthtimeNs)) throw new Error("Audit database was replaced: " + path);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (auditFileIdentity(path + suffix) && !info && !(info = auditFileIdentity(path))) throw new Error("Audit journal exists without its database");
  }
  if (!info) {
    if (mode !== "create") return;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try { closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    info = auditFileIdentity(path);
    if (!info) throw new Error("Audit database disappeared during open");
  }
  return info;
}

export function openAuditFile(path: string, mode: "create" | "write" | "read", timeout = 0, expected?: AuditFileId) {
  const info = prepareAuditFile(path, mode, expected);
  if (!info) return;
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  // SQLite derives the WAL and shared-memory names from the opened path. A retargeted
  // parent junction must not reuse the previous database's live WAL mapping.
  const physical = realpathSync.native(path);
  verifyAuditFile(physical, info);
  const url = pathToFileURL(physical);
  url.searchParams.set("mode", "rw"); // prepareAuditFile already created the file when needed.
  const db = new DatabaseSync(mode === "read" ? physical : url.href, { readOnly: mode === "read", timeout });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    if (physical !== path) verifyAuditFile(physical, info);
    verifyAuditFile(path, info);
    return { db, info };
  } catch (error) { db.close(); throw error; }
}

export function auditTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work(); db.exec("COMMIT"); return value;
  } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
}
