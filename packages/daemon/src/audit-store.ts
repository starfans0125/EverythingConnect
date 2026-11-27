import { randomUUID } from "node:crypto";
import { lstatSync, type BigIntStats } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { AuditEntry, AuditFilter } from "./safety-guard.js";
import { auditFileId, auditTransaction, openAuditFile, prepareAuditFile, verifyAuditFile, type AuditFileId } from "./audit-database.js";
import { auditFileSpace, configureNewAuditFile, needsAuditCheckpoint, reclaimAuditPages, type AuditCompaction, type AuditDatabase, type AuditStorage } from "./audit-space.js";
import { compactInWorker, startAuditWalWorker, type AuditCompactRequest } from "./audit-maintenance.js";
import { sqliteBusy } from "./receipt-files.js";
import { DaemonRequestError } from "./request-error.js";
import { retrySqliteBusy } from "./sqlite-retry.js";
import { AuditCheckpoints, verifyAuditCheckpoint, type AuditCheckpoint, type AuditCheckpointView } from "./audit-checkpoint.js";
import { auditHistoryView, compactAudit, fullAudit, primaryEntries, type AuditProjection } from "./audit-history.js";
import { auditProofLayout, ensureAuditProofs, writeAuditProof } from "./audit-primary-proof.js";

const auditFormat = 0x45434131; // ECA1
const keyMatch = "json_valid(entry) AND json_extract(entry,'$.id')=?";
const maxSequence = (1n << 63n) - 1n;
const memoryBudget = 16 * 1024 * 1024;
class AuditConflict extends Error {}
const detail = (error: unknown) => error instanceof Error ? error.message : String(error);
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

function configuredCapacity(db: DatabaseSync): number {
  const n = db.prepare("SELECT capacity FROM audit_config WHERE singleton=1").get()?.capacity;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > 10_000) throw new Error("Invalid audit retention setting");
  return n;
}

function retention(db: DatabaseSync): number | undefined {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='audit_config'").get()) return configuredCapacity(db);
}

function snapshot<T>(db: DatabaseSync, path: string, info: BigIntStats, storeId: string | undefined,
  checkpoints: AuditCheckpoints | undefined, memory: ReadonlyMap<string, PreparedAudit>, filter: AuditFilter, projection: AuditProjection<T>): T[] {
  const read = (view?: AuditCheckpointView) => {
    db.exec("BEGIN");
    try {
      const meta = storeId ? metadata(db) : undefined;
      if (meta?.storeId !== storeId) throw new AuditConflict("Audit store identity has changed");
      const result = auditHistoryView(db, retention(db) ?? 10_000, meta?.floor ?? 0n, view, memory, filter, storeId, projection);
      verifyAuditFile(path, info); return result;
    } finally { db.exec("END"); }
  };
  // Pin the journal first: cleanup follows a confirmed primary commit.
  return checkpoints ? checkpoints.snapshot(read) : read();
}

function openSavedAudit(path: string) {
  const primary = openAuditFile(path, "read");
  if (!primary && lstatSync(path + ".pending", { throwIfNoEntry: false })) throw new Error("Audit checkpoint directory exists without its primary history");
  return primary;
}

function readSavedAudit<T>(path: string, filter: AuditFilter, projection: AuditProjection<T>): T[] {
  const primary = openSavedAudit(path);
  if (!primary) return [];
  try {
    const meta = inspectAuditStore(primary.db);
    const checkpoints = meta ? new AuditCheckpoints(path + ".pending", meta.storeId) : undefined;
    return snapshot(primary.db, path, primary.info, meta?.storeId, checkpoints, new Map(), filter, projection);
  } finally { primary.db.close(); }
}

export function readAuditHistory(path: string, filter: AuditFilter = {}) { return readSavedAudit(path, filter, fullAudit); }
export function readAuditSummaries(path: string, filter: AuditFilter = {}) { return readSavedAudit(path, filter, compactAudit); }

