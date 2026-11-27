import { lstatSync, type BigIntStats } from "node:fs";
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

export class ReceiptDatabaseChanged extends DaemonRequestError {
  constructor() { super(503, "The original receipt database is no longer at its opened path"); }
}

export function verifyReceiptFile(path: string, expected: ReceiptFileId): void {
  let current: ReturnType<typeof receiptFile>;
  try { current = receiptFile(path); } catch { throw new ReceiptDatabaseChanged(); }
  if (!current || current.dev !== expected.dev || current.ino !== expected.ino || current.birthtimeNs !== expected.birthtimeNs) throw new ReceiptDatabaseChanged();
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
