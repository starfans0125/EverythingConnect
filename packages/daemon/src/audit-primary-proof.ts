import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AuditEntry } from "./safety-guard.js";
import { auditContentJson, summarizeAudit, type AuditListItem } from "./audit-view.js";

export interface AuditProofLayout { marker: boolean; proofs: boolean; projectionVersion?: number }
export interface PrimaryObservation {
  sequence: bigint; entry: string | null; marker: string | null; summary: string | null; body_hash: string | null; seal: string | null;
  projected: bigint;
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sealOf = (storeId: string, slot: bigint, summary: string, bodyHash: string) =>
  hash(JSON.stringify(["audit-primary/1", storeId, String(slot), summary, bodyHash]));
const invalid = (sequence: bigint) => new Error("Cannot verify the retained audit at sequence " + sequence);
const onEdit = "CREATE TRIGGER audit_invalidate_projection AFTER UPDATE OF entry,sequence,audit_seal ON audit_entries BEGIN DELETE FROM audit_projection_tokens WHERE sequence IN (OLD.sequence,NEW.sequence); END";
const onRemove = "CREATE TRIGGER audit_remove_projection AFTER DELETE ON audit_entries BEGIN DELETE FROM audit_projection_tokens WHERE sequence=OLD.sequence; END";

export function auditProofLayout(db: DatabaseSync): AuditProofLayout {
  const row = db.prepare(`SELECT
    EXISTS(SELECT 1 FROM pragma_table_info('audit_entries') WHERE name='audit_seal') AS marker,
    EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='audit_primary_proofs') AS proofs,
    EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='audit_projection_tokens') AS tokens,
    (SELECT sql FROM sqlite_schema WHERE name='audit_invalidate_projection') AS edited,
    (SELECT sql FROM sqlite_schema WHERE name='audit_remove_projection') AS removed`).get()!;
  const version = row.tokens && row.edited === onEdit && row.removed === onRemove ? db.prepare("PRAGMA schema_version").get()?.schema_version : undefined;
  return { marker: !!row.marker, proofs: !!row.proofs, projectionVersion: typeof version === "number" ? version : undefined };
}

export function ensureAuditProofs(db: DatabaseSync): AuditProofLayout {
  const layout = auditProofLayout(db);
  if (layout.marker && layout.proofs && layout.projectionVersion !== undefined) return layout;
  if (!layout.marker) db.exec("ALTER TABLE audit_entries ADD COLUMN audit_seal TEXT");
  if (!layout.proofs) db.exec(`CREATE TABLE audit_primary_proofs(sequence INTEGER PRIMARY KEY, summary TEXT NOT NULL, body_hash TEXT NOT NULL, seal TEXT NOT NULL) STRICT;
    CREATE UNIQUE INDEX audit_proof_by_id ON audit_primary_proofs(json_extract(summary,'$.id')) WHERE json_valid(summary);
    CREATE INDEX audit_proof_by_receipt ON audit_primary_proofs(json_extract(summary,'$.receiptId'),sequence DESC) WHERE json_valid(summary);
    CREATE INDEX audit_proof_by_package ON audit_primary_proofs(json_extract(summary,'$.packageId'),sequence DESC) WHERE json_valid(summary)`);
  db.exec("CREATE TABLE IF NOT EXISTS audit_projection_tokens(sequence INTEGER PRIMARY KEY,version INTEGER NOT NULL,seal TEXT NOT NULL) STRICT");
  for (const trigger of [onEdit, onRemove]) db.exec(trigger.replace("CREATE TRIGGER", "CREATE TRIGGER IF NOT EXISTS"));
  return auditProofLayout(db);
}

export function auditListItem(entry: AuditEntry): AuditListItem {
  return { ...summarizeAudit(entry), entryRevision: hash(auditContentJson(entry)) };
}

export function writeAuditProof(db: DatabaseSync, storeId: string, id: string, sequence: bigint, encoded: string, layout: AuditProofLayout): void {
  const entry = JSON.parse(encoded) as AuditEntry;
  if (entry.id !== id) throw invalid(sequence);
  const bodyHash = hash(encoded), canonical = auditContentJson(entry);
  const summary = JSON.stringify({ ...summarizeAudit(entry), entryRevision: canonical === encoded ? bodyHash : hash(canonical) });
  const seal = sealOf(storeId, sequence, summary, bodyHash);
  db.prepare("INSERT INTO audit_primary_proofs(sequence,summary,body_hash,seal) VALUES(?,?,?,?)").run(sequence, summary, bodyHash, seal);
  db.prepare("UPDATE audit_entries SET audit_seal=? WHERE sequence=? AND entry=? AND audit_seal IS NULL").run(seal, sequence, encoded);
  if (layout.projectionVersion !== undefined) {
    db.prepare("INSERT INTO audit_projection_tokens(sequence,version,seal) VALUES(?,?,?) ON CONFLICT(sequence) DO UPDATE SET version=excluded.version,seal=excluded.seal")
      .run(sequence, layout.projectionVersion, seal);
  }
  if (!db.prepare(`SELECT 1 FROM audit_entries e JOIN audit_primary_proofs p USING(sequence)
    WHERE e.sequence=? AND e.entry=? AND e.audit_seal=? AND p.seal=e.audit_seal AND p.summary=? AND p.body_hash=?`).get(sequence, encoded, seal, summary, bodyHash)) {
    throw invalid(sequence);
  }
}

function verifyHeader(row: PrimaryObservation, storeId: string | undefined): string {
  if (!storeId || typeof row.summary !== "string" || typeof row.body_hash !== "string" || row.marker !== row.seal ||
      row.seal !== sealOf(storeId, row.sequence, row.summary, row.body_hash)) throw invalid(row.sequence);
  return row.summary;
}

export function readPrimaryObservation(row: PrimaryObservation, storeId: string | undefined): AuditEntry {
  if (typeof row.entry !== "string") throw invalid(row.sequence);
  if (row.marker !== null || row.seal !== null || row.summary !== null) {
    verifyHeader(row, storeId);
    if (hash(row.entry) !== row.body_hash) throw invalid(row.sequence);
  }
  return JSON.parse(row.entry) as AuditEntry;
}

export function readPrimarySummary(row: PrimaryObservation, storeId: string | undefined): AuditListItem {
  if (row.projected === 1n) return JSON.parse(verifyHeader(row, storeId)) as AuditListItem;
  return auditListItem(readPrimaryObservation(row, storeId));
}