function storageSnapshot(db: DatabaseSync, path: string, info: BigIntStats, expectedStoreId?: string): AuditStorage {
  db.exec("BEGIN");
  try {
    const storeId = inspectAuditStore(db)?.storeId ?? null;
    if (expectedStoreId && storeId !== expectedStoreId) throw new AuditConflict("Audit store identity has changed");
    const checkpoint = storeId ? new AuditCheckpoints(path + ".pending", storeId).storage() : null;
    const primary = auditFileSpace(db, path);
    verifyAuditFile(path, info);
    return { format: "ec-audit-storage/1", storeId, primary, checkpoint };
  } finally { db.exec("END"); }
}

export function readAuditStorage(path: string): AuditStorage {
  const primary = openSavedAudit(path);
  if (!primary) return { format: "ec-audit-storage/1", storeId: null, primary: null, checkpoint: null };
  try { return storageSnapshot(primary.db, path, primary.info); }
  finally { primary.db.close(); }
}

export async function compactAuditStorage(path: string, database: AuditDatabase, signal?: AbortSignal,
  expected?: { id: AuditFileId; storeId: string }, ifStoreId?: string): Promise<AuditCompaction> {
  signal?.throwIfAborted();
  if (expected) verifyAuditFile(path, expected.id);
  const original = openSavedAudit(path);
  const absent = (storeId: string | null): AuditCompaction =>
    ({ format: "ec-audit-compaction/1", storeId, database, status: "absent", operation: "none", before: null, after: null,
      summaries: { refreshed: 0, unverified: 0 } });
  if (!original) {
    if (ifStoreId !== undefined) throw new DaemonRequestError(412, "The selected audit store has changed");
    if (expected) throw new Error("The selected primary audit database disappeared");
    return absent(null);
  }
  let request: AuditCompactRequest;
  try {
    const storeId = inspectAuditStore(original.db)?.storeId ?? null;
    if (ifStoreId !== undefined && ifStoreId !== storeId) throw new DaemonRequestError(412, "The selected audit store has changed");
    if (expected && expected.storeId !== storeId) throw new Error("Audit store identity has changed");
    const checkpoint = database === "checkpoint" && storeId ? new AuditCheckpoints(path + ".pending", storeId).storageFile()?.id : undefined;
    verifyAuditFile(path, expected?.id ?? original.info);
    if (database === "checkpoint" && !checkpoint) return absent(storeId);
    request = { path, primary: auditFileId(original.info), storeId, database, checkpoint };
  } finally { original.db.close(); }
  return compactInWorker(request, signal);
}

export class AuditStore {
  private readonly db: DatabaseSync;
  private readonly info: BigIntStats;
  readonly storeId: string;
  private order: bigint;
  private readonly primaryTip: StatementSync;
  private readonly cutoff: StatementSync;
  private readonly existing: StatementSync;
  private readonly insert: StatementSync;
  private readonly checkpoints: AuditCheckpoints;
  private readonly volatile = new Map<string, PreparedAudit>();
  private volatileBytes = 0;
  private lastCapacity: number;
  private timer?: NodeJS.Timeout;
  private spaceTimer?: NodeJS.Timeout;
  private readonly walWorkers = new Map<"primary" | "checkpoint", ReturnType<typeof startAuditWalWorker>>();
  private closing = false;
  private after = "";

  static async openWhenAvailable(path: string, capacity: number | undefined, updated?: () => void, signal?: AbortSignal): Promise<AuditStore> {
    signal?.throwIfAborted();
    const expected = prepareAuditFile(path, "create")!;
    return retrySqliteBusy(() => new AuditStore(path, capacity, updated, { timeout: 0, expected }), signal, 3000);
  }

