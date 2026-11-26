import { untilAborted, type JobObservation } from "./core.js";

interface Flight { controller: AbortController; waiters: number; work: Promise<JobObservation> }

/** Share only a currently running, already verified GET. Each consumer owns its deadline and returned data. */
export class JobReads {
  private readonly active = new Map<string, Flight>();
  private readonly nextCheck = new Map<string, number>();
  private readonly settling = new Set<Promise<JobObservation>>();

  deferred(key: string, earliest: number): JobObservation | undefined {
    const due = Math.max(earliest, this.nextCheck.get(key) ?? 0), now = Date.now();
    if (now < due) return { state: "deferred", observedAt: new Date(now).toISOString(), nextCheckAt: due };
  }

  async read(key: string, timeout: number, earliest: number, signal: AbortSignal, includeOutput: boolean,
    validateJoin: () => Promise<void>, start: (signal: AbortSignal) => Promise<JobObservation>): Promise<JobObservation> {
    signal.throwIfAborted();
    const flightKey = key + "/" + timeout, scheduled = this.deferred(key, earliest);
    if (scheduled) { await validateJoin(); return scheduled; }
    this.nextCheck.delete(key);
    let flight = this.active.get(flightKey);
    const joining = !!flight && !flight.controller.signal.aborted;
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController();
      const work: Promise<JobObservation> = Promise.resolve().then(() => start(controller.signal)).then(result => {
        if (!controller.signal.aborted && "nextCheckAt" in result && result.nextCheckAt && result.nextCheckAt > Date.now()) {
          if (!this.nextCheck.has(key) && this.nextCheck.size >= 1024) {
            for (const [k, expiry] of this.nextCheck) if (expiry <= Date.now()) this.nextCheck.delete(k);
            if (this.nextCheck.size >= 1024) this.nextCheck.delete(this.nextCheck.keys().next().value!);
          }
          this.nextCheck.set(key, Math.max(this.nextCheck.get(key) ?? 0, result.nextCheckAt));
        }
        return result;
      }).finally(() => {
        this.settling.delete(work);
        if (this.active.get(flightKey)?.controller === controller) this.active.delete(flightKey);
      });
      this.settling.add(work);
      flight = { controller, waiters: 0, work }; this.active.set(flightKey, flight);
    }
    flight.waiters++;
    try {
      if (joining) await validateJoin();
      const result = await untilAborted(flight.work, signal);
      if (result.state === "completed") return { ...result, output: includeOutput ? structuredClone(result.output) : undefined };
      return { ...result };
    } finally {
      if (!--flight.waiters && this.active.get(flightKey) === flight) flight.controller.abort(new Error("Job has no remaining observers"));
    }
  }

  async close(): Promise<void> {
    const remaining = [...this.active.values()];
    for (const f of remaining) f.controller.abort(new Error("Job observer closed"));
    this.nextCheck.clear(); await Promise.allSettled([...this.settling]);
  }
}
