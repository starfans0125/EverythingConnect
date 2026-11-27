import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { untilAborted, type DriverExecutionResult } from "@everything-connect/drivers";
import { errorMessage, validateCapabilityInput, type Capability, type Evidence, type Inputs, type SafetyLevel } from "@everything-connect/ir";
import { AuditStore, compactAuditStorage, readAuditStorage } from "./audit-store.js";
import type { AuditCompaction, AuditDatabase } from "./audit-space.js";
import { DaemonRequestError } from "./request-error.js";
import { auditListItem, matchesAudit } from "./audit-history.js";
import { approvalHeader, type AuditOverview } from "./audit-view.js";
import type { ReceiptOutcome } from "./receipt-outcome.js";

export type CallProtocol = "cli" | "mcp" | "acp" | "openapi" | "http" | "studio";
export type DestructivePolicy = "prompt" | "allow" | "deny";
export interface AuditEntry {
  id: string;
  receiptId?: string;
  /** Source of a terminal observation still awaiting primary audit storage. */
  auditSource?: "writer-checkpoint" | "session";
  timestamp: string;
  completedAt?: string;
  packageId: string;
  capabilityId: string;
  protocol: CallProtocol;
  safetyLevel: SafetyLevel;
  args: Inputs;
  dryRun: boolean;
  status: "completed" | "failed" | "blocked" | "pending-approval";
  observedOutcome?: ReceiptOutcome["state"];
  durationMs: number;
  resultSummary: string;
  evidenceUsed: Evidence[];
}

export interface AuditFilter {
  auditId?: string;
  receiptId?: string;
  packageId?: string;
  capabilityId?: string;
  protocol?: CallProtocol;
  status?: AuditEntry["status"];
  limit?: number;
}

export interface PendingApproval {
  id: string;
  createdAt: string;
  packageId: string;
  capabilityId: string;
  args: Inputs;
  resolve(approved: boolean): void;
}

export type ApprovalSummary = Omit<PendingApproval, "resolve"> & { receiptId?: string };
interface AuditNotificationIssue { event: "call:finished" | "audit:updated"; count: number; lastAt: string }
export interface AuditSnapshot { entries: AuditEntry[]; pendingApprovals: ApprovalSummary[]; notificationIssue?: AuditNotificationIssue }
type CallSummary = Pick<AuditEntry, "id" | "receiptId" | "timestamp" | "packageId" | "capabilityId" | "protocol" | "safetyLevel" | "dryRun">;
export type AuditedResult = DriverExecutionResult & { auditId: string; auditSource?: "writer-checkpoint" };
export class AuditPersistenceError extends DaemonRequestError {
  constructor(readonly auditId: string, reason: unknown) { super(503, "Could not persist audit " + auditId + ": " + errorMessage(reason)); }
}
export class AuditAdmissionError extends DaemonRequestError {
  constructor(reason: unknown) { super(503, "Cannot open audit history before execution: " + errorMessage(reason)); }
}
export interface SafetyEvents {
  "call:started": [CallSummary];
  "call:finished": [CallSummary & Pick<AuditEntry, "status" | "durationMs">];
  "audit:updated": [{ timestamp: string }];
  "approval:pending": [Omit<ApprovalSummary, "args">];
  "approval:resolved": [Omit<ApprovalSummary, "args"> & { approved: boolean; reason: string }];
}
export interface SafetyGuardOptions {
  destructivePolicy?: DestructivePolicy;
  auditCapacity?: number;
  auditDbPath?: string;
  /** Open the writer only when an original call reaches the guard. */
  deferAuditOpen?: boolean;
  maxPendingApprovals?: number;
  approvalTimeoutMs?: number;
  interactive?: boolean;
}
interface GuardCall {
  packageId: string;
  capability: Capability;
  args: Inputs;
  protocol: CallProtocol;
  dryRun?: boolean;
  approveOnce?: boolean;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  receiptId?: string;
  classifyOutcome?: (outcome: DriverExecutionResult) => ReceiptOutcome["state"];
  onOutcome?: (outcome: AuditedResult, state?: ReceiptOutcome["state"]) => Promise<void> | void;
}

function limit(value: number, max: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new RangeError("Invalid " + name);
  return value;
}

