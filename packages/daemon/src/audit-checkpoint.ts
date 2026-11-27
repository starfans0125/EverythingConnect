import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { auditFileId, auditTransaction, openAuditFile, verifyAuditFile } from "./audit-database.js";
import { auditFileSpace, auditReclaimBatch, configureNewAuditFile, needsAuditCheckpoint, reclaimAuditPages } from "./audit-space.js";
import type { PreparedAudit } from "./audit-store.js";
import type { AuditEntry } from "./safety-guard.js";
import { auditListItem } from "./audit-primary-proof.js";
import type { AuditListItem } from "./audit-view.js";

const journalFormat = 0x45435031; // ECP1
export interface AuditCheckpoint extends PreparedAudit { seal: string }
export interface AuditCheckpointView {
  heads(limit: number): { id: string; order: bigint }[];
  get(id: string): AuditCheckpoint | undefined;
  summary(id: string): { item: AuditListItem; clean: boolean } | undefined;
}
const signature = (record: PreparedAudit) => createHash("sha256").update(JSON.stringify([record.storeId, record.id, String(record.order)]))
  .update("\0").update(record.encoded).digest("hex");
const headerSignature = (store: string, id: string, order: bigint, seal: string) =>
  createHash("sha256").update(JSON.stringify([store, id, String(order), seal])).digest("hex");
const summarySignature = (store: string, id: string, order: bigint, bodySeal: string, summary: string) =>
  createHash("sha256").update(JSON.stringify(["audit-checkpoint-summary/1", store, id, String(order), bodySeal, summary])).digest("hex");
const invalidate = "CREATE TRIGGER pending_summary_changed AFTER UPDATE OF entry,id,ordering,seal ON pending_audits BEGIN UPDATE pending_summaries SET version=-1 WHERE id IN (OLD.id,NEW.id); END";
const invalidateRemoval = "CREATE TRIGGER pending_summary_removed AFTER DELETE ON pending_audits BEGIN DELETE FROM pending_summaries WHERE id=OLD.id; END";

export function checkpointSummaryVersion(db: DatabaseSync): number | undefined {
  const triggers = db.prepare("SELECT (SELECT sql FROM sqlite_schema WHERE name='pending_summary_changed') AS edited," +
    "(SELECT sql FROM sqlite_schema WHERE name='pending_summary_removed') AS removed").get();
  if (triggers?.edited === invalidate && triggers.removed === invalidateRemoval) return Number(db.prepare("PRAGMA schema_version").get()!.schema_version);
}

export function verifyAuditCheckpoint(row: AuditCheckpoint): AuditEntry {
  if (signature(row) !== row.seal) throw new Error("Audit checkpoint digest mismatch for " + row.id);
  const entry = JSON.parse(row.encoded) as AuditEntry;
  if (!entry || entry.id !== row.id) throw new Error("Audit checkpoint ID mismatch for " + row.id);
  return entry;
}

export function matchesCheckpointProjection(row: AuditCheckpoint, header: string, summary: string, summarySeal: string): boolean {
  return header === headerSignature(row.storeId, row.id, row.order, row.seal) &&
    summarySeal === summarySignature(row.storeId, row.id, row.order, row.seal, summary) &&
    summary === JSON.stringify(auditListItem(verifyAuditCheckpoint(row)));
}

export function inspectAuditCheckpoint(db: DatabaseSync, storeId: string): boolean {
  const app = db.prepare("PRAGMA application_id").get()?.application_id, version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (app === 0 && version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()) return false;
  if (app !== journalFormat || version !== 1) throw new Error("Unrecognized pending audit database");
  if (db.prepare("SELECT store_id FROM pending_meta WHERE singleton=1").get()?.store_id !== storeId) throw new Error("Pending audits belong to a different primary history");
  return true;
}

/** The private journal belongs to one primary history. It is created only after a primary append fails. */
export class AuditCheckpoints {
  readonly path: string;
  constructor(private readonly directory: string, private readonly storeId: string,
    private readonly retention?: () => { limit: number; confirmed: boolean }, private readonly onPrune?: () => void) {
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
    return inspectAuditCheckpoint(db, this.storeId);
  }

  put(record: PreparedAudit, orderNewEntry?: (latest: bigint) => void): boolean {
    return this.store([record], record.id, orderNewEntry);
  }

  putAll(records: readonly PreparedAudit[]): void { if (records.length) this.store(records); }

