import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, unlinkSync, type BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { processExists } from "./discovery.js";
import { DaemonRequestError, TaskReceiptError } from "./request-error.js";
import type { TaskReceipt } from "./receipt-store.js";
import { readObservedOutcome, saveObservedOutcome, type DispatchPhase, type PreparedOutcome } from "./receipt-outcome.js";

const require = createRequire(import.meta.url);
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ownerPattern = new RegExp("^ecw1:(" + uuid + "):(\\d+):(\\d+)$");
const filePattern = new RegExp("^(" + uuid + ")\\.sqlite$");
const applicationId = 0x45435731; // ECW1
const readonlyRollback = 776; // SQLITE_READONLY_ROLLBACK
const heldHere = new Set<string>();
const inspect = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const privateEntry = (info: BigIntStats) => !process.getuid || (info.uid === BigInt(process.getuid()) && !(info.mode & 0o077n));
const regular = (info: BigIntStats | undefined): info is BigIntStats => !!info && info.isFile() && info.nlink === 1n && privateEntry(info);
const tag = (name: string, info: BigIntStats) => `ecw1:${name}:${info.dev}:${info.ino}`;
function checkCompanions(file: string): void {
  const journal = inspect(file + "-journal");
  if ((journal && !regular(journal)) || inspect(file + "-wal") || inspect(file + "-shm")) throw new Error("Unexpected receipt outcome database companion");
}

function openWitnessReader(path: string, expected: BigIntStats, allowRollback: boolean): DatabaseSync {
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  checkCompanions(path);
  const db = new DatabaseSync(path, { readOnly: true, timeout: 0 });
  try {
    db.exec("PRAGMA trusted_schema=OFF; BEGIN");
    if (db.prepare("PRAGMA application_id").get()?.application_id !== applicationId) throw new Error("Invalid receipt owner database");
    const current = inspect(path);
    if (!regular(current) || current.dev !== expected.dev || current.ino !== expected.ino) throw new Error("Receipt owner file was replaced");
    return db;
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode !== readonlyRollback) throw error;
    if (!allowRollback) throw new DaemonRequestError(503, "Receipt writer checkpoint needs SQLite rollback recovery by a writable receipt store");
  }
  // Check the physical SQLite application_id before allowing SQLite to restore any pages from its hot journal.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd, { bigint: true }), header = Buffer.alloc(100), journal = inspect(path + "-journal");
    if (!regular(current) || current.dev !== expected.dev || current.ino !== expected.ino || !regular(journal) || !journal.size ||
        readSync(fd, header, 0, header.length, 0) !== header.length || header.toString("ascii", 0, 16) !== "SQLite format 3\0" ||
        header.readUInt32BE(68) !== applicationId) throw new Error("Cannot verify the receipt writer's interrupted checkpoint");
    checkCompanions(path);
    const named = inspect(path);
    if (!regular(named) || named.dev !== expected.dev || named.ino !== expected.ino) throw new Error("Receipt owner file changed before rollback recovery");
    const restored = new DatabaseSync(path, { timeout: 0 });
    try {
      restored.exec("PRAGMA trusted_schema=OFF");
      if (restored.prepare("PRAGMA application_id").get()?.application_id !== applicationId) throw new Error("Invalid recovered receipt owner database");
    } finally { restored.close(); }
  } finally { closeSync(fd); }
  return openWitnessReader(path, expected, false);
}

/** Only a readable, unlocked file with our application ID proves release. I/O errors are inconclusive. */
function released(path: string, info: BigIntStats, allowRollback: boolean): boolean {
  if (heldHere.has(path)) return false;
  try {
    openWitnessReader(path, info, allowRollback).close(); return true;
  } catch { return false; }
}

export function receiptOwnerObserver(databasePath?: string, allowRollback = false): (pid: number, id: string | null) => boolean {
  const pids = new Map<number, boolean>(), owners = new Map<string, boolean>();
  return (pid, id) => {
    if (!pids.has(pid)) pids.set(pid, processExists(pid));
    if (!pids.get(pid)) return false;
    if (!databasePath || !id) return true;
    const known = owners.get(id);
    if (known !== undefined) return known;
    const match = ownerPattern.exec(id);
    if (!match) return true; // Older writers only recorded a PID and a token.
    let alive = true;
    try {
      const dir = databasePath + ".owners", path = join(dir, match[1] + ".sqlite");
      if (!heldHere.has(path)) {
        const parent = inspect(dir), info = parent?.isDirectory() && privateEntry(parent) ? inspect(path) : undefined;
        if (regular(info) && String(info.dev) === match[2] && String(info.ino) === match[3]) alive = !released(path, info, allowRollback);
      }
    } catch { /* Keep the reservation when its witness cannot be inspected. */ }
    owners.set(id, alive);
    return alive;
  };
}