export class SafetyGuard extends EventEmitter<SafetyEvents> {
  private readonly policy: DestructivePolicy;
  private readonly timeout: number;
  private readonly maxPending: number;
  private readonly audit: (AuditEntry | undefined)[];
  private store?: AuditStore;
  private readonly storageStop = new AbortController();
  private readonly maintenance = new Set<Promise<AuditCompaction>>();
  private opening?: { path: string; ready: Promise<void>; stop: AbortController; waiters: number };
  private cursor = 0;
  private readonly pending = new Map<string, {
    summary: ApprovalSummary;
    audit: AuditEntry;
    isCurrent?: () => boolean;
    settle: (approved: boolean, reason: string) => void;
  }>();
  private closed = false;
  private active = 0;
  private closing?: Promise<void>;
  private onIdle?: () => void;
  private notificationIssue?: AuditNotificationIssue;

  constructor(private readonly options: SafetyGuardOptions = {}) {
    super();
    this.policy = options.destructivePolicy ?? "prompt";
    if (!["prompt", "allow", "deny"].includes(this.policy)) throw new Error("Invalid destructive capability policy");
    this.timeout = limit(options.approvalTimeoutMs ?? 60_000, 600_000, "approval timeout");
    this.maxPending = limit(options.maxPendingApprovals ?? 32, 256, "pending approval limit");
    this.audit = Array(limit(options.auditCapacity ?? 1000, 10_000, "audit capacity"));
    if (options.auditDbPath && !options.deferAuditOpen) this.openAudit(options.auditDbPath);
  }

  openAudit(path: string): void {
    if (this.closed || this.opening || this.store || this.active || this.cursor || this.audit[0]) throw new Error("Audit persistence must be initialized before calls");
    this.store = new AuditStore(path, this.options.auditCapacity, () => this.notify("audit:updated", { timestamp: new Date().toISOString() }));
  }

  get auditPath(): string | undefined { return this.store?.path; }

  auditStorage(path: string) {
    try { return this.store?.path === path ? this.store.storage() : readAuditStorage(path); }
    catch (error) { throw new DaemonRequestError(503, "Cannot inspect audit storage: " + errorMessage(error)); }
  }

  async compactAudit(path: string, database: AuditDatabase, signal?: AbortSignal, ifStoreId?: string): Promise<AuditCompaction> {
    const stop = signal ? AbortSignal.any([this.storageStop.signal, signal]) : this.storageStop.signal;
    stop.throwIfAborted();
    const job = this.store?.path === path ? this.store.compact(database, stop, ifStoreId) : compactAuditStorage(path, database, stop, undefined, ifStoreId);
    this.maintenance.add(job);
    try { return await job; }
    catch (error) {
      stop.throwIfAborted();
      if (error instanceof DaemonRequestError) throw error;
      throw new DaemonRequestError(503, "Cannot compact audit storage: " + errorMessage(error));
    }
    finally { this.maintenance.delete(job); }
  }

  async openAuditWhenAvailable(path: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error("Safety guard is closed");
    if (this.store?.path === path) return;
    let job = this.opening;
    if (job?.stop.signal.aborted) {
      await job.ready.catch(() => undefined);
      return this.openAuditWhenAvailable(path, signal);
    }
    if (job && job.path !== path) throw new Error("A different audit history is being opened");
    if (!job) {
      if (this.store || this.active || this.cursor || this.audit[0]) throw new Error("Audit persistence must be initialized before calls");
      const stop = new AbortController();
      const ready = AuditStore.openWhenAvailable(path, this.options.auditCapacity, () => this.notify("audit:updated", { timestamp: new Date().toISOString() }), stop.signal)
        .then(store => {
          if (stop.signal.aborted) { store.close(); throw stop.signal.reason; }
          this.store = store;
        });
      job = { path, ready, stop, waiters: 0 }; this.opening = job;
      const finished = () => { if (this.opening === job) this.opening = undefined; };
      void ready.then(finished, finished);
    }
    job.waiters++;
    try { await (signal ? untilAborted(job.ready, signal) : job.ready); }
    finally {
      if (!--job.waiters && this.opening === job && !this.store) job.stop.abort(new Error("Audit opening has no remaining callers"));
    }
  }

  private record(entry: AuditEntry): void {
    this.audit[this.cursor] = entry;
    this.cursor = (this.cursor + 1) % this.audit.length;
  }

  listAudit(filter: AuditFilter = {}): AuditEntry[] {
    return this.auditRows(filter, entry => structuredClone(entry), (store, query) => store.history(query));
  }