  private store(records: readonly PreparedAudit[], retainedId?: string, orderNewEntry?: (latest: bigint) => void): boolean {
    if (!this.retention) throw new Error("Audit checkpoint was opened for observation only");
    const retention = this.retention;
    if (records.some(record => record.storeId !== this.storeId)) throw new Error("Audit record belongs to another history");
    this.available(true);
    const { db, info } = openAuditFile(this.path, "create")!;
    try {
      if (!this.inspect(db)) configureNewAuditFile(db);
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal" &&
          db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal") throw new Error("Could not enable checkpoint WAL mode");
      db.exec("PRAGMA synchronous=FULL; PRAGMA journal_size_limit=0");
      if (process.platform === "darwin") db.exec("PRAGMA fullfsync=ON");
      if (db.prepare("PRAGMA synchronous").get()?.synchronous !== 2 ||
          (process.platform === "darwin" && db.prepare("PRAGMA fullfsync").get()?.fullfsync !== 1)) throw new Error("Could not sync audit checkpoints");
      let pruned = false;
      const retained = auditTransaction(db, () => {
        if (!this.inspect(db)) {
          db.exec(`CREATE TABLE pending_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),store_id TEXT NOT NULL) STRICT;
            CREATE TABLE pending_audits(id TEXT PRIMARY KEY,ordering INTEGER NOT NULL,entry TEXT NOT NULL,seal TEXT NOT NULL) STRICT, WITHOUT ROWID;
            CREATE INDEX pending_audit_order ON pending_audits(ordering DESC,id DESC,seal);
            PRAGMA application_id=${journalFormat}; PRAGMA user_version=1`);
          db.prepare("INSERT INTO pending_meta VALUES(1,?)").run(this.storeId);
        }
        db.exec("CREATE TABLE IF NOT EXISTS pending_headers(id TEXT PRIMARY KEY REFERENCES pending_audits(id) ON DELETE CASCADE,seal TEXT NOT NULL) STRICT, WITHOUT ROWID");
        db.exec("CREATE TABLE IF NOT EXISTS pending_summaries(id TEXT PRIMARY KEY REFERENCES pending_audits(id) ON DELETE CASCADE," +
          "summary TEXT NOT NULL,seal TEXT NOT NULL,version INTEGER NOT NULL) STRICT, WITHOUT ROWID");
        for (const trigger of [invalidate, invalidateRemoval]) db.exec(trigger.replace("CREATE TRIGGER", "CREATE TRIGGER IF NOT EXISTS"));
        if (orderNewEntry) orderNewEntry(this.view(db).heads(1)[0]?.order ?? 0n);
        const version = checkpointSummaryVersion(db) ?? -1;
        const add = db.prepare("INSERT INTO pending_audits VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING");
        const confirm = db.prepare("SELECT 1 FROM pending_audits WHERE id=? AND ordering=? AND seal=? AND entry=?");
        const addHeader = db.prepare("INSERT INTO pending_headers VALUES (?,?) ON CONFLICT(id) DO NOTHING");
        const confirmHeader = db.prepare("SELECT 1 FROM pending_headers WHERE id=? AND seal=?");
        const projection = db.prepare("INSERT INTO pending_summaries VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version " +
          "WHERE pending_summaries.seal=excluded.seal AND pending_summaries.summary=excluded.summary");
        for (const record of records) {
          const seal = signature(record);
          add.run(record.id, record.order, record.encoded, seal);
          if (!confirm.get(record.id, record.order, seal, record.encoded)) throw new Error("Could not confirm the original audit checkpoint " + record.id);
          const header = headerSignature(this.storeId, record.id, record.order, seal);
          addHeader.run(record.id, header);
          if (!confirmHeader.get(record.id, header)) throw new Error("Audit checkpoint header conflicts with the original");
          const summary = JSON.stringify(auditListItem(JSON.parse(record.encoded) as AuditEntry));
          if (projection.run(record.id, summary, summarySignature(this.storeId, record.id, record.order, seal, summary), version).changes !== 1) {
            throw new Error("Audit checkpoint summary conflicts with the original");
          }
          if (!confirm.get(record.id, record.order, seal, record.encoded)) throw new Error("Audit checkpoint changed while recording its summary");
        }
        const older = db.prepare("SELECT ordering,id FROM pending_audits ORDER BY ordering DESC,id DESC LIMIT 1 OFFSET ?");
        older.setReadBigInts(true);
        const { limit, confirmed } = retention();
        const cutoff = older.get(limit);
        if (cutoff) {
          if (!confirmed) throw new Error("Cannot verify retention before pruning audit checkpoints");
          db.prepare("DELETE FROM pending_audits WHERE (ordering,id)<=(?,?)").run(cutoff.ordering, cutoff.id);
          if (older.get(limit)) throw new Error("Pending audit retention was not confirmed");
          pruned = true;
        }
        verifyAuditFile(this.path, info);
        return retainedId === undefined || !!db.prepare("SELECT 1 FROM pending_audits WHERE id=?").get(retainedId);
      });
      verifyAuditFile(this.path, info);
      if (pruned) this.onPrune?.();
      return retained;
    } finally { db.close(); }
  }

