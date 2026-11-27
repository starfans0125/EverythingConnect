import { lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { DaemonRequestError } from "./request-error.js";

export const sqliteSuffixes = ["-wal", "-shm", "-journal"];
export function receiptFile(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1n || (process.getuid && info.uid !== BigInt(process.getuid())))) {
    throw new Error("Expected a local receipt database owned by the current user");
  }
  return info;
}

export type ReceiptFileId = Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">;
const connections = new WeakMap<DatabaseSync, { path: string; id: ReceiptFileId }>();
const require = createRequire(import.meta.url);

export class ReceiptDatabaseChanged extends DaemonRequestError {
  constructor() { super(503, "The original receipt database is no longer at its opened path"); }
}

export function verifyReceiptFile(path: string, expected: ReceiptFileId): void {
  let current: ReturnType<typeof receiptFile>;
  try { current = receiptFile(path); } catch { throw new ReceiptDatabaseChanged(); }
  if (!current || current.dev !== expected.dev || current.ino !== expected.ino || current.birthtimeNs !== expected.birthtimeNs) throw new ReceiptDatabaseChanged();
}

// SQLite names its WAL and shared-memory resources from the path it opens. A directory
// junction can be redirected while a previous connection still owns those resources.
export function physicalReceiptPath(path: string, id: ReceiptFileId): string {
  const physical = realpathSync.native(path);
  verifyReceiptFile(physical, id);
  return physical;
}

export function bindReceiptConnection(db: DatabaseSync, path: string, physical: string, id: ReceiptFileId): void {
  if (physical !== path) verifyReceiptFile(physical, id);
  verifyReceiptFile(path, id);
  connections.set(db, { path, id });
}

export const receiptConnection = (db: DatabaseSync) => connections.get(db);
export function verifyReceiptConnection(db: DatabaseSync): void {
  const source = connections.get(db);
  if (source) verifyReceiptFile(source.path, source.id);
}

export function openReceiptReader(path: string, timeout = 0, expected?: ReceiptFileId): DatabaseSync | undefined {
  if (expected) verifyReceiptFile(path, expected);
  const selected = inspectReceiptFiles(path);
  if (!selected) { if (expected) throw new ReceiptDatabaseChanged(); return; }
  const { DatabaseSync: Sqlite } = require("node:sqlite") as typeof import("node:sqlite");
  const id = expected ?? selected;
  const physical = physicalReceiptPath(path, id);
  const db = new Sqlite(physical, { readOnly: true, timeout });
  try { bindReceiptConnection(db, path, physical, id); return db; }
  catch (error) { db.close(); throw error; }
}

export function inspectReceiptFiles(path: string) {
  let main = receiptFile(path);
  for (const suffix of sqliteSuffixes) {
    if (receiptFile(path + suffix) && !main) {
      main = receiptFile(path);
      if (!main) throw new Error("Found SQLite journal files without their receipt database");
    }
  }
  return main;
}

export function sqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("errcode" in error) || typeof error.errcode !== "number") return false;
  const code = error.errcode & 255;
  return code === 5 || code === 6; // SQLITE_BUSY or SQLITE_LOCKED
}