  listAuditSummaries(filter: AuditFilter = {}) {
    return this.auditRows(filter, auditListItem, (store, query) => store.summaries(query));
  }

  private auditRows<T>(filter: AuditFilter, project: (entry: AuditEntry) => T, read: (store: AuditStore, query: AuditFilter) => T[]): T[] {
    const limit = filter.limit ?? (this.store ? 10_000 : this.audit.length) + this.pending.size;
    const entries = [...this.pending.values()].reverse().map(p => p.audit).filter(e => matchesAudit(e, filter)).slice(0, limit).map(project);
    if (entries.length >= limit) return entries;
    if (this.store) {
      try { return entries.concat(read(this.store, { ...filter, limit: limit - entries.length })); }
      catch (error) { throw new DaemonRequestError(503, "Cannot read audit history: " + errorMessage(error)); }
    }
    for (let i = 1; i <= this.audit.length && entries.length < limit; i++) {
      const entry = this.audit[(this.cursor - i + this.audit.length) % this.audit.length];
      if (entry && matchesAudit(entry, filter)) entries.push(project({ ...entry, auditSource: "session" }));
    }
    return entries;
  }

  get activeApprovals(): number { return this.pending.size; }

  listPendingApprovals(): PendingApproval[] {
    return [...this.pending.values()].map(({ summary }) => ({
      ...structuredClone(summary), resolve: approved => { this.resolveApproval(summary.id, approved); },
    }));
  }

  private approvalsFor(filter?: AuditFilter) {
    const pending = [...this.pending.values()];
    return filter && (filter.auditId || filter.receiptId) ? pending.filter(p => matchesAudit(p.audit, filter)) : pending;
  }

  auditSnapshot(filter?: AuditFilter): AuditSnapshot {
    return { entries: this.listAudit(filter), pendingApprovals: this.approvalsFor(filter).map(({ summary, audit }) => ({
      ...structuredClone(summary), ...(audit.receiptId && { receiptId: audit.receiptId }),
    })),
      ...(this.notificationIssue && { notificationIssue: { ...this.notificationIssue } }) };
  }

  auditOverview(filter?: AuditFilter): AuditOverview {
    return { format: "ec-audit-overview/1", entries: this.listAuditSummaries(filter),
      pendingApprovals: this.approvalsFor(filter).map(({ summary, audit }) => approvalHeader(summary, audit.receiptId)),
      ...(this.notificationIssue && { notificationIssue: { ...this.notificationIssue } }) };
  }

  private notify<K extends "call:finished" | "audit:updated">(name: K, event: SafetyEvents[K][0]): void {
    const failed = () => { this.notificationIssue = { event: name, count: (this.notificationIssue?.count ?? 0) + 1, lastAt: new Date().toISOString() }; };
    for (const listener of this.rawListeners(name)) {
      try {
        const delivery = Reflect.apply(listener, this, [event]);
        if (delivery && typeof delivery.then === "function") void Promise.resolve(delivery).catch(failed);
      } catch { failed(); }
    }
  }

  invalidateStaleApprovals(packageId?: string, includeOwnPackage = true): void {
    for (const request of this.pending.values()) {
      if ((includeOwnPackage || request.summary.packageId !== packageId) && request.isCurrent?.() === false) {
        request.settle(false, "Capability changed while the call was pending; retry against the current package");
      }
    }
  }
  resolveApproval(id: string, approved: boolean): boolean {
    if (typeof approved !== "boolean") throw new TypeError("Approval decision must be a boolean");
    const request = this.pending.get(id);
    if (!request) return false;
    request.settle(approved, approved ? "Approved" : "Rejected");
    return true;
  }

