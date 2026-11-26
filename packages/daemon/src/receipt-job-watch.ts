import type { BoundJobMonitor } from "./receipt-job-monitors.js";

interface Subscriber {
  revision?: string;
  resolve: (value: BoundJobMonitor) => void;
  reject: (error: unknown) => void;
}
interface Watch {
  read: () => BoundJobMonitor;
  listeners: Set<Subscriber>;
  interval: number;
  timer?: NodeJS.Timeout;
  notified?: boolean;
}

const watchKey = (path: string | undefined, receipt: string, monitor: string) => JSON.stringify([path, receipt, monitor]);

/** Share metadata probes while preserving each subscriber's deadline and lifetime. No read transaction spans a wait. */
export class ReceiptJobWatches {
  private readonly active = new Map<string, Watch>();
  constructor(private readonly isBusy: (error: unknown) => boolean) {}

  next(path: string | undefined, current: BoundJobMonitor, read: () => BoundJobMonitor, signal: AbortSignal): Promise<BoundJobMonitor> {
    signal.throwIfAborted();
    const key = watchKey(path, current.receiptId, current.id);
    let group = this.active.get(key);
    if (!group) {
      group = { read, listeners: new Set(), interval: 40 };
      this.active.set(key, group); this.schedule(key, group, group.interval);
    }
    const watch = group;
    return new Promise((resolve, reject) => {
      const detach = () => {
        signal.removeEventListener("abort", abort);
        watch.listeners.delete(listener);
        if (!watch.listeners.size) { clearTimeout(watch.timer); this.active.delete(key); }
      };
      const abort = () => { detach(); reject(signal.reason); };
      const listener: Subscriber = { revision: current.observationRevision,
        resolve: value => { detach(); resolve(structuredClone(value)); }, reject: error => { detach(); reject(error); } };
      watch.listeners.add(listener);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private schedule(key: string, watch: Watch, ms: number): void {
    clearTimeout(watch.timer);
    watch.timer = setTimeout(() => {
      watch.notified = false;
      try {
        const snapshot = watch.read();
        for (const listener of watch.listeners) {
          if (listener.revision !== snapshot.observationRevision) listener.resolve(snapshot);
        }
      } catch (error) { if (!this.isBusy(error)) for (const listener of watch.listeners) listener.reject(error); }
      if (watch.listeners.size) {
        watch.interval = Math.min(500, watch.interval * 2);
        this.schedule(key, watch, watch.interval);
      }
    }, ms);
  }

  committed(path: string | undefined, receipt: string, monitor: string): void {
    const key = watchKey(path, receipt, monitor), watch = this.active.get(key);
    if (watch && !watch.notified) {
      watch.notified = true; watch.interval = 40; this.schedule(key, watch, 0);
    }
  }

  close(): void {
    const error = new Error("Receipt store closed while waiting for job evidence");
    for (const watch of this.active.values()) for (const listener of watch.listeners) listener.reject(error);
  }
}
