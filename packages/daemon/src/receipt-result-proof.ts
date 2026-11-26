import type { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "@everything-connect/ir";
import { TaskReceiptError } from "./request-error.js";
import type { ReceiptKey, TaskReceipt } from "./receipt-store.js";

export const receiptKeyScope = (pkg: string, cap: string, key: string) => sha256Hex(JSON.stringify([pkg, cap, key]));
const hasProofs = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='receipt_result_proofs'").get();
const hasMarker = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM pragma_table_info('task_receipts') WHERE name='result_seal'").get();
const digest = (json: string | null) => json === null ? null : sha256Hex(json);
const sealOf = (r: TaskReceipt, body: string | null) => sha256Hex(JSON.stringify(["receipt-result/1", r.id, r.packageId, r.capabilityId, r.protocol,
  r.dryRun, r.idempotencyKey, r.requestFingerprint ?? null, r.createdAt, r.updatedAt, r.state, r.durationMs ?? null, r.errorKind ?? null, r.error ?? null, body]));
const invalid = (id: string) => new TaskReceiptError(503, "Cannot verify the recorded completion for task receipt " + id, id);

/** Called within the transaction that commits the original outcome or adopts an in-memory receipt. */
export function recordResultProof(db: DatabaseSync, receipt: TaskReceipt, json: string | null): void {
  if (receipt.state !== "completed" || !receipt.idempotencyKey) return;
  if (!hasMarker(db)) db.exec("ALTER TABLE task_receipts ADD COLUMN result_seal TEXT");
  db.exec(`CREATE TABLE IF NOT EXISTS receipt_result_proofs (
    receipt_id TEXT PRIMARY KEY REFERENCES task_receipts(id), scope TEXT NOT NULL UNIQUE, body_hash TEXT, seal TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`);
  const scope = receiptKeyScope(receipt.packageId, receipt.capabilityId, receipt.idempotencyKey), hash = digest(json), seal = sealOf(receipt, hash);
  db.prepare("INSERT INTO receipt_result_proofs(receipt_id,scope,body_hash,seal) VALUES(?,?,?,?) ON CONFLICT DO NOTHING").run(receipt.id, scope, hash, seal);
  if (!db.prepare("SELECT 1 FROM receipt_result_proofs WHERE receipt_id=? AND scope=? AND body_hash IS ? AND seal=?").get(receipt.id, scope, hash, seal)) throw invalid(receipt.id);
  const marked = db.prepare("UPDATE task_receipts SET result_seal=? WHERE id=? AND (result_seal IS NULL OR result_seal=?)").run(seal, receipt.id, seal);
  if (marked.changes !== 1 || !db.prepare("SELECT 1 FROM task_receipts WHERE id=? AND result_seal=?").get(receipt.id, seal)) throw invalid(receipt.id);
}

/** An absent body argument checks only identity and metadata. Legacy rows are never upgraded during a read. */
export function checkResultProof(db: DatabaseSync, receipt: TaskReceipt | undefined, key?: ReceiptKey, json?: string | null): "verified" | "legacy" | undefined {
  const table = hasProofs(db);
  if (key && table) {
    const original = db.prepare("SELECT receipt_id FROM receipt_result_proofs WHERE scope=?").get(receiptKeyScope(key.packageId, key.capabilityId, key.idempotencyKey));
    if (original && original.receipt_id !== receipt?.id) throw invalid(String(original.receipt_id));
  }
  if (!receipt) return;
  const marker = table || hasMarker(db) ? db.prepare("SELECT result_seal FROM task_receipts WHERE id=?").get(receipt.id)?.result_seal : null;
  const proof = table ? db.prepare("SELECT scope,body_hash,seal FROM receipt_result_proofs WHERE receipt_id=?").get(receipt.id) : undefined;
  if (!proof && marker == null) return receipt.state === "completed" ? "legacy" : undefined;
  if (!proof || receipt.state !== "completed" || !receipt.idempotencyKey || marker !== proof.seal ||
      proof.scope !== receiptKeyScope(receipt.packageId, receipt.capabilityId, receipt.idempotencyKey) ||
      (proof.body_hash !== null && typeof proof.body_hash !== "string") || proof.seal !== sealOf(receipt, proof.body_hash) ||
      (json !== undefined && digest(json) !== proof.body_hash)) throw invalid(receipt.id);
  return "verified";
}
