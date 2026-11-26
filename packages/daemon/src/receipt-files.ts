import { lstatSync } from "node:fs";

export const sqliteSuffixes = ["-wal", "-shm", "-journal"];
export function receiptFile(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid()))) {
    throw new Error("Expected a local receipt database owned by the current user");
  }
  return info;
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
