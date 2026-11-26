import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToLoop, setTimeout as delay } from "node:timers/promises";
import { sha256Hex } from "@everything-connect/ir";
import { sqliteBusy } from "./receipt-store.js";
import { DaemonRequestError } from "./request-error.js";

const require = createRequire(import.meta.url);
export const importStoreName = ".ec-imports.sqlite";
const applicationId = 0x45434931;
const suffixes = ["", "-journal", "-wal", "-shm"];

/** A synchronous SQLite busy timeout would also stall the owner that needs to release the lock. */
export async function retryRegistryBusy<T>(work: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  const deadline = performance.now() + 5000;
  for (let backoff = 5; ; backoff = Math.min(50, backoff * 2)) {
    signal?.throwIfAborted();
    try { return await work(); }
    catch (error) {
      if (!sqliteBusy(error) || performance.now() >= deadline) throw error;
      try { await delay(backoff, undefined, { signal }); }
      catch (aborted) { signal?.throwIfAborted(); throw aborted; }
    }
  }
}

/** The database and rollback journal are part of the same catalog observation. */
export function importStoreStamp(path: string): string | undefined {
  const parts: string[] = [];
  let main = false;
  let hasSidecar = false;
  for (const suffix of suffixes) {
    const info = lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false });
    if (!info) continue;
    if (!info.isFile() || info.nlink !== 1n || (process.getuid && (info.uid !== BigInt(process.getuid()) || (info.mode & 0o022n)))) {
      throw new Error("Expected a regular imported-package database file owned by the current user: " + path + suffix);
    }
    if (!suffix) main = true;
    else hasSidecar = true;
    if (suffix !== "-shm") parts.push(suffix, String(info.dev), String(info.ino), String(info.size), String(info.mtimeNs), String(info.ctimeNs));
  }
  if (hasSidecar && !main) throw new Error("Found a journal without its imported-package database");
  return main ? parts.join(":") : undefined;
}

export function hasImportSchema(db: DatabaseSync): boolean {
  const id = db.prepare("PRAGMA application_id").get()?.application_id;
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (id === applicationId && version === 1) return true;
  if (id === 0 && version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) return false;
  throw new Error("Unrecognized imported-package database format");
}

function openImportSnapshot(path: string): DatabaseSync {
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  // A surviving rollback journal may require SQLite to recover a departed writer.
  const journal = lstatSync(path + "-journal", { throwIfNoEntry: false });
  const db = new DatabaseSync(path, { readOnly: !journal, timeout: 0 });
  try {
    db.exec("PRAGMA trusted_schema = OFF; BEGIN");
    return db;
  } catch (error) { db.close(); throw error; }
}

export function readImportStore<T>(path: string, work: (db: DatabaseSync) => T): T {
  const db = openImportSnapshot(path);
  try { return work(db); } finally { db.close(); }
}

export async function readImportSnapshot<T>(path: string, work: (db: DatabaseSync) => T | Promise<T>): Promise<T> {
  const db = openImportSnapshot(path);
  try { return await work(db); } finally { db.close(); }
}

const hasRevision = (db: DatabaseSync) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'catalog_revision'").get());

function addRevisionTracking(db: DatabaseSync): void {
  if (hasRevision(db)) return;
  db.exec("CREATE TABLE catalog_revision (id INTEGER PRIMARY KEY CHECK(id = 1), epoch TEXT NOT NULL, generation INTEGER NOT NULL)");
  db.exec("INSERT INTO catalog_revision VALUES (1, lower(hex(randomblob(16))), 0)");
  // Old register/update/remove clients also execute these triggers inside their own transaction.
  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    db.exec("CREATE TRIGGER catalog_" + event + " AFTER " + event + " ON packages BEGIN UPDATE catalog_revision SET generation = generation + 1 WHERE id = 1; END");
  }
}

export function transactionRevision(db: DatabaseSync): string {
  if (!hasImportSchema(db)) return "empty";
  if (!hasRevision(db)) {
    // Original stores remain readable without a migration until the next successful write.
    const entries = db.prepare("SELECT id, digest FROM packages ORDER BY id").all();
    return sha256Hex(JSON.stringify(entries));
  }
  const revision = db.prepare("SELECT epoch || ':' || generation AS revision FROM catalog_revision WHERE id = 1").get()?.revision;
  if (typeof revision !== "string" || !/^[a-f0-9]{32}:[0-9]+$/.test(revision)) throw new Error("Invalid imported catalog revision");
  return revision;
}

