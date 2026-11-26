import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, opendirSync, unlinkSync, type BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { processExists } from "./discovery.js";

const require = createRequire(import.meta.url);
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ownerPattern = new RegExp("^ecw1:(" + uuid + "):(\\d+):(\\d+)$");
const filePattern = new RegExp("^(" + uuid + ")\\.sqlite$");
const applicationId = 0x45435731; // ECW1
const heldHere = new Set<string>();
const inspect = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const privateEntry = (info: BigIntStats) => !process.getuid || (info.uid === BigInt(process.getuid()) && !(info.mode & 0o077n));
const regular = (info: BigIntStats | undefined): info is BigIntStats => !!info && info.isFile() && info.nlink === 1n && privateEntry(info);
const tag = (name: string, info: BigIntStats) => `ecw1:${name}:${info.dev}:${info.ino}`;

/** Only a readable, unlocked file with our application ID proves release. I/O errors are inconclusive. */
function released(path: string): boolean {
  if (heldHere.has(path)) return false;
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  try {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 0 });
    try { return db.prepare("PRAGMA application_id").get()?.application_id === applicationId; }
    finally { db.close(); }
  } catch { return false; }
}

export function receiptOwnerObserver(databasePath?: string): (pid: number, id: string | null) => boolean {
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
        if (regular(info) && String(info.dev) === match[2] && String(info.ino) === match[3]) alive = !released(path);
      }
    } catch { /* Keep the reservation when its witness cannot be inspected. */ }
    owners.set(id, alive);
    return alive;
  };
}

function removeIfSame(path: string, original: BigIntStats): void {
  try {
    const info = inspect(path);
    if (regular(info) && info.dev === original.dev && info.ino === original.ino) unlinkSync(path);
  } catch { /* A future writer can reclaim an unused lease file. */ }
}

// All new witnesses are created under the main database's writer transaction.
function reclaimUnused(dir: string, main: DatabaseSync): void {
  const entries = opendirSync(dir);
  try {
    for (let i = 0; i < 64; i++) {
      const entry = entries.readSync();
      if (!entry) break;
      const name = filePattern.exec(entry.name)?.[1];
      if (!name || !entry.isFile()) continue;
      const path = join(dir, entry.name);
      if (heldHere.has(path)) continue;
      const info = inspect(path);
      if (!regular(info) || !released(path)) continue;
      const remaining = main.prepare("SELECT 1 FROM task_receipts WHERE owner_id = ? AND state IN ('accepted','dispatched') LIMIT 1").get(tag(name, info));
      if (!remaining) removeIfSame(path, info);
    }
  } finally { entries.closeSync(); }
}

export interface ReceiptOwnerLease { id: string; close(settled: boolean): void }

export function acquireReceiptOwner(databasePath: string, main: DatabaseSync): ReceiptOwnerLease {
  const dir = databasePath + ".owners";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = inspect(dir);
  if (!parent?.isDirectory() || !privateEntry(parent)) throw new Error("Expected a private receipt owner directory");
  reclaimUnused(dir, main);
  const name = randomUUID(), path = join(dir, name + ".sqlite");
  closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
  const info = inspect(path);
  if (!regular(info)) throw new Error("Expected a private receipt owner file");
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { timeout: 0 });
    db.exec(`PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA application_id = ${applicationId}; BEGIN EXCLUSIVE`);
    heldHere.add(path);
  } catch (error) { db?.close(); removeIfSame(path, info); throw error; }
  const lock = db;
  return { id: tag(name, info), close(settled) {
    lock.close();
    heldHere.delete(path);
    if (settled) removeIfSame(path, info);
  } };
}
