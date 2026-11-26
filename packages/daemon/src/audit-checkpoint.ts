import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { auditTransaction, openAuditFile, verifyAuditFile } from "./audit-database.js";
import type { PreparedAudit } from "./audit-store.js";
import type { AuditEntry } from "./safety-guard.js";

const journalFormat = 0x45435031; // ECP1
export interface AuditCheckpoint extends PreparedAudit { seal: string }
export interface AuditCheckpointView {
  heads(limit: number): { id: string; order: bigint }[];
  get(id: string): AuditCheckpoint | undefined;
}
const signature = (record: PreparedAudit) => createHash("sha256").update(JSON.stringify([record.storeId, record.id, String(record.order)]))
  .update("\0").update(record.encoded).digest("hex");
const headerSignature = (store: string, id: string, order: bigint, seal: string) =>
  createHash("sha256").update(JSON.stringify([store, id, String(order), seal])).digest("hex");

export function verifyAuditCheckpoint(row: AuditCheckpoint): AuditEntry {
  if (signature(row) !== row.seal) throw new Error("Audit checkpoint digest mismatch for " + row.id);
  const entry = JSON.parse(row.encoded) as AuditEntry;
  if (!entry || entry.id !== row.id) throw new Error("Audit checkpoint ID mismatch for " + row.id);
  return entry;
}

/** The private journal belongs to one primary history. It is created only after a primary append fails. */
export class AuditCheckpoints {
  readonly path: string;
  constructor(private readonly directory: string, private readonly storeId: string, private readonly capacity: number) {
    this.path = join(directory, storeId + ".sqlite");
  }

