import { join } from "node:path";
import { setTimeout as yieldWriter } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import { auditTransaction, openAuditFile, verifyAuditFile } from "./audit-database.js";
import { AuditCheckpoints, inspectAuditCheckpoint } from "./audit-checkpoint.js";
import { inspectAuditStore } from "./audit-store.js";
import { auditFileSpace, type AuditCompaction, type AuditDatabase } from "./audit-space.js";
import { refreshCompactedSummaries } from "./audit-compact-proofs.js";
import type { AuditCompactRequest } from "./audit-maintenance.js";
import { sqliteBusy } from "./receipt-files.js";

const tables = {
  primary: new Set(["audit_entries", "audit_meta", "audit_config", "audit_primary_proofs", "audit_projection_tokens"]),
  checkpoint: new Set(["pending_audits", "pending_meta", "pending_headers", "pending_summaries"]),
};

function checkRebuildTables(db: DatabaseSync, kind: AuditDatabase): void {
  const keys = db.prepare("SELECT type FROM pragma_table_info(?) WHERE pk>0");
  for (const row of db.prepare("SELECT name,wr FROM pragma_table_list WHERE schema='main' AND type<>'view' AND name NOT GLOB 'sqlite_*'").all()) {
    const name = String(row.name);
    if (!tables[kind].has(name)) throw new Error("Cannot rebuild an audit database containing another table: " + name);
    const primary = keys.all(name);
    if (!row.wr && (primary.length !== 1 || primary[0].type !== "INTEGER")) throw new Error("Cannot verify stable row IDs for " + name);
  }
}

export async function compactSelectedAudit(request: AuditCompactRequest, cancelled: () => boolean): Promise<AuditCompaction> {
  const { database, storeId } = request, journal = database === "checkpoint";
  const path = journal ? join(request.path + ".pending", storeId + ".sqlite") : request.path;
  const id = journal ? request.checkpoint : request.primary;
  if (!id || (journal && !storeId)) throw new Error("Missing selected audit file");
  const anchor = openAuditFile(request.path, "read", 0, request.primary);
  if (!anchor) throw new Error("Missing selected primary history");
  try {
    const verifyPrimary = () => {
      verifyAuditFile(request.path, request.primary);
      if ((inspectAuditStore(anchor.db)?.storeId ?? null) !== storeId) throw new Error("Primary audit identity has changed");
    };
    verifyPrimary();
    if (journal) {
      const file = new AuditCheckpoints(request.path + ".pending", storeId!).storageFile();
      if (!file) throw new Error("Missing selected audit checkpoint");
      verifyAuditFile(path, id);
    }
    const opened = openAuditFile(path, "write", 0, id);
    if (!opened) throw new Error("Missing selected audit file");
    const db = opened.db;
    try {
      const verify = () => {
        verifyPrimary(); verifyAuditFile(path, id);
        if (journal ? !inspectAuditCheckpoint(db, storeId!) : (inspectAuditStore(db)?.storeId ?? null) !== storeId) throw new Error("Selected audit identity has changed");
      };
      const checkStop = () => { if (cancelled()) throw new Error("Audit compaction cancelled"); };
      verify(); checkStop();
      const before = auditFileSpace(db, path);
      const summaries = { refreshed: 0, unverified: 0 };
      let operation: AuditCompaction["operation"] = "none", status: AuditCompaction["status"] = "complete";
      try {
        if (before.pageCount > 0 && before.autoVacuum === "none") {
          checkRebuildTables(db, database); verify(); checkStop();
          db.exec("PRAGMA auto_vacuum=INCREMENTAL; VACUUM");
          operation = "rebuilt"; verify();
          if (db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum !== 2) throw new Error("Incremental audit storage was not enabled");
        } else if (before.autoVacuum === "incremental") {
          let remaining = before.freePages;
          while (remaining > 0) {
            checkStop();
            const batch = auditTransaction(db, () => {
              verify();
              const free = Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count);
              const pages = Math.min(free, remaining, Math.max(1, Math.floor(1024 * 1024 / before.pageSize)));
              if (pages) db.exec("PRAGMA incremental_vacuum(" + pages + ")");
              return pages;
            });
            if (!batch) break;
            operation = "incremental"; remaining -= batch;
            if (remaining) await yieldWriter(1);
          }
        }
        if (storeId) await refreshCompactedSummaries(db, database, storeId, summaries, verify, checkStop);
        verify(); checkStop();
        if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy) status = "checkpoint-busy";
      } catch (error) {
        if (!sqliteBusy(error)) throw error;
        status = "writer-busy";
      }
      verify();
      return { format: "ec-audit-compaction/1", database, storeId, status, operation, before, after: auditFileSpace(db, path), summaries };
    } finally { db.close(); }
  } finally { anchor.db.close(); }
}