  constructor(readonly path: string, capacity?: number, private readonly updated?: () => void,
    options: { timeout?: number; expected?: BigIntStats } = {}) {
    const { db, info } = openAuditFile(path, "create", options.timeout ?? 3000, options.expected)!;
    try {
      let meta = inspectAuditStore(db);
      if (!meta) configureNewAuditFile(db);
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
      this.primaryTip = db.prepare("SELECT max(pruned_through, coalesce((SELECT max(sequence) FROM audit_entries),0)) AS n " +
        "FROM audit_meta WHERE singleton=1 AND store_id=?");
      this.primaryTip.setReadBigInts(true);
      this.order = this.latestPrimaryOrder();
      this.cutoff = db.prepare("SELECT sequence FROM audit_entries ORDER BY sequence DESC LIMIT 1 OFFSET ?");
      this.cutoff.setReadBigInts(true);
      this.existing = db.prepare("SELECT min(entry=?) AS identical FROM audit_entries WHERE " + keyMatch);
      this.insert = db.prepare("INSERT INTO audit_entries(sequence,entry) VALUES (?,?)");
      const saved = retention(db);
      if (saved === undefined || (capacity !== undefined && saved !== capacity)) {
        auditTransaction(db, () => {
          db.exec(`CREATE TABLE IF NOT EXISTS audit_config(singleton INTEGER PRIMARY KEY CHECK(singleton=1),capacity INTEGER NOT NULL) STRICT;
            CREATE INDEX IF NOT EXISTS audit_by_receipt ON audit_entries(json_extract(entry,'$.receiptId'),sequence DESC) WHERE json_valid(entry);
            CREATE INDEX IF NOT EXISTS audit_by_package ON audit_entries(json_extract(entry,'$.packageId'),sequence DESC) WHERE json_valid(entry)`);
          // A caller without an explicit policy inherits even if another writer initializes first.
          const conflict = capacity === undefined ? "DO NOTHING" : "DO UPDATE SET capacity=excluded.capacity";
          db.prepare("INSERT INTO audit_config VALUES(1,?) ON CONFLICT(singleton) " + conflict).run(capacity ?? 1000);
          this.prune();
        });
      } else if (this.cutoff.get(saved)) auditTransaction(db, () => this.prune());
      this.lastCapacity = configuredCapacity(db);
      verifyAuditFile(path, info);
      db.exec("PRAGMA busy_timeout=0");
      this.checkpoints = new AuditCheckpoints(path + ".pending", this.storeId, () => {
        try { this.lastCapacity = configuredCapacity(db); return { limit: this.lastCapacity, confirmed: true }; }
        catch { return { limit: this.lastCapacity, confirmed: false }; }
      }, () => this.scheduleSpaceCheck());
      try {
        const newest = this.checkpoints.snapshot(view => view?.heads(1)[0]);
        if (newest) { if (newest.order > this.order) this.order = newest.order; this.schedule(25); }
      }
      catch { this.schedule(1000); }
      this.scheduleSpaceCheck();
    } catch (error) {
      clearTimeout(this.spaceTimer);
      db.close();
      throw error;
    }
  }

  private prune(): void {
    this.lastCapacity = configuredCapacity(this.db);
    const cutoff = this.cutoff.get(this.lastCapacity)?.sequence;
    if (typeof cutoff !== "bigint") return;
    this.db.prepare("DELETE FROM audit_entries WHERE sequence<=?").run(cutoff);
    if (this.db.prepare("SELECT 1 FROM audit_entries WHERE sequence<=? LIMIT 1").get(cutoff)) throw new Error("Audit retention was not confirmed");
    if (auditProofLayout(this.db).proofs) {
      this.db.prepare("DELETE FROM audit_primary_proofs WHERE sequence<=?").run(cutoff);
      if (this.db.prepare("SELECT 1 FROM audit_primary_proofs WHERE sequence<=? LIMIT 1").get(cutoff)) throw new Error("Audit proof retention was not confirmed");
    }
    if (this.db.prepare("UPDATE audit_meta SET pruned_through=max(pruned_through,?) WHERE singleton=1").run(cutoff).changes !== 1) {
      throw new Error("Audit retention boundary is unavailable");
    }
    this.scheduleSpaceCheck();
  }