  private read<T>(read: (db?: DatabaseSync, info?: BigIntStats) => T): T {
    if (!this.available()) return read();
    const opened = openAuditFile(this.path, "read");
    if (!opened) return read();
    const { db, info } = opened;
    try {
      db.exec("BEGIN");
      if (!this.inspect(db)) return read();
      const value = read(db, info);
      verifyAuditFile(this.path, info); return value;
    } finally { db.close(); }
  }

  ids(after: string, limit: number): string[] {
    return this.read(db => db ? db.prepare("SELECT id FROM pending_audits WHERE id>? ORDER BY id LIMIT ?").all(after, limit).map(row => String(row.id)) : []);
  }

  storageFile() {
    return this.read((db, info) => db && info ? { id: auditFileId(info), space: auditFileSpace(db, this.path) } : undefined);
  }

  storage() { return this.storageFile()?.space ?? null; }

  walTarget() {
    const file = this.storageFile();
    return file && needsAuditCheckpoint(file.space) ? file.id : undefined;
  }

  reclaimPages(verifyPrimary: () => void): boolean {
    if (!this.available()) return false;
    const candidate = openAuditFile(this.path, "read");
    if (!candidate) return false;
    try { if (!this.inspect(candidate.db) || !auditReclaimBatch(candidate.db)) return false; }
    finally { candidate.db.close(); }
    verifyPrimary();
    const file = openAuditFile(this.path, "write", 0, candidate.info);
    if (!file) return false;
    try {
      return reclaimAuditPages(file.db, () => {
        verifyPrimary();
        verifyAuditFile(this.path, file.info);
        if (!this.inspect(file.db)) throw new Error("Missing audit checkpoint store");
      });
    } finally { file.db.close(); }
  }

  snapshot<T>(read: (view?: AuditCheckpointView) => T): T {
    return this.read(db => read(db && this.view(db)));
  }

  private view(db: DatabaseSync): AuditCheckpointView {
    const hasHeaders = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pending_headers'").get();
    const heads = db.prepare("SELECT p.id,p.ordering AS 'order',p.seal," + (hasHeaders ? "h.seal" : "NULL") + " AS header FROM pending_audits p " +
      (hasHeaders ? "LEFT JOIN pending_headers h ON h.id=p.id " : "") + "ORDER BY p.ordering DESC,p.id DESC LIMIT ?");
    const one = db.prepare("SELECT id,ordering AS 'order',entry AS encoded,seal FROM pending_audits WHERE id=?");
    const projection = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pending_summaries'").get()
      ? db.prepare("SELECT summary,seal,version FROM pending_summaries WHERE id=?") : undefined;
    const verifiedHeads = new Map<string, { order: bigint; seal: string }>();
    projection?.setReadBigInts(true);
    const version = projection && checkpointSummaryVersion(db);
    heads.setReadBigInts(true); one.setReadBigInts(true);
    const get = (id: string) => {
      const row = one.get(id);
      return row && { ...row, storeId: this.storeId } as unknown as AuditCheckpoint;
    };
    return { get, summary: id => {
      const row = projection?.get(id), head = verifiedHeads.get(id);
      if (!row || !head) return;
      if (row.seal !== summarySignature(this.storeId, id, head.order, head.seal, String(row.summary))) {
        return { item: auditListItem(verifyAuditCheckpoint(get(id)!)), clean: true };
      }
      return { item: JSON.parse(String(row.summary)) as AuditListItem, clean: version !== undefined && row.version === BigInt(version) };
    }, heads: limit => heads.all(limit).map(row => {
      const id = String(row.id), order = row.order as bigint;
      if (row.header === null) verifyAuditCheckpoint(get(id)!); // Older checkpoint records have only a full-payload seal.
      else if (row.header !== headerSignature(this.storeId, id, order, String(row.seal))) throw new Error("Audit checkpoint header mismatch for " + id);
      verifiedHeads.set(id, { order, seal: String(row.seal) }); return { id, order };
    }) };
  }

  release(tokens: Pick<AuditCheckpoint, "id" | "seal">[], confirmed: (record: PreparedAudit) => boolean, verifyPrimary: () => void): number {
    if (!tokens.length || !this.available()) return 0;
    const opened = openAuditFile(this.path, "write");
    if (!opened) return 0;
    const { db, info } = opened;
    try {
      const count = auditTransaction(db, () => {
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
      if (count) this.onPrune?.();
      return count;
    } finally { db.close(); }
  }
}