  private available(create = false): boolean {
    let info = lstatSync(this.directory, { throwIfNoEntry: false });
    if (!info && create) {
      try { mkdirSync(this.directory, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      info = lstatSync(this.directory);
    }
    if (info && (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))))) {
      throw new Error("Expected a private audit checkpoint directory");
    }
    return !!info;
  }

  private inspect(db: DatabaseSync): boolean {
    const app = db.prepare("PRAGMA application_id").get()?.application_id, version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (app === 0 && version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()) return false;
    if (app !== journalFormat || version !== 1) throw new Error("Unrecognized pending audit database");
    if (db.prepare("SELECT store_id FROM pending_meta WHERE singleton=1").get()?.store_id !== this.storeId) {
      throw new Error("Pending audits belong to a different primary history");
    }
    return true;
  }

  put(record: PreparedAudit): boolean {
    return this.store([record], record.id);
  }

  putAll(records: readonly PreparedAudit[]): void { if (records.length) this.store(records); }

  private store(records: readonly PreparedAudit[], retainedId?: string): boolean {
    if (records.some(record => record.storeId !== this.storeId)) throw new Error("Audit record belongs to another history");
    this.available(true);
    const { db, info } = openAuditFile(this.path, "create")!;
    try {
      this.inspect(db);
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal" &&
          db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal") throw new Error("Could not enable checkpoint WAL mode");
      db.exec("PRAGMA synchronous=FULL; PRAGMA journal_size_limit=0");
      if (process.platform === "darwin") db.exec("PRAGMA fullfsync=ON");
      if (db.prepare("PRAGMA synchronous").get()?.synchronous !== 2 ||
          (process.platform === "darwin" && db.prepare("PRAGMA fullfsync").get()?.fullfsync !== 1)) throw new Error("Could not sync audit checkpoints");
      const retained = auditTransaction(db, () => {
        if (!this.inspect(db)) {
          db.exec(`CREATE TABLE pending_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),store_id TEXT NOT NULL) STRICT;
            CREATE TABLE pending_audits(id TEXT PRIMARY KEY,ordering INTEGER NOT NULL,entry TEXT NOT NULL,seal TEXT NOT NULL) STRICT, WITHOUT ROWID;
            CREATE INDEX pending_audit_order ON pending_audits(ordering DESC,id DESC);
            PRAGMA application_id=${journalFormat}; PRAGMA user_version=1`);
          db.prepare("INSERT INTO pending_meta VALUES(1,?)").run(this.storeId);
        }
        db.exec("CREATE TABLE IF NOT EXISTS pending_headers(id TEXT PRIMARY KEY REFERENCES pending_audits(id) ON DELETE CASCADE,seal TEXT NOT NULL) STRICT, WITHOUT ROWID");
        const add = db.prepare("INSERT INTO pending_audits VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING");
        const confirm = db.prepare("SELECT 1 FROM pending_audits WHERE id=? AND ordering=? AND seal=? AND entry=?");
        const addHeader = db.prepare("INSERT INTO pending_headers VALUES (?,?) ON CONFLICT(id) DO NOTHING");
        const confirmHeader = db.prepare("SELECT 1 FROM pending_headers WHERE id=? AND seal=?");
        for (const record of records) {
          const seal = signature(record);
          add.run(record.id, record.order, record.encoded, seal);
          if (!confirm.get(record.id, record.order, seal, record.encoded)) throw new Error("Could not confirm the original audit checkpoint " + record.id);
          const header = headerSignature(this.storeId, record.id, record.order, seal);
          addHeader.run(record.id, header);
          if (!confirmHeader.get(record.id, header)) throw new Error("Audit checkpoint header conflicts with the original");
        }
        const older = db.prepare("SELECT ordering,id FROM pending_audits ORDER BY ordering DESC,id DESC LIMIT 1 OFFSET ?");
        older.setReadBigInts(true);
        const cutoff = older.get(this.capacity);
        if (cutoff) {
          db.prepare("DELETE FROM pending_audits WHERE (ordering,id)<=(?,?)").run(cutoff.ordering, cutoff.id);
          if (older.get(this.capacity)) throw new Error("Pending audit retention was not confirmed");
        }
        verifyAuditFile(this.path, info);
        return retainedId === undefined || !!db.prepare("SELECT 1 FROM pending_audits WHERE id=?").get(retainedId);
      });
      verifyAuditFile(this.path, info);
      return retained;
    } finally { db.close(); }
  }

  private read<T>(read: (db?: DatabaseSync) => T): T {
    if (!this.available()) return read();
    const opened = openAuditFile(this.path, "read");
    if (!opened) return read();
    const { db, info } = opened;
    try {
      db.exec("BEGIN");
      if (!this.inspect(db)) return read();
      const value = read(db);
      verifyAuditFile(this.path, info); return value;
    } finally { db.close(); }
  }

  ids(after: string, limit: number): string[] {
    return this.read(db => db ? db.prepare("SELECT id FROM pending_audits WHERE id>? ORDER BY id LIMIT ?").all(after, limit).map(row => String(row.id)) : []);
  }

  snapshot<T>(read: (view?: AuditCheckpointView) => T): T {
    return this.read(db => {
      if (!db) return read();
      const hasHeaders = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pending_headers'").get();
      const heads = db.prepare("SELECT p.id,p.ordering AS 'order',p.seal," + (hasHeaders ? "h.seal" : "NULL") + " AS header FROM pending_audits p " +
        (hasHeaders ? "LEFT JOIN pending_headers h ON h.id=p.id " : "") + "ORDER BY p.ordering DESC,p.id DESC LIMIT ?");
      const one = db.prepare("SELECT id,ordering AS 'order',entry AS encoded,seal FROM pending_audits WHERE id=?");
      heads.setReadBigInts(true); one.setReadBigInts(true);
      const get = (id: string) => {
        const row = one.get(id);
        return row && { ...row, storeId: this.storeId } as unknown as AuditCheckpoint;
      };
      return read({ get, heads: limit => heads.all(limit).map(row => {
        const id = String(row.id), order = row.order as bigint;
        if (row.header === null) verifyAuditCheckpoint(get(id)!); // Older checkpoint records have only a full-payload seal.
        else if (row.header !== headerSignature(this.storeId, id, order, String(row.seal))) throw new Error("Audit checkpoint header mismatch for " + id);
        return { id, order };
      }) });
    });
  }

  release(tokens: Pick<AuditCheckpoint, "id" | "seal">[], confirmed: (record: PreparedAudit) => boolean, verifyPrimary: () => void): number {
    if (!tokens.length || !this.available()) return 0;
    const opened = openAuditFile(this.path, "write");
    if (!opened) return 0;
    const { db, info } = opened;
    try {
      return auditTransaction(db, () => {
        if (!this.inspect(db)) throw new Error("Missing audit checkpoint store");
        const lookup = db.prepare("SELECT id,ordering AS 'order',entry AS encoded,seal FROM pending_audits WHERE id=?");
        lookup.setReadBigInts(true);
        const remove = db.prepare("DELETE FROM pending_audits WHERE id=? AND seal=?");
        const remaining = db.prepare("SELECT 1 FROM pending_audits WHERE id=?");
        let released = 0;
        for (const token of tokens) {
          const row = lookup.get(token.id);
          if (!row || row.seal !== token.seal) continue;
          const original = { ...row, storeId: this.storeId } as unknown as AuditCheckpoint;
          verifyAuditCheckpoint(original);
          if (!confirmed(original)) continue;
          remove.run(token.id, token.seal);
          if (remaining.get(token.id)) throw new Error("Audit checkpoint changed before cleanup");
          released++;
        }
        verifyAuditFile(this.path, info); verifyPrimary();
        return released;
      });
    } finally { db.close(); }
  }
}