  private requestApproval(audit: AuditEntry, { signal, isCurrent }: GuardCall): Promise<{ approved: boolean; reason: string }> {
    if (this.pending.size >= this.maxPending) return Promise.resolve({ approved: false, reason: "Approval queue is full" });
    const { id, timestamp: createdAt, packageId, capabilityId, args } = audit;
    const details = { id, createdAt, packageId, capabilityId };
    return new Promise(resolve => {
      const settle = (approved: boolean, reason: string) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve({ approved, reason });
        this.emit("approval:resolved", { ...details, approved, reason });
      };
      const onAbort = () => settle(false, "Request cancelled");
      const timer = setTimeout(() => settle(false, "Approval timed out"), this.timeout);
      this.pending.set(id, { summary: { ...details, args }, audit: { ...audit, status: "pending-approval", resultSummary: "Awaiting approval" }, settle, isCurrent });
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.emit("approval:pending", details);
    });
  }

  async execute(call: GuardCall, run: (args: Inputs) => Promise<DriverExecutionResult>): Promise<AuditedResult> {
    const path = this.opening?.path ?? (this.options.deferAuditOpen && this.options.auditDbPath);
    if (path && !this.store) {
      try { await this.openAuditWhenAvailable(path, call.signal); }
      catch (error) { call.signal?.throwIfAborted(); throw new AuditAdmissionError(error); }
    }
    this.active++;
    try { return await this.executeCall(call, run); }
    finally { if (--this.active === 0) this.onIdle?.(); }
  }

  private async executeCall(call: GuardCall, run: (args: Inputs) => Promise<DriverExecutionResult>): Promise<AuditedResult> {
    const start = performance.now();
    const meta: CallSummary = {
      id: randomUUID(), timestamp: new Date().toISOString(), packageId: call.packageId, capabilityId: call.capability.id,
      ...(call.receiptId && { receiptId: call.receiptId }),
      protocol: call.protocol, safetyLevel: call.capability.safetyLevel, dryRun: call.dryRun === true,
    };
    const audit: AuditEntry = { ...meta, args: structuredClone(call.args), status: "failed", durationMs: 0, resultSummary: "", evidenceUsed: [] };
    const failure = (reason: string): DriverExecutionResult => ({
      ok: false, output: null, error: reason, dryRun: call.dryRun || undefined, durationMs: performance.now() - start,
    });
    const blocked = (reason: string) => {
      audit.status = "blocked";
      return failure(reason);
    };
    this.emit("call:started", meta);
    let result: DriverExecutionResult;
    try {
      result = await (async () => {
        if (this.closed) return blocked("Safety guard is closed");
        call.signal?.throwIfAborted();
        const input = validateCapabilityInput(call.capability, audit.args);
        if (!call.dryRun && call.capability.safetyLevel === "destructive") {
          if (this.policy === "deny") return blocked("Destructive calls are denied by policy");
          if (this.policy === "prompt" && call.approveOnce !== true) {
            if (this.options.interactive === false) return blocked("Destructive call requires approval; pass --yes or use Studio");
            const decision = await this.requestApproval(audit, call);
            if (!decision.approved) return blocked(decision.reason);
          }
        }
        if (this.closed) return blocked("Safety guard is closed");
        call.signal?.throwIfAborted();
        return run(input);
      })();
    } catch (error) { result = failure(errorMessage(error)); }
    if (audit.status !== "blocked") audit.status = result.ok ? "completed" : "failed";
    audit.completedAt = new Date().toISOString();
    audit.durationMs = performance.now() - start;
    audit.resultSummary = result.ok ? (call.dryRun ? "Dry run completed" : "Capability completed") : (result.error ?? "Capability failed").slice(0, 512);
    if (call.classifyOutcome) audit.observedOutcome = call.classifyOutcome(result);
    const observed: AuditedResult = { ...result, auditId: audit.id };
    const [outcomeWrite, auditWrite] = await Promise.allSettled([
      (async () => call.onOutcome?.(observed, audit.observedOutcome))(),
      (async () => {
        audit.evidenceUsed = structuredClone(result.evidenceUsed ?? []);
        if (this.store) return this.store.append(audit);
        this.record(audit);
      })(),
    ]);
    this.notify("call:finished", { ...meta, status: audit.status, durationMs: audit.durationMs });
    if (outcomeWrite.status === "rejected") throw outcomeWrite.reason;
    if (auditWrite.status === "rejected") throw new AuditPersistenceError(audit.id, auditWrite.reason);
    return auditWrite.value ? { ...observed, auditSource: auditWrite.value } : observed;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.storageStop.abort(new Error("Safety guard is closed"));
    const opening = this.opening;
    opening?.stop.abort(new Error("Safety guard is closed"));
    const idle = this.active ? new Promise<void>(resolve => { this.onIdle = resolve; }) : Promise.resolve();
    this.closing = Promise.all([idle, opening?.ready.catch(() => undefined), Promise.allSettled(this.maintenance)]).then(async () => {
      this.onIdle = undefined;
      try { await this.store?.closeWhenIdle(); } finally { this.store = undefined; }
    });
    for (const request of this.pending.values()) request.settle(false, "Safety guard is closed");
    return this.closing;
  }
}
