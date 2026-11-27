import { closeSync, constants, lstatSync, openSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sqliteBusy } from "./receipt-files.js";

const require = createRequire(import.meta.url);

/** Reserve SQLite's kernel-managed writer lock on an empty private file. No database pages are written. */
export function lockDiscovery(stateDir: string) {
  const directory = realpathSync.native(stateDir);
  const path = join(directory, ".daemon-owner.lock");
  try { closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.size !== 0n ||
      (process.getuid && (info.uid !== BigInt(process.getuid()) || (info.mode & 0o077n))) ||
      ["-journal", "-wal", "-shm"].some(suffix => lstatSync(path + suffix, { throwIfNoEntry: false }))) {
    throw new Error("Expected an empty private daemon ownership file");
  }
  const verify = () => {
    const current = lstatSync(join(stateDir, ".daemon-owner.lock"), { bigint: true, throwIfNoEntry: false });
    if (!current || current.dev !== info.dev || current.ino !== info.ino || current.birthtimeNs !== info.birthtimeNs) {
      throw new Error("Daemon ownership file was replaced");
    }
  };
  const uri = pathToFileURL(path);
  uri.searchParams.set("mode", "rw");
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(uri.href, { timeout: 0 });
  try {
    db.exec("PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE");
    verify();
    return { directory, verify, close: () => db.close() };
  } catch (error) {
    db.close();
    if (sqliteBusy(error)) throw new Error("A daemon already owns this state directory");
    throw error;
  }
}
