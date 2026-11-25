import { chmodSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);

export type TaskReceiptState =
  | "accepted"
  | "dispatched"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";

export interface TaskReceipt {
  id: string;
  packageId: string;
  capabilityId: string;
  protocol: string;
  dryRun: boolean;
  state: TaskReceiptState;
  idempotencyKey?: string;
  requestFingerprint?: string;
  cachedResult?: unknown;
  errorKind?: string;
  error?: string;
  durationMs?: number;
  createdAt: string;
  updatedAt: string;
}

interface ReceiptRow {
  id: string;
  package_id: string;
  capability_id: string;
  protocol: string;
  dry_run: number;
  state: TaskReceiptState;
  idempotency_key: string | null;
  request_fingerprint: string | null;
  result_json: string | null;
  error_kind: string | null;
  error: string | null;
  duration_ms: number | null;
  created_at: string;
  updated_at: string;
}

const MAX_RESULT_JSON_BYTES = 512 * 1024;

function parseCachedResult(raw: string | null): unknown {
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
}

function rowToReceipt(row: ReceiptRow, includeResult = false): TaskReceipt {
  const cachedResult = includeResult ? parseCachedResult(row.result_json) : undefined;
  return {
    id: row.id,
    packageId: row.package_id,
    capabilityId: row.capability_id,
    protocol: row.protocol,
    dryRun: row.dry_run === 1,
    state: row.state,
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
    ...(row.request_fingerprint ? { requestFingerprint: row.request_fingerprint } : {}),
    ...(cachedResult !== undefined ? { cachedResult } : {}),
    ...(row.error_kind ? { errorKind: row.error_kind } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(typeof row.duration_ms === "number" ? { durationMs: row.duration_ms } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Durable SQLite WAL Task Receipt store with Replay-Safe Idempotency Keys.
 * Never automatically replays interrupted calls: any in-flight `accepted` or `dispatched`
 * receipt found on startup is transitioned to `unknown` so Agents can inspect before retrying.
 */
export class ReceiptStore {
  private db?: DatabaseSync;
  private memory = new Map<string, TaskReceipt>();
  private readonly maxMemoryEntries = 2048;

  open(dbPath: string): void {
    if (this.db) return;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    const { DatabaseSync: SqliteDatabase } = require("node:sqlite") as typeof import("node:sqlite");
    const db = new SqliteDatabase(dbPath);
    if (dbPath !== ":memory:") {
      try { chmodSync(dbPath, 0o600); } catch { /* Best-effort POSIX permission tightening. */ }
    }
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_receipts (
        id TEXT PRIMARY KEY,
        package_id TEXT NOT NULL,
        capability_id TEXT NOT NULL,
        protocol TEXT NOT NULL,
        dry_run INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        idempotency_key TEXT,
        request_fingerprint TEXT,
        result_json TEXT,
        error_kind TEXT,
        error TEXT,
        duration_ms INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_receipts_updated ON task_receipts(updated_at DESC);
    `);
    const existingColumns = new Set(
      (db.prepare("PRAGMA table_info(task_receipts)").all() as Array<{ name: string }>).map(col => col.name),
    );
    for (const [colName, colType] of [
      ["idempotency_key", "TEXT"],
      ["request_fingerprint", "TEXT"],
      ["result_json", "TEXT"],
    ] as const) {
      if (!existingColumns.has(colName)) {
        db.exec(`ALTER TABLE task_receipts ADD COLUMN ${colName} ${colType};`);
      }
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_receipts_idempotency
      ON task_receipts(package_id, capability_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    `);
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE task_receipts
      SET state = 'unknown',
          error_kind = 'daemon_restarted',
          error = 'Daemon restarted while call was in flight; state is unknown and was NOT replayed automatically.',
          updated_at = ?
      WHERE state IN ('accepted', 'dispatched')
    `).run(now);
    this.db = db;
  }

  findByIdempotencyKey(packageId: string, capabilityId: string, idempotencyKey: string): TaskReceipt | undefined {
    if (this.db) {
      const row = this.db.prepare(`
        SELECT * FROM task_receipts
        WHERE package_id = ? AND capability_id = ? AND idempotency_key = ?
      `).get(packageId, capabilityId, idempotencyKey) as ReceiptRow | undefined;
      return row ? rowToReceipt(row, true) : undefined;
    }
    for (const entry of this.memory.values()) {
      if (entry.packageId === packageId && entry.capabilityId === capabilityId && entry.idempotencyKey === idempotencyKey) {
        return structuredClone(entry);
      }
    }
    return undefined;
  }

  releaseIdempotencyKey(id: string): void {
    const now = new Date().toISOString();
    if (this.db) {
      this.db.prepare(`
        UPDATE task_receipts SET idempotency_key = NULL, updated_at = ?
        WHERE id = ?
      `).run(now, id);
      return;
    }
    const existing = this.memory.get(id);
    if (existing) {
      delete existing.idempotencyKey;
      existing.updatedAt = now;
    }
  }

  create(input: {
    id?: string;
    packageId: string;
    capabilityId: string;
    protocol: string;
    dryRun?: boolean;
    idempotencyKey?: string;
    requestFingerprint?: string;
  }): TaskReceipt {
    const now = new Date().toISOString();
    const receipt: TaskReceipt = {
      id: input.id ?? randomUUID(),
      packageId: input.packageId,
      capabilityId: input.capabilityId,
      protocol: input.protocol,
      dryRun: input.dryRun === true,
      state: "accepted",
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.requestFingerprint ? { requestFingerprint: input.requestFingerprint } : {}),
      createdAt: now,
      updatedAt: now,
    };
    if (this.db) {
      this.db.prepare(`
        INSERT INTO task_receipts (
          id, package_id, capability_id, protocol, dry_run, state,
          idempotency_key, request_fingerprint, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        receipt.id,
        receipt.packageId,
        receipt.capabilityId,
        receipt.protocol,
        receipt.dryRun ? 1 : 0,
        receipt.state,
        receipt.idempotencyKey ?? null,
        receipt.requestFingerprint ?? null,
        receipt.createdAt,
        receipt.updatedAt,
      );
    } else {
      if (this.memory.size >= this.maxMemoryEntries) {
        const oldest = this.memory.keys().next().value;
        if (oldest) this.memory.delete(oldest);
      }
      this.memory.set(receipt.id, structuredClone(receipt));
    }
    return receipt;
  }

  markDispatched(id: string): void {
    const now = new Date().toISOString();
    if (this.db) {
      this.db.prepare(`
        UPDATE task_receipts SET state = 'dispatched', updated_at = ?
        WHERE id = ? AND state = 'accepted'
      `).run(now, id);
      return;
    }
    const existing = this.memory.get(id);
    if (existing && existing.state === "accepted") {
      existing.state = "dispatched";
      existing.updatedAt = now;
    }
  }

  finish(
    id: string,
    outcome: {
      state: "completed" | "failed" | "cancelled" | "unknown";
      errorKind?: string;
      error?: string;
      durationMs?: number;
      cachedResult?: unknown;
    },
  ): TaskReceipt | undefined {
    const now = new Date().toISOString();
    let resultJson: string | null = null;
    if (outcome.cachedResult !== undefined) {
      try {
        const serialized = JSON.stringify(outcome.cachedResult);
        if (Buffer.byteLength(serialized, "utf8") <= MAX_RESULT_JSON_BYTES) {
          resultJson = serialized;
        }
      } catch { /* Omit non-serializable payloads safely. */ }
    }
    if (this.db) {
      this.db.prepare(`
        UPDATE task_receipts
        SET state = ?, result_json = COALESCE(?, result_json), error_kind = ?, error = ?, duration_ms = ?, updated_at = ?
        WHERE id = ?
      `).run(
        outcome.state,
        resultJson,
        outcome.errorKind ?? null,
        outcome.error ? outcome.error.slice(0, 4096) : null,
        typeof outcome.durationMs === "number" ? Math.round(outcome.durationMs) : null,
        now,
        id,
      );
      return this.get(id);
    }
    const existing = this.memory.get(id);
    if (!existing) return undefined;
    existing.state = outcome.state;
    existing.errorKind = outcome.errorKind;
    existing.error = outcome.error ? outcome.error.slice(0, 4096) : undefined;
    existing.durationMs = outcome.durationMs;
    if (resultJson !== null) {
      existing.cachedResult = JSON.parse(resultJson);
    }
    existing.updatedAt = now;
    const copy = structuredClone(existing);
    delete copy.cachedResult;
    return copy;
  }

  get(id: string): TaskReceipt | undefined {
    if (this.db) {
      const row = this.db.prepare("SELECT * FROM task_receipts WHERE id = ?").get(id) as ReceiptRow | undefined;
      return row ? rowToReceipt(row, false) : undefined;
    }
    const mem = this.memory.get(id);
    if (!mem) return undefined;
    const copy = structuredClone(mem);
    delete copy.cachedResult;
    return copy;
  }

  list(limit = 50): TaskReceipt[] {
    const bounded = Math.max(1, Math.min(500, Math.trunc(limit)));
    if (this.db) {
      const rows = this.db.prepare("SELECT * FROM task_receipts ORDER BY updated_at DESC LIMIT ?").all(bounded) as unknown as ReceiptRow[];
      return rows.map(r => rowToReceipt(r, false));
    }
    return [...this.memory.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, bounded)
      .map(r => {
        const copy = structuredClone(r);
        delete copy.cachedResult;
        return copy;
      });
  }

  close(): void {
    if (this.db) {
      try { this.db.close(); } catch { /* Ignore close errors. */ }
      this.db = undefined;
    }
  }
}
