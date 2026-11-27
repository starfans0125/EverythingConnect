import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AuditEntry } from "./safety-guard.js";
import { summarizeAudit } from "./audit-view.js";

export interface AuditProofLayout { marker: boolean; proofs: boolean }
export interface PrimaryObservation {
  sequence: bigint; entry: string | null; marker: string | null; summary: string | null; body_hash: string | null; seal: string | null;
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sealOf = (storeId: string, slot: bigint, summary: string, bodyHash: string) =>
  hash(JSON.stringify(["audit-primary/1", storeId, String(slot), summary, bodyHash]));
const invalid = (sequence: bigint) => new Error("Cannot verify the retained audit at sequence " + sequence);

export function auditProofLayout(db: DatabaseSync): AuditProofLayout {
  const row = db.prepare(`SELECT
    EXISTS(SELECT 1 FROM pragma_table_info('audit_entries') WHERE name='audit_seal') AS marker,
    EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='audit_primary_proofs') AS proofs`).get()!;
  return { marker: !!row.marker, proofs: !!row.proofs };
}

export function ensureAuditProofs(db: DatabaseSync): void {
  const layout = auditProofLayout(db);
  if (!layout.marker) db.exec("ALTER TABLE audit_entries ADD COLUMN audit_seal TEXT");
  if (!layout.proofs) db.exec(`CREATE TABLE audit_primary_proofs(sequence INTEGER PRIMARY KEY, summary TEXT NOT NULL, body_hash TEXT NOT NULL, seal TEXT NOT NULL) STRICT;
    CREATE UNIQUE INDEX audit_proof_by_id ON audit_primary_proofs(json_extract(summary,'$.id')) WHERE json_valid(summary);
    CREATE INDEX audit_proof_by_receipt ON audit_primary_proofs(json_extract(summary,'$.receiptId'),sequence DESC) WHERE json_valid(summary);
    CREATE INDEX audit_proof_by_package ON audit_primary_proofs(json_extract(summary,'$.packageId'),sequence DESC) WHERE json_valid(summary)`);
}

export function writeAuditProof(db: DatabaseSync, storeId: string, id: string, sequence: bigint, encoded: string): void {
  const entry = JSON.parse(encoded) as AuditEntry;
  if (entry.id !== id) throw invalid(sequence);
  const summary = JSON.stringify(summarizeAudit(entry)), bodyHash = hash(encoded), seal = sealOf(storeId, sequence, summary, bodyHash);
  db.prepare("INSERT INTO audit_primary_proofs(sequence,summary,body_hash,seal) VALUES(?,?,?,?)").run(sequence, summary, bodyHash, seal);
  db.prepare("UPDATE audit_entries SET audit_seal=? WHERE sequence=? AND entry=? AND audit_seal IS NULL").run(seal, sequence, encoded);
  if (!db.prepare(`SELECT 1 FROM audit_entries e JOIN audit_primary_proofs p USING(sequence)
    WHERE e.sequence=? AND e.entry=? AND e.audit_seal=? AND p.seal=e.audit_seal AND p.summary=? AND p.body_hash=?`).get(sequence, encoded, seal, summary, bodyHash)) {
    throw invalid(sequence);
  }
}

export function readPrimaryObservation(row: PrimaryObservation, storeId: string | undefined): AuditEntry {
  if (typeof row.entry !== "string") throw invalid(row.sequence);
  if (row.marker !== null || row.seal !== null) {
    if (!storeId || typeof row.summary !== "string" || typeof row.body_hash !== "string" || row.marker !== row.seal ||
        row.seal !== sealOf(storeId, row.sequence, row.summary, row.body_hash) || hash(row.entry) !== row.body_hash) throw invalid(row.sequence);
  }
  return JSON.parse(row.entry) as AuditEntry;
}
