import { Worker } from "node:worker_threads";
import type { AuditFileId } from "./audit-database.js";

export interface AuditWalRequest {
  path: string;
  primary: AuditFileId;
  storeId: string;
  checkpoint?: AuditFileId;
}

export function startAuditWalWorker(request: AuditWalRequest) {
  const cancellation = new SharedArrayBuffer(4);
  const worker = new Worker(new URL("../dist/audit-maintenance-worker.js", import.meta.url),
    { workerData: { request, cancellation }, execArgv: [] });
  const done = new Promise<void>((resolve, reject) => {
    let failure: Error | undefined;
    worker.once("error", error => { failure = error; });
    worker.once("exit", code => {
      if (failure || code) reject(failure ?? new Error("Audit maintenance worker exited with code " + code));
      else resolve();
    });
  });
  return { done, stop() { Atomics.store(new Int32Array(cancellation), 0, 1); worker.postMessage("stop"); } };
}