function removeIfSame(path: string, original: BigIntStats): void {
  try {
    const info = inspect(path);
    if (!regular(info) || info.dev !== original.dev || info.ino !== original.ino) return;
    const journalPath = path + "-journal", journal = inspect(journalPath);
    if (journal) {
      // An exclusive-mode writer can leave its empty rollback journal after a committed checkpoint and a hard exit.
      if (!regular(journal) || journal.size !== 0n) return;
      const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
      const db = new DatabaseSync(path, { readOnly: true, timeout: 0 });
      try {
        if (db.prepare("PRAGMA application_id").get()?.application_id !== applicationId || db.prepare("PRAGMA user_version").get()?.user_version !== 1) return;
      } finally { db.close(); }
      const current = inspect(journalPath);
      if (!regular(current) || current.dev !== journal.dev || current.ino !== journal.ino || current.size !== 0n) return;
      unlinkSync(journalPath);
    }
    const current = inspect(path);
    if (regular(current) && current.dev === original.dev && current.ino === original.ino) unlinkSync(path);
  } catch { /* A future writer can reclaim an unused lease file. */ }
}

/** A stopped writer can leave a committed terminal observation in its independently locked witness. */
export class RetiredReceiptOutcomes {
  private readonly readers = new Map<string, DatabaseSync | null>();
  constructor(private readonly mainPath?: string, private readonly allowRollback = false) {}

  private remember(owner: string, db: DatabaseSync | null): DatabaseSync | null {
    if (this.readers.size >= 16) {
      const first = this.readers.keys().next().value!;
      this.readers.get(first)?.close();
      this.readers.delete(first);
    }
    this.readers.set(owner, db);
    return db;
  }

  private reader(owner: string | null): DatabaseSync | null {
    if (!owner || !this.mainPath) return null;
    const known = this.readers.get(owner);
    if (known !== undefined) return known;
    const match = ownerPattern.exec(owner);
    if (!match) return null;
    const dir = this.mainPath + ".owners", file = join(dir, match[1] + ".sqlite"), parent = inspect(dir);
    if (heldHere.has(file)) return null;
    if (parent && (!parent.isDirectory() || !privateEntry(parent))) throw new Error("Cannot verify the receipt owner directory");
    const info = parent && inspect(file);
    if (!info) return this.remember(owner, null);
    if (!regular(info) || tag(match[1], info) !== owner) throw new Error("Cannot verify the original receipt owner file");
    const db = openWitnessReader(file, info, this.allowRollback);
    try {
      const current = inspect(file);
      if (!regular(current) || tag(match[1], current) !== owner) throw new Error("Receipt owner file changed while reading");
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      const recorded = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='terminal_outcomes'").get();
      if (version === 1 && recorded) {
        return this.remember(owner, db);
      }
      if (version !== 0 || recorded) throw new Error("Unrecognized or incomplete receipt outcome store");
    } catch (error) { db.close(); throw error; }
    db.close(); return this.remember(owner, null);
  }

  candidates(owner: string | null): Iterable<{ id: string }> {
    const db = this.reader(owner);
    return db ? db.prepare("SELECT id FROM terminal_outcomes ORDER BY finished_at DESC,id").iterate() as unknown as Iterable<{ id: string }> : [];
  }

  hasOutcomes(owner: string | null): boolean {
    return !!this.reader(owner)?.prepare("SELECT 1 FROM terminal_outcomes LIMIT 1").get();
  }

  get(owner: string | null, receipt: TaskReceipt, phase: DispatchPhase, includeResult: boolean): PreparedOutcome | undefined {
    try {
      const db = this.reader(owner);
      if (db && owner) return readObservedOutcome(db, owner, receipt, phase, includeResult);
    } catch (error) {
      if (error instanceof TaskReceiptError) throw error;
      const code = (error as { errcode?: number }).errcode;
      if (typeof code === "number" && [5, 6].includes(code & 255)) throw error;
      throw new TaskReceiptError(503, error instanceof Error ? error.message : "Could not verify the writer checkpoint", receipt.id);
    }
  }

