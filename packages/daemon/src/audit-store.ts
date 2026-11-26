import { closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AuditEntry } from "./safety-guard.js";

const require = createRequire(import.meta.url);

function checkFile(path: string): boolean {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1 || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      throw new Error("Audit database files must be private regular files: " + path);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export class AuditStore {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly capacity: number) {
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    for (const suffix of ["-wal", "-shm", "-journal"]) checkFile(path + suffix);
    if (!checkFile(path)) {
      closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    }
    const db = new DatabaseSync(path, { timeout: 3000 });
    try {
      if (db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal") throw new Error("Could not enable audit WAL mode");
      db.exec(`
        PRAGMA journal_size_limit = 4194304;
        CREATE TABLE IF NOT EXISTS audit_entries (
          sequence INTEGER PRIMARY KEY,
          entry TEXT NOT NULL
        ) STRICT;
      `);
      this.db = db;
      this.prune();
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private prune(): void {
    this.db.prepare(`
      DELETE FROM audit_entries WHERE sequence <= (
        SELECT sequence FROM audit_entries ORDER BY sequence DESC LIMIT 1 OFFSET ?
      )
    `).run(this.capacity);
  }

  load(): AuditEntry[] {
    return this.db.prepare("SELECT entry FROM audit_entries ORDER BY sequence").all()
      .map(row => JSON.parse(String(row.entry)) as AuditEntry);
  }

  append(entry: AuditEntry): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const encoded = JSON.stringify(entry);
      const saved = this.db.prepare("INSERT INTO audit_entries (entry) VALUES (?)").run(encoded);
      if (saved.changes !== 1) throw new Error("Audit insert was not confirmed");
      this.prune();
      if (this.db.prepare("SELECT 1 FROM audit_entries WHERE sequence=? AND entry=?").get(saved.lastInsertRowid, encoded) === undefined) {
        throw new Error("Stored audit entry does not match the observed call");
      }
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void { this.db.close(); }
}