  private reclaimSpace() {
    let more = false, busy = false;
    const verifyPrimary = () => {
      verifyAuditFile(this.path, this.info);
      if (metadata(this.db).storeId !== this.storeId) throw new AuditConflict("Audit store identity has changed");
    };
    for (const reclaim of [() => reclaimAuditPages(this.db, verifyPrimary), () => this.checkpoints.reclaimPages(verifyPrimary)]) {
      try { if (reclaim()) more = true; }
      catch (error) { if (sqliteBusy(error)) busy = true; }
    }
    return { more, busy };
  }

  private scheduleSpaceCheck(delay = 250): void {
    if (this.spaceTimer || this.closing) return;
    this.spaceTimer = setTimeout(() => {
      this.spaceTimer = undefined;
      const { more, busy } = this.reclaimSpace();
      if (more || busy) this.scheduleSpaceCheck(more ? 25 : Math.min(5000, delay * 2));
      else this.checkWalFiles();
    }, delay).unref();
  }

  private checkWalFiles(): void {
    for (const kind of ["primary", "checkpoint"] as const) {
      if (this.walWorkers.has(kind)) continue;
      try {
        verifyAuditFile(this.path, this.info);
        if (metadata(this.db).storeId !== this.storeId) return;
        const checkpoint = kind === "checkpoint" ? this.checkpoints.walTarget() : undefined;
        if (kind === "checkpoint" ? !checkpoint : !needsAuditCheckpoint(auditFileSpace(this.db, this.path))) continue;
        const worker = startAuditWalWorker({ path: this.path, primary: auditFileId(this.info), storeId: this.storeId, checkpoint });
        this.walWorkers.set(kind, worker);
        void worker.done.then(() => { this.walWorkers.delete(kind); this.scheduleSpaceCheck(); }, () => this.walWorkers.delete(kind));
      } catch { /* Future pruning rechecks optional maintenance separately for each database. */ }
    }
  }

  history(filter: AuditFilter = {}): AuditEntry[] {
    return snapshot(this.db, this.path, this.info, this.storeId, this.checkpoints, this.volatile, filter, fullAudit);
  }

  summaries(filter: AuditFilter = {}) {
    return snapshot(this.db, this.path, this.info, this.storeId, this.checkpoints, this.volatile, filter, compactAudit);
  }

  storage(): AuditStorage { return storageSnapshot(this.db, this.path, this.info, this.storeId); }

  compact(database: AuditDatabase, signal?: AbortSignal, ifStoreId?: string) {
    return compactAuditStorage(this.path, database, signal, { id: this.info, storeId: this.storeId }, ifStoreId);
  }

  load(): AuditEntry[] { return this.history().reverse(); }

  prepare(entry: AuditEntry): PreparedAudit {
    const clock = BigInt(Math.floor((performance.timeOrigin + performance.now()) * 1000));
    this.order = this.nextOrder(clock, this.order);
    const { auditSource: _location, ...observed } = entry;
    return { storeId: this.storeId, id: entry.id, order: this.order, encoded: JSON.stringify(observed) };
  }

  commit(record: PreparedAudit): void { this.commitAll([record]); }

  private latestPrimaryOrder(): bigint {
    const latest = this.primaryTip.get(this.storeId)?.n;
    if (typeof latest !== "bigint") throw new AuditConflict("Cannot verify the audit store identity");
    return latest;
  }

  private nextOrder(proposed: bigint, latest: bigint): bigint {
    const order = proposed > latest ? proposed : latest + 1n;
    if (order > maxSequence) throw new AuditConflict("Audit sequence range exhausted");
    return order;
  }

  // A new completion follows observations already committed by every writer. Replays keep their original rank.
  private orderNewEntry(record: PreparedAudit, primary: bigint, pending: bigint): void {
    this.order = record.order = this.nextOrder(record.order, primary > pending ? primary : pending);
  }

