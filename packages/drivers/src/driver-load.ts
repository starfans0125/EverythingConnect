import { checkDeadline } from "./core.js";

export interface DriverLimits {
  maxConcurrentPerPackage?: number;
  maxQueuedPerPackage?: number;
  maxConcurrentTotal?: number;
  maxQueuedTotal?: number;
}

export interface DriverLoad {
  active: number;
  queued: number;
  maxConcurrentPerPackage: number;
  maxQueuedPerPackage: number;
  maxConcurrentTotal?: number;
  maxQueuedTotal?: number;
}

export interface DriverLoadReport {
  totals: DriverLoad;
  packages: { packageId: string; active: number; queued: number }[];
  truncated: boolean;
}

export class PackageConcurrencyLimiter {
  private readonly active = new Map<string, number>();
  private readonly queues = new Map<string, Set<() => void>>();
  private activeTotal = 0;
  private queuedTotal = 0;
  private readonly limits: Required<DriverLimits>;

  constructor(options: DriverLimits) {
    const maxConcurrentPerPackage = options.maxConcurrentPerPackage ?? 16, maxQueuedPerPackage = options.maxQueuedPerPackage ?? 256;
    this.limits = { maxConcurrentPerPackage, maxQueuedPerPackage,
      maxConcurrentTotal: options.maxConcurrentTotal ?? Math.max(64, maxConcurrentPerPackage),
      maxQueuedTotal: options.maxQueuedTotal ?? Math.max(1024, maxQueuedPerPackage) };
    for (const [key, value] of Object.entries(this.limits)) {
      const min = key.startsWith("maxQueued") ? 0 : 1;
      if (!Number.isSafeInteger(value) || value < min) throw new RangeError(key + " must be a " + (min ? "positive" : "nonnegative") + " integer");
    }
  }

  load(): DriverLoad { return { active: this.activeTotal, queued: this.queuedTotal, ...this.limits }; }

  report(limit: number, packageId?: string): DriverLoadReport {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("Driver load limit must be between 1 and 100");
    const ids = packageId === undefined ? new Set([...this.active.keys(), ...this.queues.keys()]) : [packageId];
    const rows = [];
    for (const id of ids) {
      const active = this.active.get(id) ?? 0, queued = this.queues.get(id)?.size ?? 0;
      if (active || queued) rows.push({ packageId: id, active, queued });
    }
    rows.sort((a, b) => b.queued - a.queued || b.active - a.active || a.packageId.localeCompare(b.packageId));
    return { totals: this.load(), packages: rows.slice(0, limit), truncated: rows.length > limit };
  }

  private take(packageId: string): void {
    this.activeTotal++;
    this.active.set(packageId, (this.active.get(packageId) ?? 0) + 1);
  }

  private release(packageId: string): void {
    this.activeTotal--;
    const remaining = this.active.get(packageId)! - 1;
    if (remaining) this.active.set(packageId, remaining);
    else this.active.delete(packageId);

    // Only one slot opened. Rotate the selected package behind the other waiting packages.
    for (const [id, waiters] of this.queues) {
      if ((this.active.get(id) ?? 0) >= this.limits.maxConcurrentPerPackage) continue;
      const next = waiters.values().next().value!;
      waiters.delete(next); this.queuedTotal--;
      this.queues.delete(id);
      if (waiters.size) this.queues.set(id, waiters);
      this.take(id);
      next();
      return;
    }
  }

  async run<T>(packageId: string, signal: AbortSignal | undefined, task: (queued: boolean) => Promise<T>, full: (message: string) => T): Promise<T> {
    signal?.throwIfAborted();
    const queued = (this.active.get(packageId) ?? 0) >= this.limits.maxConcurrentPerPackage || this.activeTotal >= this.limits.maxConcurrentTotal;
    if (queued) {
      const waiters = this.queues.get(packageId) ?? new Set<() => void>();
      if (waiters.size >= this.limits.maxQueuedPerPackage) return full("Driver queue is full for package " + packageId);
      if (this.queuedTotal >= this.limits.maxQueuedTotal) return full("Global driver queue is full");
      await new Promise<void>((resolve, reject) => {
        const wake = () => { signal?.removeEventListener("abort", abort); resolve(); };
        const abort = () => {
          if (waiters.delete(wake)) this.queuedTotal--;
          if (!waiters.size) this.queues.delete(packageId);
          reject(signal?.reason);
        };
        waiters.add(wake); this.queues.set(packageId, waiters); this.queuedTotal++;
        signal?.addEventListener("abort", abort, { once: true });
      });
    } else this.take(packageId);
    try {
      if (signal) checkDeadline(signal);
      return await task(queued);
    } finally { this.release(packageId); }
  }
}
