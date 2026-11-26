export interface ReceiptOutcome {
  state: "completed" | "failed" | "cancelled" | "unknown";
  errorKind?: string;
  error?: string;
  durationMs?: number;
  cachedResult?: unknown;
}

export type DispatchPhase = "accepted" | "dispatched";
export const maxResultBytes = 512 * 1024;

/** Freeze the result at the time the driver returned, including its original completion time. */
export function prepareOutcome(outcome: ReceiptOutcome) {
  let resultJson: string | null = null;
  if (outcome.cachedResult !== undefined) {
    try {
      const json = JSON.stringify(outcome.cachedResult);
      if (typeof json === "string" && Buffer.byteLength(json) <= maxResultBytes) resultJson = json;
    } catch { /* The terminal state can still be recorded without a replayable payload. */ }
  }
  return { state: outcome.state, errorKind: outcome.errorKind ?? null, error: outcome.error?.slice(0, 4096) || null,
    durationMs: typeof outcome.durationMs === "number" && Number.isFinite(outcome.durationMs) ? Math.round(outcome.durationMs) : null,
    finishedAt: new Date().toISOString(), resultJson };
}
export type PreparedOutcome = ReturnType<typeof prepareOutcome>;
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TaskReceipt } from "./receipt-store.js";
import { TaskReceiptError } from "./request-error.js";


const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const reservation = (r: TaskReceipt) => hash(JSON.stringify([r.id, r.packageId, r.capabilityId, r.protocol, r.dryRun,
  r.idempotencyKey ?? null, r.requestFingerprint ?? null, r.createdAt]));
const outcomeSeal = (owner: string, id: string, anchor: string, phase: DispatchPhase, value: Omit<PreparedOutcome, "resultJson">, resultHash: string | null) =>
  hash(JSON.stringify([owner, id, anchor, phase, value.state, value.errorKind, value.error, value.durationMs, value.finishedAt, resultHash]));

export function saveObservedOutcome(db: DatabaseSync, owner: string, receipt: TaskReceipt, phase: DispatchPhase, value: PreparedOutcome): void {
  const anchor = reservation(receipt), resultHash = value.resultJson === null ? null : hash(value.resultJson);
  const seal = outcomeSeal(owner, receipt.id, anchor, phase, value, resultHash);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS terminal_outcomes (
      id TEXT PRIMARY KEY, anchor TEXT NOT NULL, phase TEXT NOT NULL, state TEXT NOT NULL, error_kind TEXT, error TEXT,
      duration_ms INTEGER, finished_at TEXT NOT NULL, result_hash TEXT, seal TEXT NOT NULL, result_json TEXT
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS terminal_outcomes_updated ON terminal_outcomes(finished_at DESC,id);
    PRAGMA user_version=1`);
    const written = db.prepare("INSERT INTO terminal_outcomes VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
      .run(receipt.id, anchor, phase, value.state, value.errorKind, value.error, value.durationMs, value.finishedAt, resultHash, seal, value.resultJson);
    if (!written.changes && db.prepare("SELECT seal FROM terminal_outcomes WHERE id=?").get(receipt.id)?.seal !== seal) {
      throw new Error("A different terminal outcome is already recorded for this receipt");
    }
    if (!db.prepare("SELECT 1 FROM terminal_outcomes WHERE id=? AND anchor=? AND phase=? AND state=? AND error_kind IS ? AND error IS ? " +
        "AND duration_ms IS ? AND finished_at=? AND result_hash IS ? AND seal=? AND result_json IS ?")
      .get(receipt.id, anchor, phase, value.state, value.errorKind, value.error, value.durationMs, value.finishedAt, resultHash, seal, value.resultJson)) {
      throw new Error("The writer checkpoint did not retain the observed outcome");
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

type Saved = PreparedOutcome & { phase: DispatchPhase; anchor: string; resultHash: string | null; seal: string };
export function readObservedOutcome(db: DatabaseSync, owner: string, receipt: TaskReceipt, phase: DispatchPhase, includeResult: boolean): PreparedOutcome | undefined {
  const result = includeResult ? "CASE WHEN octet_length(result_json)<=? THEN result_json END" : "NULL";
  const row = db.prepare(`SELECT anchor,phase,state,error_kind AS errorKind,error,duration_ms AS durationMs,finished_at AS finishedAt,
    result_hash AS resultHash,seal,${result} AS resultJson FROM terminal_outcomes WHERE id=?`)
    .get(...(includeResult ? [maxResultBytes, receipt.id] : [receipt.id])) as unknown as Saved | undefined;
  if (!row) return;
  if (row.phase !== phase || row.anchor !== reservation(receipt) || !["completed","failed","cancelled","unknown"].includes(row.state) ||
      row.seal !== outcomeSeal(owner, receipt.id, row.anchor, row.phase, row, row.resultHash)) {
    throw new TaskReceiptError(503, "Deferred outcome does not match the original receipt " + receipt.id, receipt.id);
  }
  if (includeResult && (row.resultJson === null ? null : hash(row.resultJson)) !== row.resultHash) {
    throw new TaskReceiptError(503, "Deferred result does not match the recorded digest for receipt " + receipt.id, receipt.id);
  }
  return { state: row.state, errorKind: row.errorKind, error: row.error, durationMs: row.durationMs, finishedAt: row.finishedAt, resultJson: row.resultJson };
}
