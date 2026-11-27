export interface ReceiptDataVersion { read: () => number; close: () => void }
export interface EvidenceWaitLoad { subscriptions: number; groups: number; firstGroups: number; versionReaders: number }
interface DatabaseClock extends ReceiptDataVersion { path: string; users: number; nextSample: number; value?: number }
interface Subscriber<T> {
  revision?: string;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}
interface Watch<T> {
  read: () => T | undefined;
  firstValue: boolean;
  listeners: Set<Subscriber<T>>;
  interval: number;
  timer?: NodeJS.Timeout;
  notified?: boolean;
  clock?: DatabaseClock;
  version?: number;
  verifiedAt: number;
}

/** Share metadata probes while preserving each subscriber's deadline and lifetime. No read transaction spans a wait. */
export class ReceiptWatches<T> {
  private readonly active = new Map<string, Watch<T>>();
  private readonly clocks = new Map<string, DatabaseClock>();
  private subscriptions = 0;
  private firstGroups = 0;
  constructor(private readonly isBusy: (error: unknown) => boolean, private readonly openVersion: (path: string) => ReceiptDataVersion,
    private readonly revisionOf: (value: T) => string | undefined, private readonly closedMessage: string) {}

  load(): EvidenceWaitLoad {
    return { subscriptions: this.subscriptions, groups: this.active.size,
      firstGroups: this.firstGroups, versionReaders: this.clocks.size };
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

  next(path: string | undefined, key: string, after: { revision?: string } | undefined,
    read: () => T | undefined, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    let group = this.active.get(key);
    if (!group) {
      group = { read, firstValue: !after, listeners: new Set(), interval: 40, verifiedAt: -Infinity, clock: this.acquireClock(path) };
      if (group.firstValue) this.firstGroups++;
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
          if (watch.firstValue) this.firstGroups--;
          if (watch.clock && !--watch.clock.users) {
            this.clocks.delete(watch.clock.path); watch.clock.close();
          }
        }
      };
      const abort = () => { detach(); reject(signal.reason); };
      const listener: Subscriber<T> = { revision: after?.revision,
        resolve: value => {
          detach();
          try { resolve(structuredClone(value)); } catch (error) { reject(error); }
        }, reject: error => { detach(); reject(error); } };
      watch.listeners.add(listener);
      this.subscriptions++;
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private schedule(key: string, watch: Watch<T>, ms: number): void {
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
            if (snapshot && (watch.firstValue || listener.revision !== this.revisionOf(snapshot))) listener.resolve(snapshot);
          }
          watch.interval = Math.min(500, watch.interval * 2);
        }
      } catch (error) { if (!this.isBusy(error)) for (const listener of watch.listeners) listener.reject(error); }
      if (watch.listeners.size) {
        this.schedule(key, watch, clock ? 60 : watch.interval);
      }
    }, ms);
  }

  wake(key: string): void {
    const watch = this.active.get(key);
    if (watch && !watch.notified) {
      watch.notified = true; watch.interval = 40; this.schedule(key, watch, 0);
    }
  }

  close(): void {
    const error = new Error(this.closedMessage);
    for (const watch of this.active.values()) for (const listener of watch.listeners) listener.reject(error);
  }
}
