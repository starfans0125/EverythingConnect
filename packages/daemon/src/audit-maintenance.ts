import { Worker } from "node:worker_threads";
import type { AuditFileId } from "./audit-database.js";
import { auditCompactionSchema, type AuditCompaction, type AuditDatabase } from "./audit-space.js";

export interface AuditWalRequest {
  path: string;
  primary: AuditFileId;
  storeId: string;
  checkpoint?: AuditFileId;
}

export interface AuditCompactRequest {
  path: string; primary: AuditFileId; storeId: string | null; database: AuditDatabase; checkpoint?: AuditFileId;
}
export type AuditMaintenanceTask = { action: "wal"; request: AuditWalRequest } | { action: "compact"; request: AuditCompactRequest };

function startWorker(task: AuditMaintenanceTask) {
  const cancellation = new SharedArrayBuffer(4);
  const worker = new Worker(new URL("../dist/audit-maintenance-worker.js", import.meta.url),
    { workerData: { ...task, cancellation }, execArgv: [] });
  const done = new Promise<unknown>((resolve, reject) => {
    let failure: Error | undefined, reply: unknown;
    worker.once("message", value => { reply = value; });
    worker.once("error", error => { failure = error; });
    worker.once("exit", code => {
      if (failure || code) reject(failure ?? new Error("Audit maintenance worker exited with code " + code));
      else resolve(reply);
    });
  });
  return { done, stop() { Atomics.store(new Int32Array(cancellation), 0, 1); worker.postMessage("stop"); } };
}

export const startAuditWalWorker = (request: AuditWalRequest) => startWorker({ action: "wal", request });

export async function compactInWorker(request: AuditCompactRequest, signal?: AbortSignal): Promise<AuditCompaction> {
  signal?.throwIfAborted();
  const worker = startWorker({ action: "compact", request });
  signal?.addEventListener("abort", worker.stop, { once: true });
  try {
    const reply = await worker.done; signal?.throwIfAborted();
    return auditCompactionSchema.parse(reply);
  } finally { signal?.removeEventListener("abort", worker.stop); }
}