  private commitAll(records: readonly PreparedAudit[], newEntry?: PreparedAudit): void {
    verifyAuditFile(this.path, this.info);
    auditTransaction(this.db, () => {
      const meta = metadata(this.db);
      if (meta.storeId !== this.storeId) throw new AuditConflict("Audit store identity has changed");
      const layout = ensureAuditProofs(this.db);
      const owner = this.db.prepare("SELECT 1 FROM audit_primary_proofs WHERE json_valid(summary) AND json_extract(summary,'$.id')=? AND sequence>?");
      const occupied = this.db.prepare("SELECT 1 FROM audit_entries WHERE sequence=?");
      const confirm = this.db.prepare("SELECT 1 FROM audit_entries WHERE sequence=? AND entry=? AND " + keyMatch);
      for (const record of records) {
        if (record.storeId !== this.storeId) throw new AuditConflict("Audit record belongs to another store");
        const existing = this.existing.get(record.encoded, record.id)?.identical;
        if (existing !== null && existing !== undefined) {
          if (existing !== 1) throw new AuditConflict("A different audit entry already owns ID " + record.id);
          if (!primaryEntries(this.db, { auditId: record.id }, 1, undefined, this.storeId, layout, meta.floor, fullAudit).length) throw new AuditConflict("Missing primary audit " + record.id);
          continue;
        }
        if (owner.get(record.id, meta.floor)) throw new AuditConflict("Cannot verify the primary row for audit " + record.id);
        if (record === newEntry) {
          let pending = 0n;
          try { pending = this.checkpoints.snapshot(view => view?.heads(1)[0]?.order ?? 0n); }
          catch { /* An unavailable journal does not prevent committing to the original primary. */ }
          this.orderNewEntry(record, this.latestPrimaryOrder(), pending);
        }
        if (record.order <= meta.floor) continue;
        let slot = record.order;
        while (slot <= maxSequence && occupied.get(slot)) slot++;
        if (slot > maxSequence) throw new Error("Audit sequence range exhausted");
        if (this.insert.run(slot, record.encoded).changes !== 1) throw new Error("Audit insert was not confirmed");
        if (!confirm.get(slot, record.encoded, record.id)) throw new Error("Stored audit entry does not match the observed call");
        writeAuditProof(this.db, this.storeId, record.id, slot, record.encoded, layout);
        if (slot > this.order) this.order = slot;
      }
      this.prune();
      verifyAuditFile(this.path, this.info);
    });
    verifyAuditFile(this.path, this.info);
  }

  append(entry: AuditEntry): "writer-checkpoint" | undefined {
    const record = this.prepare(entry);
    try { this.commitAll([record], record); }
    catch (error) {
      if (error instanceof AuditConflict) throw error;
      verifyAuditFile(this.path, this.info);
      try {
        const retained = this.checkpoints.put(record, pending => {
          let primary = 0n;
          try { primary = this.latestPrimaryOrder(); }
          catch (error) { if (error instanceof AuditConflict) throw error; /* The journal can still retain the observation. */ }
          this.orderNewEntry(record, primary, pending);
        });
        if (!retained) throw new Error("New audit checkpoint was not retained");
        this.schedule(25); return "writer-checkpoint";
      } catch (checkpointError) {
        if (checkpointError instanceof AuditConflict) throw checkpointError;
        const bytes = Buffer.byteLength(record.encoded);
        if (!this.volatile.has(record.id) && this.volatile.size < this.lastCapacity && this.volatileBytes + bytes <= memoryBudget) {
          this.volatile.set(record.id, record); this.volatileBytes += bytes; this.schedule(50);
        }
        throw new Error("Primary audit write failed (" + detail(error) + "). Checkpoint write failed (" + detail(checkpointError) + ")");
      }
    }
  }

