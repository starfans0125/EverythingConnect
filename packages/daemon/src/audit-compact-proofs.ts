import type { DatabaseSync } from "node:sqlite";
import { setTimeout as yieldWriter } from "node:timers/promises";
import { auditTransaction } from "./audit-database.js";
import { checkpointSummaryVersion, matchesCheckpointProjection } from "./audit-checkpoint.js";
import { auditListItem, auditProofLayout, readPrimaryObservation } from "./audit-primary-proof.js";
import type { AuditCompaction, AuditDatabase } from "./audit-space.js";

/** VACUUM advances the schema cookie. Recheck the original bytes before authorizing any cached summary under a new cookie. */
export async function refreshCompactedSummaries(db: DatabaseSync, kind: AuditDatabase, storeId: string,
  totals: AuditCompaction["summaries"], verify: () => void, checkStop: () => void): Promise<void> {
  const primary = kind === "primary", table = primary ? "audit_projection_tokens" : "pending_summaries", key = primary ? "sequence" : "id";
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) return;
  const bound = db.prepare("SELECT max(" + key + ") AS last FROM " + table); bound.setReadBigInts(true);
  const last = bound.get()?.last;
  if (typeof last !== "string" && typeof last !== "bigint") return;
  const query = primary ?
    "SELECT t.sequence AS k,t.seal AS token,e.entry,e.audit_seal AS marker,p.summary,p.body_hash,p.seal FROM audit_projection_tokens t " +
      "LEFT JOIN audit_entries e USING(sequence) LEFT JOIN audit_primary_proofs p USING(sequence) " :
    "SELECT t.id AS k,t.seal AS token,t.summary,p.entry,p.ordering,p.seal,h.seal AS marker FROM pending_summaries t " +
      "LEFT JOIN pending_audits p USING(id) LEFT JOIN pending_headers h USING(id) ";
  const renew = db.prepare("UPDATE " + table + " SET version=? WHERE " + key + "=? AND seal=?");
  let after: string | bigint | undefined;
  do {
    checkStop();
    let refreshed = 0, unverified = 0;
    const advanced = auditTransaction(db, () => {
      verify();
      const version = primary ? auditProofLayout(db).projectionVersion : checkpointSummaryVersion(db);
      if (version === undefined) return false;
      const range = "t." + key;
      const batch = db.prepare(query + "WHERE t.version<>? AND " + range + "<=?" + (after === undefined ? "" : " AND " + range + ">?") +
        " ORDER BY " + range + " LIMIT 8");
      batch.setReadBigInts(true);
      let moved = false;
      const until = performance.now() + 10;
      for (const r of batch.iterate(version, last, ...(after === undefined ? [] : [after]))) {
        const k = r.k as string | bigint;
        moved = true; after = k;
        let verified = false;
        try {
          if (typeof r.entry === "string" && typeof r.summary === "string" && typeof r.seal === "string" && typeof r.marker === "string") {
            if (primary) {
              const entry = readPrimaryObservation({ sequence: k as bigint, entry: r.entry, marker: r.marker, summary: r.summary,
                body_hash: r.body_hash as string, seal: r.seal, projected: 0n }, storeId);
              verified = r.token === r.seal && JSON.stringify(auditListItem(entry)) === r.summary;
            } else {
              verified = matchesCheckpointProjection({ storeId, id: k as string, order: r.ordering as bigint, seal: r.seal, encoded: r.entry },
                r.marker, r.summary, String(r.token));
            }
          }
        } catch { /* Keep the original failure visible to history readers. */ }
        if (verified && renew.run(version, k, r.token).changes === 1) refreshed++;
        else unverified++;
        if (performance.now() >= until) break;
      }
      verify(); return moved;
    });
    totals.refreshed += refreshed; totals.unverified += unverified;
    if (!advanced || after === last) return;
    await yieldWriter(1);
  } while (true);
}
