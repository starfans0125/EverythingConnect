import { setImmediate as yieldToIO } from "node:timers/promises";

export interface ReceiptDataVersion { read: () => number; close: () => void }
export interface EvidenceWaitLoad { subscriptions: number; groups: number; firstGroups: number; versionReaders: number }
interface DatabaseClock<T> extends ReceiptDataVersion { path: string; watches: Set<Watch<T>>; timer?: NodeJS.Timeout; value?: number }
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
  clock?: DatabaseClock<T>;
  version?: number;
  verifiedAt: number;
}

/** Share metadata probes while preserving each subscriber's deadline and lifetime. No read transaction spans a wait. */
export class ReceiptWatches<T> {
  private readonly active = new Map<string, Watch<T>>();
  private readonly clocks = new Map<string, DatabaseClock<T>>();
  private subscriptions = 0;
  private firstGroups = 0;
  constructor(private readonly isBusy: (error: unknown) => boolean, private readonly openVersion: (path: string) => ReceiptDataVersion,
    private readonly revisionOf: (value: T) => string | undefined, private readonly closedMessage: string) {}

  load(): EvidenceWaitLoad {
    return { subscriptions: this.subscriptions, groups: this.active.size,
      firstGroups: this.firstGroups, versionReaders: this.clocks.size };
  }

  private acquireClock(path?: string): DatabaseClock<T> | undefined {
    if (!path) return;
    let clock = this.clocks.get(path);
    if (!clock) {
      try { clock = { ...this.openVersion(path), path, watches: new Set() }; }
      catch { return; } // Direct evidence checks also work without a version observer.
      this.clocks.set(path, clock);
    }
    return clock;
  }

  next(path: string | undefined, key: string, after: { revision?: string } | undefined,
    read: () => T | undefined, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    let group = this.active.get(key);
    if (!group) {
      group = { read, firstValue: !after, listeners: new Set(), interval: 40, verifiedAt: -Infinity, clock: this.acquireClock(path) };
      if (group.firstValue) this.firstGroups++;
      this.active.set(key, group);
      if (group.clock) {
        group.clock.watches.add(group);
        this.scheduleClock(group.clock, group.interval);
      } else this.scheduleWatch(group, group.interval);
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
          if (watch.clock) {
            watch.clock.watches.delete(watch);
            if (!watch.clock.watches.size) {
              clearTimeout(watch.clock.timer);
              this.clocks.delete(watch.clock.path); watch.clock.close();
            }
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

  private verify(watch: Watch<T>, version?: number): void {
    const now = performance.now(), since = now - watch.verifiedAt;
    // The version is a hint. Periodic full checks cover file replacement and missed changes.
    if (!watch.notified && version !== undefined && since < 1000 && (version === watch.version || since < watch.interval)) return;
    watch.notified = false;
    try {
      const snapshot = watch.read();
      watch.verifiedAt = now; watch.version = version;
      for (const listener of watch.listeners) {
        if (snapshot !== undefined && (watch.firstValue || listener.revision !== this.revisionOf(snapshot))) listener.resolve(snapshot);
      }
      watch.interval = Math.min(500, watch.interval * 2);
    } catch (error) { if (!this.isBusy(error)) for (const listener of watch.listeners) listener.reject(error); }
  }

  private scheduleClock(clock: DatabaseClock<T>, ms: number): void {
    if (clock.timer) return;
    clock.timer = setTimeout(async () => {
      try { clock.value = clock.read(); } catch { clock.value = undefined; }
      // Yield between expensive groups, and let new arrivals join the next sweep.
      let remaining = clock.watches.size, yieldAt = performance.now() + 5;
      for (const watch of clock.watches) {
        this.verify(watch, clock.value);
        if (--remaining === 0) break;
        if (performance.now() >= yieldAt) {
          await yieldToIO(); yieldAt = performance.now() + 5;
        }
      }
      clock.timer = undefined;
      if (clock.watches.size) this.scheduleClock(clock, 60);
    }, ms);
  }

  private scheduleWatch(watch: Watch<T>, ms: number): void {
    clearTimeout(watch.timer);
    watch.timer = setTimeout(() => {
      this.verify(watch, watch.clock?.value);
      if (!watch.clock && watch.listeners.size) this.scheduleWatch(watch, watch.interval);
    }, ms);
  }

  wake(key: string): void {
    const watch = this.active.get(key);
    if (watch && !watch.notified) {
      watch.notified = true; watch.interval = 40; this.scheduleWatch(watch, 0);
    }
  }

  close(): void {
    const error = new Error(this.closedMessage);
    for (const watch of this.active.values()) for (const listener of watch.listeners) listener.reject(error);
  }
}
