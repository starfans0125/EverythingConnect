import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { AuditEntry } from "./safety-guard.js";
import { auditTransaction, openAuditFile, verifyAuditFile } from "./audit-database.js";

const auditFormat = 0x45434131; // ECA1
const keyMatch = "json_valid(entry) AND json_extract(entry,'$.id')=?";
const maxSequence = (1n << 63n) - 1n;
interface AuditMeta { storeId: string; floor: bigint }
export interface PreparedAudit { storeId: string; id: string; order: bigint; encoded: string }

function metadata(db: DatabaseSync): AuditMeta {
  const query = db.prepare("SELECT store_id AS storeId,pruned_through AS floor FROM audit_meta WHERE singleton=1");
  query.setReadBigInts(true);
  const row = query.get() as unknown as AuditMeta | undefined;
  if (!row || typeof row.storeId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(row.storeId) || typeof row.floor !== "bigint") {
    throw new Error("Cannot verify the audit store identity");
  }
  return row;
}

/** An untagged database may be an original audit history or a new empty file. */
export function inspectAuditStore(db: DatabaseSync): AuditMeta | undefined {
  const app = db.prepare("PRAGMA application_id").get()?.application_id, version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (app === auditFormat && version === 1) return metadata(db);
  if (app !== 0 || version !== 0) throw new Error("Unrecognized audit database format");
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
  if (!tables.length && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()) return;
  const columns = db.prepare("PRAGMA table_info(audit_entries)").all();
  if (tables.length !== 1 || tables[0].name !== "audit_entries" || columns.length !== 2 ||
      columns[0].name !== "sequence" || columns[0].type !== "INTEGER" || columns[0].pk !== 1 ||
      columns[1].name !== "entry" || columns[1].type !== "TEXT" || columns[1].notnull !== 1) {
    throw new Error("Existing database is not a recognized audit history");
  }
}

export class AuditStore {
  private readonly db: DatabaseSync;
  private readonly info: BigIntStats;
  readonly storeId: string;
  private order: bigint;
  private readonly cutoff: StatementSync;
  private readonly existing: StatementSync;
  private readonly insert: StatementSync;

  constructor(readonly path: string, private readonly capacity: number) {
    const { db, info } = openAuditFile(path, "create", 3000)!;
    try {
      let meta = inspectAuditStore(db);
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal" &&
          db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal") throw new Error("Could not enable audit WAL mode");
      db.exec("PRAGMA journal_size_limit=4194304; PRAGMA synchronous=FULL");
      if (!meta) meta = auditTransaction(db, () => {
        const current = inspectAuditStore(db);
        if (current) return current;
        db.exec(`CREATE TABLE IF NOT EXISTS audit_entries(sequence INTEGER PRIMARY KEY,entry TEXT NOT NULL) STRICT;
          CREATE TABLE audit_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),store_id TEXT NOT NULL,pruned_through INTEGER NOT NULL) STRICT;
          CREATE INDEX audit_by_event ON audit_entries(json_extract(entry,'$.id')) WHERE json_valid(entry);
          PRAGMA application_id=${auditFormat}; PRAGMA user_version=1`);
        db.prepare("INSERT INTO audit_meta VALUES (1,?,0)").run(randomUUID());
        return metadata(db);
      });
      this.db = db; this.info = info; this.storeId = meta.storeId;
      const largest = db.prepare("SELECT MAX(sequence) AS n FROM audit_entries"); largest.setReadBigInts(true);
      const top = largest.get()?.n as bigint | null;
      this.order = top !== null && top > meta.floor ? top : meta.floor;
      this.cutoff = db.prepare("SELECT sequence FROM audit_entries ORDER BY sequence DESC LIMIT 1 OFFSET ?");
      this.cutoff.setReadBigInts(true);
      this.existing = db.prepare("SELECT entry=? AS identical FROM audit_entries WHERE " + keyMatch + " LIMIT 2");
      this.insert = db.prepare("INSERT INTO audit_entries(sequence,entry) VALUES (?,?)");
      if (this.cutoff.get(capacity)) auditTransaction(db, () => this.prune());
      verifyAuditFile(path, info);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private prune(): void {
    const cutoff = this.cutoff.get(this.capacity)?.sequence;
    if (typeof cutoff !== "bigint") return;
    this.db.prepare("DELETE FROM audit_entries WHERE sequence<=?").run(cutoff);
    if (this.db.prepare("SELECT 1 FROM audit_entries WHERE sequence<=? LIMIT 1").get(cutoff)) throw new Error("Audit retention was not confirmed");
    if (this.db.prepare("UPDATE audit_meta SET pruned_through=max(pruned_through,?) WHERE singleton=1").run(cutoff).changes !== 1) {
      throw new Error("Audit retention boundary is unavailable");
    }
  }

  load(): AuditEntry[] {
    return this.db.prepare("SELECT entry FROM audit_entries ORDER BY sequence DESC LIMIT ?").all(this.capacity)
      .reverse().map(row => JSON.parse(String(row.entry)) as AuditEntry);
  }

  prepare(entry: AuditEntry): PreparedAudit {
    const clock = BigInt(Math.floor((performance.timeOrigin + performance.now()) * 1000));
    this.order = clock > this.order ? clock : this.order + 1n;
    return { storeId: this.storeId, id: entry.id, order: this.order, encoded: JSON.stringify(entry) };
  }

  commit(record: PreparedAudit): void {
    if (record.storeId !== this.storeId) throw new Error("Audit record belongs to another store");
    verifyAuditFile(this.path, this.info);
    auditTransaction(this.db, () => {
      const meta = metadata(this.db);
      if (meta.storeId !== this.storeId) throw new Error("Audit store identity has changed");
      const existing = this.existing.all(record.encoded, record.id);
      if (existing.length) {
        if (existing.some(row => row.identical !== 1)) throw new Error("A different audit entry already owns ID " + record.id);
        return;
      }
      if (record.order <= meta.floor) return;
      let slot = record.order;
      const occupied = this.db.prepare("SELECT 1 FROM audit_entries WHERE sequence=?");
      while (slot <= maxSequence && occupied.get(slot)) slot++;
      if (slot > maxSequence) throw new Error("Audit sequence range exhausted");
      if (this.insert.run(slot, record.encoded).changes !== 1) throw new Error("Audit insert was not confirmed");
      if (!this.db.prepare("SELECT 1 FROM audit_entries WHERE sequence=? AND entry=? AND " + keyMatch).get(slot, record.encoded, record.id)) {
        throw new Error("Stored audit entry does not match the observed call");
      }
      this.prune();
      if (slot > this.order) this.order = slot;
      verifyAuditFile(this.path, this.info);
    });
    verifyAuditFile(this.path, this.info);
  }

  append(entry: AuditEntry): void { this.commit(this.prepare(entry)); }

  close(): void { this.db.close(); }
}