  close(): void { for (const db of this.readers.values()) db?.close(); this.readers.clear(); }
}

// All new witnesses are created under the main database's writer transaction.
function reclaimUnused(dir: string, main: DatabaseSync, mainPath: string): void {
  const entries = opendirSync(dir);
  let committed: DatabaseSync | undefined;
  try {
    for (let i = 0; i < 64; i++) {
      const entry = entries.readSync();
      if (!entry) break;
      const name = filePattern.exec(entry.name)?.[1];
      if (!name || !entry.isFile()) continue;
      const path = join(dir, entry.name);
      if (heldHere.has(path)) continue;
      const info = inspect(path);
      if (!regular(info) || !released(path, info, true)) continue;
      const remaining = main.prepare("SELECT 1 FROM task_receipts WHERE owner_id = ? AND state IN ('accepted','dispatched') LIMIT 1").get(tag(name, info));
      if (!remaining) {
        // The caller is inside a write transaction. Its own uncommitted recovery cannot authorize deletion.
        try {
          const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
          committed ??= new DatabaseSync(mainPath, { readOnly: true, timeout: 0 });
          if (!committed.prepare("SELECT 1 FROM task_receipts WHERE owner_id=? AND state IN ('accepted','dispatched') LIMIT 1").get(tag(name, info))) {
            removeIfSame(path, info);
          }
        } catch { /* Recheck on a later writer reservation. */ }
      }
    }
  } finally { entries.closeSync(); committed?.close(); }
}

export interface ReceiptOwnerLease {
  id: string;
  record(receipt: TaskReceipt, phase: DispatchPhase, value: PreparedOutcome): void;
  read(receipt: TaskReceipt, phase: DispatchPhase): PreparedOutcome | undefined;
  forget(id: string): void;
  close(settled: boolean): void;
}

export function acquireReceiptOwner(databasePath: string, main: DatabaseSync): ReceiptOwnerLease {
  const dir = databasePath + ".owners";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = inspect(dir);
  if (!parent?.isDirectory() || !privateEntry(parent)) throw new Error("Expected a private receipt owner directory");
  reclaimUnused(dir, main, databasePath);
  const name = randomUUID(), path = join(dir, name + ".sqlite");
  closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
  const info = inspect(path);
  if (!regular(info)) throw new Error("Expected a private receipt owner file");
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { timeout: 0 });
    if (db.prepare("PRAGMA locking_mode=EXCLUSIVE").get()?.locking_mode !== "exclusive") throw new Error("Could not retain the receipt owner lock");
    db.exec(`PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF; PRAGMA application_id=${applicationId}; BEGIN EXCLUSIVE; COMMIT`);
    heldHere.add(path);
  } catch (error) { db?.close(); removeIfSame(path, info); throw error; }
  const lock = db, id = tag(name, info);
  let durable = false;
  return { id, record(receipt, phase, value) {
    const current = inspect(path);
    if (!regular(current) || tag(name, current) !== id) throw new Error("Receipt owner file changed before checkpoint");
    checkCompanions(path);
    if (!durable) {
      if (inspect(path + "-journal")) throw new Error("Unexpected rollback journal before the first checkpoint");
      if (lock.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") throw new Error("Could not enable the receipt outcome journal");
      lock.exec("PRAGMA journal_size_limit=0; PRAGMA synchronous=FULL");
      if (process.platform === "darwin") lock.exec("PRAGMA fullfsync=ON");
      if (lock.prepare("PRAGMA synchronous").get()?.synchronous !== 2 ||
          (process.platform === "darwin" && lock.prepare("PRAGMA fullfsync").get()?.fullfsync !== 1)) throw new Error("Could not make receipt outcome durable");
      durable = true;
    }
    saveObservedOutcome(lock, id, receipt, phase, value);
    const published = inspect(path);
    if (!regular(published) || tag(name, published) !== id) throw new Error("Receipt owner file changed during checkpoint");
  }, read(receipt, phase) {
    return durable ? readObservedOutcome(lock, id, receipt, phase, true) : undefined;
  }, forget(receiptId) {
    if (durable) lock.prepare("DELETE FROM terminal_outcomes WHERE id=?").run(receiptId);
  }, close(settled) {
    lock.close();
    heldHere.delete(path);
    if (settled) removeIfSame(path, info);
  } };
}