export function importedCatalogRevision(path: string): string {
  return readImportStore(path, transactionRevision);
}

/** Read revisions and fetch definitions on demand from a single SQLite snapshot. */
export function visitImportedPackages(path: string, visit: (id: string, digest: string, load: () => string) => void): void {
  readImportStore(path, db => {
    if (!hasImportSchema(db)) return;
    const lookup = db.prepare("SELECT CASE WHEN length(CAST(definition AS BLOB)) <= 8388608 THEN definition END AS definition FROM packages WHERE id = ?");
    for (const { id, digest } of db.prepare("SELECT id, digest FROM packages ORDER BY id").iterate()) {
      if (typeof id !== "string" || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid imported-package record");
      visit(id, digest, () => {
        const data = lookup.get(id)?.definition;
        if (typeof data !== "string" || sha256Hex(data) !== digest) throw new Error("Invalid imported-package definition: " + id);
        return data;
      });
    }
  });
}

export type ImportWrite = { action: "insert" | "update"; id: string; data: string; digest: string } | { action: "delete"; id: string };

export interface ImportTransactionOptions { expectedRevision: string; signal?: AbortSignal; beforeCommit?: () => Promise<void> }

/** Compare the catalog the caller validated under the SQLite write reservation, before changing records or schema. */
export async function writeImportTransaction<T>(path: string, { expectedRevision, signal, beforeCommit }: ImportTransactionOptions,
  work: (db: DatabaseSync) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  if (!importStoreStamp(path)) {
    if (expectedRevision !== "empty") throw new DaemonRequestError(412, "Imported catalog was removed before the change");
    closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
  }
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const opened = lstatSync(path, { bigint: true });
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL");
    if (process.platform === "darwin") db.exec("PRAGMA fullfsync = ON");
    await retryRegistryBusy(() => db.exec("BEGIN IMMEDIATE"), signal);
    if (transactionRevision(db) !== expectedRevision) throw new DaemonRequestError(412, "Imported catalog changed before the write transaction");
    if (!hasImportSchema(db)) {
      db.exec("CREATE TABLE packages (id TEXT PRIMARY KEY COLLATE NOCASE, digest TEXT NOT NULL, definition TEXT NOT NULL) WITHOUT ROWID");
      db.exec("PRAGMA application_id = " + applicationId + "; PRAGMA user_version = 1");
    }
    addRevisionTracking(db);
    const result = await work(db);
    if (signal) await yieldToLoop();
    await retryRegistryBusy(async () => {
      if (beforeCommit) await beforeCommit();
      signal?.throwIfAborted();
      const current = lstatSync(path, { bigint: true });
      if (current.dev !== opened.dev || current.ino !== opened.ino || current.nlink !== 1n) throw new Error("Imported-package database was replaced during a change");
      db.exec("COMMIT");
    }, signal);
    return result;
  } finally { db.close(); } // Closing an uncommitted transaction rolls back its entire batch.
}

export async function applyImportWrites(db: DatabaseSync, writes: ImportWrite[], signal?: AbortSignal): Promise<void> {
  const insert = db.prepare("INSERT INTO packages (digest, definition, id) VALUES (?, ?, ?)");
  const update = db.prepare("UPDATE packages SET digest = ?, definition = ? WHERE id = ?");
  const remove = db.prepare("DELETE FROM packages WHERE id = ?");
  let lastYield = performance.now();
  for (const item of writes) {
    if (performance.now() - lastYield >= 12) {
      await yieldToLoop();
      lastYield = performance.now();
      signal?.throwIfAborted();
    }
    const row = item.action === "delete" ? remove.run(item.id) :
      (item.action === "insert" ? insert : update).run(item.digest, item.data, item.id);
    if (row.changes !== 1) throw new Error("Imported package changed before commit: " + item.id);
  }
}

export function writeImportedPackages(path: string, writes: ImportWrite[], options: ImportTransactionOptions) {
  return writeImportTransaction(path, options, db => applyImportWrites(db, writes, options.signal));
}
