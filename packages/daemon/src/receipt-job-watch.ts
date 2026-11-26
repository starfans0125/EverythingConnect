import type { BoundJobMonitor } from "./receipt-job-monitors.js";

export interface ReceiptDataVersion { read: () => number; close: () => void }
export interface JobWaitLoad { subscriptions: number; monitorGroups: number; registrationGroups: number; versionReaders: number }
interface DatabaseClock extends ReceiptDataVersion { path: string; users: number; nextSample: number; value?: number }
interface Subscriber {
  revision?: string;
  resolve: (value: BoundJobMonitor) => void;
  reject: (error: unknown) => void;
}
interface Watch {
  read: () => BoundJobMonitor | undefined;
  registration: boolean;
  listeners: Set<Subscriber>;
  interval: number;
  timer?: NodeJS.Timeout;
  notified?: boolean;
  clock?: DatabaseClock;
  version?: number;
  verifiedAt: number;
}

const watchKey = (path: string | undefined, receipt: string, monitor: string | undefined, registration: boolean) =>
  JSON.stringify([path, receipt, monitor, registration]);

/** Share metadata probes while preserving each subscriber's deadline and lifetime. No read transaction spans a wait. */
export class ReceiptJobWatches {
  private readonly active = new Map<string, Watch>();
  private readonly clocks = new Map<string, DatabaseClock>();
  private subscriptions = 0;
  private registrationGroups = 0;
  constructor(private readonly isBusy: (error: unknown) => boolean, private readonly openVersion: (path: string) => ReceiptDataVersion) {}

  load(): JobWaitLoad {
    return { subscriptions: this.subscriptions, monitorGroups: this.active.size - this.registrationGroups,
      registrationGroups: this.registrationGroups, versionReaders: this.clocks.size };
  }

  private acquireClock(path?: string): DatabaseClock | undefined {
    if (!path) return;
    let clock = this.clocks.get(path);
    if (!clock) {
      try { clock = { ...this.openVersion(path), path, users: 0, nextSample: 0 }; }
      catch { return; } // Direct evidence checks also work without a version observer.
      this.clocks.set(path, clock);
    }
    clock.users++;
    return clock;
  }

  next(path: string | undefined, receiptId: string, monitorId: string | undefined, current: BoundJobMonitor | undefined,
    read: () => BoundJobMonitor | undefined, signal: AbortSignal): Promise<BoundJobMonitor> {
    signal.throwIfAborted();
    const key = watchKey(path, receiptId, monitorId, !current);
    let group = this.active.get(key);
    if (!group) {
      group = { read, registration: !current, listeners: new Set(), interval: 40, verifiedAt: -Infinity, clock: this.acquireClock(path) };
      if (group.registration) this.registrationGroups++;
      this.active.set(key, group); this.schedule(key, group, group.interval);
    }
    const watch = group;
    return new Promise((resolve, reject) => {
      const detach = () => {
        signal.removeEventListener("abort", abort);
        if (!watch.listeners.delete(listener)) return;
        this.subscriptions--;
        if (!watch.listeners.size) {
          clearTimeout(watch.timer); this.active.delete(key);
          if (watch.registration) this.registrationGroups--;
          if (watch.clock && !--watch.clock.users) {
            this.clocks.delete(watch.clock.path); watch.clock.close();
          }
        }
      };
      const abort = () => { detach(); reject(signal.reason); };
      const listener: Subscriber = { revision: current?.observationRevision,
        resolve: value => { detach(); resolve(structuredClone(value)); }, reject: error => { detach(); reject(error); } };
      watch.listeners.add(listener);
      this.subscriptions++;
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private schedule(key: string, watch: Watch, ms: number): void {
    clearTimeout(watch.timer);
    watch.timer = setTimeout(() => {
      const now = performance.now(), clock = watch.clock;
      let version: number | undefined;
      if (clock) {
        try {
          if (now >= clock.nextSample) { clock.value = clock.read(); clock.nextSample = now + 25; }
          version = clock.value;
        } catch { /* A failed version probe cannot suppress verification. */ }
      }
      const since = now - watch.verifiedAt;
      // A version is only a wake-up hint. Periodic full checks cover file replacement and missed or coalesced changes.
      const verify = watch.notified || version === undefined || since >= 1000 || (version !== watch.version && since >= watch.interval);
      watch.notified = false;
      try {
        if (verify) {
          const snapshot = watch.read();
          watch.verifiedAt = now; watch.version = version;
          for (const listener of watch.listeners) {
            if (snapshot && (watch.registration || listener.revision !== snapshot.observationRevision)) listener.resolve(snapshot);
          }
          watch.interval = Math.min(500, watch.interval * 2);
        }
      } catch (error) { if (!this.isBusy(error)) for (const listener of watch.listeners) listener.reject(error); }
      if (watch.listeners.size) {
        this.schedule(key, watch, clock ? 60 : watch.interval);
      }
    }, ms);
  }

  committed(path: string | undefined, receipt: string, monitor: string): void {
    this.wake(watchKey(path, receipt, monitor, false));
  }

  registered(path: string | undefined, receipt: string, monitor: string): void {
    this.wake(watchKey(path, receipt, monitor, true));
    this.wake(watchKey(path, receipt, undefined, true));
  }

  private wake(key: string): void {
    const watch = this.active.get(key);
    if (watch && !watch.notified) {
      watch.notified = true; watch.interval = 40; this.schedule(key, watch, 0);
    }
  }

  close(): void {
    const error = new Error("Receipt store closed while waiting for job evidence");
    for (const watch of this.active.values()) for (const listener of watch.listeners) listener.reject(error);
  }
}