  private releaseConfirmed(tokens: Pick<AuditCheckpoint, "id" | "seal">[]): number {
    if (!tokens.length) return 0;
    const verifyPrimary = () => verifyAuditFile(this.path, this.info);
    verifyPrimary();
    // The data commit has already finished. Fence primary edits while the independent cleanup transaction commits.
    return auditTransaction(this.db, () => {
      const meta = metadata(this.db);
      if (meta.storeId !== this.storeId) throw new AuditConflict("Audit store identity has changed");
      return this.checkpoints.release(tokens, record => {
        const match = this.existing.get(record.encoded, record.id)?.identical;
        if (match === 1) return primaryEntries(this.db, { auditId: record.id }, 1, undefined, this.storeId, auditProofLayout(this.db), meta.floor, fullAudit).length === 1;
        return match === null && record.order <= meta.floor;
      }, verifyPrimary);
    });
  }

  private schedule(delay: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      let progress = 0, pending = false;
      const acknowledged: Pick<AuditCheckpoint, "id" | "seal">[] = [];
      const deadline = performance.now() + 12;
      try {
        let ids = this.checkpoints.ids(this.after, 8);
        if (!ids.length && this.after) { this.after = ""; ids = this.checkpoints.ids("", 8); }
        for (const id of ids) {
          this.after = id;
          try {
            const record = this.checkpoints.snapshot(view => view?.get(id));
            if (record) { verifyAuditCheckpoint(record); this.commit(record); acknowledged.push({ id, seal: record.seal }); }
          } catch { /* Preserve this record and give other pending IDs a turn. */ }
          if (performance.now() >= deadline) break;
        }
        progress += this.releaseConfirmed(acknowledged);
        pending = this.checkpoints.ids("", 1).length !== 0;
      } catch { pending = true; }
      const count = Math.min(8, this.volatile.size);
      for (let i = 0; i < count; i++) {
        const [id, record] = this.volatile.entries().next().value!;
        this.volatile.delete(id);
        try {
          try { this.commit(record); } catch (error) {
            if (error instanceof AuditConflict) throw error;
            verifyAuditFile(this.path, this.info); this.checkpoints.put(record); pending = true;
          }
          this.volatileBytes -= Buffer.byteLength(record.encoded); progress++;
        } catch { this.volatile.set(id, record); }
        if (performance.now() >= deadline) break;
      }
      if (pending || this.volatile.size) this.schedule(progress ? 10 : Math.min(5000, Math.max(50, delay * 2)));
      if (progress) this.updated?.();
    }, delay).unref();
  }

  async closeWhenIdle(): Promise<void> {
    const finished = Promise.allSettled([...this.walWorkers.values()].map(worker => worker.done));
    try { this.close(); } finally { await finished; }
  }

  close(): void {
    this.closing = true;
    for (const worker of this.walWorkers.values()) worker.stop();
    clearTimeout(this.timer); this.timer = undefined;
    try {
      if (!this.volatile.size) return;
      const outstanding = [...this.volatile.values()];
      try { this.commitAll(outstanding); }
      catch (primaryError) {
        verifyAuditFile(this.path, this.info);
        // A conflicting primary ID cannot be acknowledged through the checkpoint store.
        if (!(primaryError instanceof AuditConflict)) {
          try { this.checkpoints.putAll(outstanding); this.volatile.clear(); }
          catch { /* Isolate independent records below. */ }
        }
        let failure: unknown;
        for (const [id, item] of this.volatile) {
          try {
            try { this.commit(item); } catch (error) {
              if (error instanceof AuditConflict) throw error;
              verifyAuditFile(this.path, this.info); this.checkpoints.put(item);
            }
            this.volatile.delete(id);
          } catch (error) { failure ??= error; }
        }
        if (this.volatile.size) throw new Error(this.volatile.size + (this.volatile.size === 1 ? " audit entry" : " audit entries") +
          " could not be persisted at shutdown: " + detail(failure), { cause: failure });
      }
      this.volatile.clear(); this.volatileBytes = 0;
    } finally {
      if (this.spaceTimer) { clearTimeout(this.spaceTimer); this.spaceTimer = undefined; this.reclaimSpace(); }
      this.db.close();
    }
  }
}
