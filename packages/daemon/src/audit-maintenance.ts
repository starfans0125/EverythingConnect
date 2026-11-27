import { Worker } from "node:worker_threads";
import { untilAborted } from "@everything-connect/drivers";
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

type CompactionJob = { ready: Promise<AuditCompaction>; stop: () => void; waiters: number; stopping: boolean };
const compacting = new Map<string, CompactionJob>();

export async function compactInWorker(request: AuditCompactRequest, signal?: AbortSignal): Promise<AuditCompaction> {
  signal?.throwIfAborted();
  const identity = (file: AuditFileId) => [String(file.dev), String(file.ino), String(file.birthtimeNs)];
  const key = JSON.stringify([request.path, request.storeId, request.database, identity(request.primary), request.checkpoint && identity(request.checkpoint)]);
  let job = compacting.get(key);
  if (job?.stopping) {
    const stopped = job.ready.catch(() => undefined);
    await (signal ? untilAborted(stopped, signal) : stopped);
    return compactInWorker(request, signal);
  }
  if (!job) {
    const worker = startWorker({ action: "compact", request });
    job = { ready: worker.done.then(reply => auditCompactionSchema.parse(reply)), stop: worker.stop, waiters: 0, stopping: false };
    compacting.set(key, job);
    const clear = () => { if (compacting.get(key) === job) compacting.delete(key); };
    void job.ready.then(clear, clear);
  }
  job.waiters++;
  try {
    const result = await (signal ? untilAborted(job.ready, signal) : job.ready);
    return structuredClone(result);
  } finally {
    if (!--job.waiters && compacting.get(key) === job) {
      job.stopping = true; job.stop();
      await job.ready.catch(() => undefined);
    }
  }
}
