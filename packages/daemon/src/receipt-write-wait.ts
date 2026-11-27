import { sqliteBusy } from "./receipt-files.js";

export type ReceiptWriteKind = "opens" | "reservations" | "dispatches" | "jobRecords";
export type ReceiptWriteLoad = Record<ReceiptWriteKind, number>;
interface Waiter { end: number; busy: unknown; ready: () => void; fail: (reason: unknown) => void }

/** One SQLite writer probe per store. Each waiter keeps its own deadline and repeats its original transaction after admission. */
export class ReceiptWriteWaits {
  private readonly waiting = new Set<Waiter>();
  private readonly counts: ReceiptWriteLoad = { opens: 0, reservations: 0, dispatches: 0, jobRecords: 0 };
  private timer?: NodeJS.Timeout;
  private interval = 5;
  constructor(private readonly probe: () => void) {}

  load(): ReceiptWriteLoad { return { ...this.counts }; }

  wait(kind: ReceiptWriteKind, end: number, busy: unknown, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const remaining = end - performance.now();
    if (remaining <= 0) return Promise.reject(busy);
    return new Promise((resolve, reject) => {
      const detach = () => {
        if (!this.waiting.delete(waiter)) return;
        this.counts[kind]--; clearTimeout(expiry); signal?.removeEventListener("abort", abort);
        if (!this.waiting.size) { clearTimeout(this.timer); this.timer = undefined; this.interval = 5; }
      };
      const waiter = { end, busy, ready: () => {
        detach();
        if (performance.now() >= end) reject(busy);
        else resolve();
      }, fail: (reason: unknown) => { detach(); reject(reason); } };
      const abort = () => waiter.fail(signal?.reason);
      const expiry = setTimeout(() => waiter.fail(busy), Math.ceil(remaining));
      this.waiting.add(waiter); this.counts[kind]++;
      signal?.addEventListener("abort", abort, { once: true });
      this.schedule(this.interval);
    });
  }

  private schedule(ms: number): void {
    if (this.timer || !this.waiting.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // The event loop may resume after every deadline, before individual expiry timers run.
      const now = performance.now();
      for (const waiter of this.waiting) {
        if (waiter.end > now) break;
        waiter.fail(waiter.busy);
      }
      if (!this.waiting.size) return;
      try { this.probe(); }
      catch (error) {
        if (sqliteBusy(error)) {
          this.interval = Math.min(50, this.interval * 2); this.schedule(this.interval);
        } else { for (const waiter of this.waiting) waiter.fail(error); }
        return;
      }
      this.interval = 5;
      let remaining = 16;
      for (const waiter of this.waiting) {
        waiter.ready();
        if (!--remaining) break;
      }
      this.schedule(0);
    }, ms);
  }

  close(): void {
    const error = new Error("Receipt store closed while waiting for a write");
    for (const waiter of this.waiting) waiter.fail(error);
  }
}
