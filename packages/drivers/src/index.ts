import {
  canonicalJson, errorMessage, evaluatePipelineCondition, fingerprintResolvedCapability, resolvePipelinePackages, resolvePipelineStepArgs, resolvePipelineValue,
  selectPointer, sha256Hex, validateCapabilityInput,
  type Binding, type Capability, type ConnectPackage, type Evidence, type Inputs, type PipelinePreview,
} from "@everything-connect/ir";
import { serialize, deserialize } from "node:v8";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { abortKind, checkDeadline, deadline, deadlineElapsed, DEFAULT_TIMEOUT, DriverAdmissionError, DriverSessionCapacityError, DriverSessionManager, interruptWith, JobObservationError, untilAborted,
  type DriverErrorKind, type DriverExecutionContext, type DriverExecutionResult, type DriverJobMonitor, type DriverJobReference, type DriverOutcome,
  type JobObservation, type JobObservationContext } from "./core.js";
import { ExecDriver, OsAutomationDriver, ScriptHookDriver, L4HookDriver, L4PluginRegistry } from "./local.js";
import { CdpDriver, HttpWsDriver } from "./network.js";
import { prepareJobObservation, readPreparedJob } from "./http-job.js";
import { JobReads } from "./job-reads.js";
import { AcpClientDriver, McpClientDriver } from "./protocol-clients.js";
import { SqliteDriver } from "./sqlite.js";
import { PlistDriver } from "./plist.js";
import { JsonlProcessDriver, PtyTerminalDriver } from "./streaming.js";

export * from "./core.js";
export * from "./local.js";
export { batchScriptLauncher } from "./batch-script.js";
export * from "./l4-plugins.js";
export * from "./network.js";
export * from "./protocol-clients.js";
export * from "./sqlite.js";
export * from "./sqlite-schema.js";
export * from "./plist.js";
export * from "./streaming.js";

function monitorRevision(pkg: ConnectPackage, cap: Capability): string {
  return sha256Hex(JSON.stringify([pkg.id, pkg.sessionStrategy, fingerprintResolvedCapability(cap)]));
}

function applyResponseProjection(outcome: DriverOutcome, cap: Capability): DriverOutcome {
  const proj = cap.responseProjection;
  if (!proj || outcome.output === null || outcome.output === undefined) return outcome;
  if (proj.errorPointer !== undefined) {
    const errVal = selectPointer(outcome.output, proj.errorPointer);
    if (errVal !== undefined && errVal !== null && errVal !== false && errVal !== "") {
      const msg = typeof errVal === "string" ? errVal : JSON.stringify(errVal);
      return { ...outcome, ok: false, errorKind: "driver_error", error: msg };
    }
  }
  if (!outcome.ok) return outcome;
  let projected = proj.resultPointer !== undefined ? selectPointer(outcome.output, proj.resultPointer) : outcome.output;
  if (proj.resultPointer !== undefined && projected === undefined) {
    return { ...outcome, ok: false, errorKind: "malformed_output", error: `Response pointer '${proj.resultPointer}' matched no value` };
  }
  if (proj.unwrapSingle && Array.isArray(projected) && projected.length === 1) {
    projected = projected[0];
  }
  return { ...outcome, output: projected };
}

class PackageConcurrencyLimiter {
  private readonly active = new Map<string, number>();
  private readonly queues = new Map<string, Set<() => void>>();

  constructor(private readonly maxPerPackage = 16, private readonly maxQueued = 256) {
    if (!Number.isSafeInteger(maxPerPackage) || maxPerPackage < 1) throw new RangeError("maxConcurrentPerPackage must be a positive integer");
    if (!Number.isSafeInteger(maxQueued) || maxQueued < 0) throw new RangeError("maxQueuedPerPackage must be a nonnegative integer");
  }

  load(): DriverLoad {
    let active = 0, queued = 0;
    for (const value of this.active.values()) active += value;
    for (const queue of this.queues.values()) queued += queue.size;
    return { active, queued, maxConcurrentPerPackage: this.maxPerPackage, maxQueuedPerPackage: this.maxQueued };
  }

  async run<T>(packageId: string, signal: AbortSignal | undefined, task: (queued: boolean) => Promise<T>, full: (message: string) => T): Promise<T> {
    signal?.throwIfAborted();
    const current = this.active.get(packageId) ?? 0;
    if (current >= this.maxPerPackage) {
      const queue = this.queues.get(packageId) ?? new Set<() => void>();
      if (queue.size >= this.maxQueued) return full("Driver queue is full for package " + packageId);
      await new Promise<void>((resolveWait, rejectWait) => {
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolveWait();
        };
        const onAbort = () => {
          queue.delete(wake);
          if (!queue.size) this.queues.delete(packageId);
          rejectWait(signal?.reason);
        };
        queue.add(wake);
        this.queues.set(packageId, queue);
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
      });
    } else {
      this.active.set(packageId, current + 1);
    }

    try {
      if (signal) checkDeadline(signal);
      return await task(current >= this.maxPerPackage);
    } finally {
      const q = this.queues.get(packageId);
      const next = q?.values().next().value;
      if (q && next) {
        q.delete(next);
        if (!q.size) this.queues.delete(packageId);
        next();
      } else {
        const rem = (this.active.get(packageId) ?? 1) - 1;
        if (rem <= 0) this.active.delete(packageId);
        else this.active.set(packageId, rem);
      }
    }
  }
}

interface CachedOutcomeEntry {
  expiresAt: number;
  payload: Buffer;
  bytes: number;
}

type FailedStep = { kind: "failed"; errorKind: DriverErrorKind; error: string; jobHandle?: string | number; output?: unknown };

function inferStepDependencies(
  step: Binding<"pipeline">["steps"][number],
  priorWaves: ReadonlyMap<string, number>,
): Set<string> {
  const deps = new Set<string>();
  for (const explicit of step.dependsOn ?? []) {
    if (priorWaves.has(explicit)) deps.add(explicit);
  }
  const matchStepId = (ref: string) => {
    const trimmed = ref.trim();
    if (!trimmed.startsWith("steps.")) return;
    const parts = trimmed.split(".");
    // Explicit .output references and skipped dotted IDs can resolve to different prefixes.
    let id = parts[1];
    for (let i = 1; i < parts.length; i++) {
      if (i > 1) id += "." + parts[i];
      if (priorWaves.has(id)) deps.add(id);
    }
  };
  if (step.when?.path) matchStepId(step.when.path);
  const scanTemplate = (node: unknown): void => {
    if (typeof node === "string") {
      for (const m of node.matchAll(/\{\{\??\s*([A-Za-z0-9_.-]+)/g)) matchStepId(m[1]);
      return;
    }
    if (Array.isArray(node)) { node.forEach(scanTemplate); return; }
    if (node && typeof node === "object") {
      const rec = node as Record<string, unknown>;
      if (typeof rec.$ec === "string") matchStepId(rec.$ec);
      if (typeof rec.$ecOptional === "string") matchStepId(rec.$ecOptional);
      if (typeof rec.$ecSpread === "string") matchStepId(rec.$ecSpread);
      for (const val of Object.values(rec)) scanTemplate(val);
    }
  };
  scanTemplate(step.argsTemplate);
  return deps;
}

export interface DriverDispatcherOptions {
  maxConcurrentPerPackage?: number;
  maxQueuedPerPackage?: number;
  maxResultCacheEntries?: number;
  maxResultCacheBytes?: number;
}

export interface DriverLoad {
  active: number;
  queued: number;
  maxConcurrentPerPackage: number;
  maxQueuedPerPackage: number;
}

export class DriverDispatcher {
  private readonly exec = new ExecDriver();
  private readonly net = new HttpWsDriver();
  private readonly cdp = new CdpDriver();
  private readonly os = new OsAutomationDriver();
  private readonly mcp = new McpClientDriver();
  private readonly acp = new AcpClientDriver();
  private readonly jsonl = new JsonlProcessDriver();
  private readonly pty = new PtyTerminalDriver();
  private readonly script = new ScriptHookDriver();
  private readonly sqlite = new SqliteDriver();
  private readonly plist = new PlistDriver();
  private readonly hook: L4HookDriver;
  private readonly sessionPool = new DriverSessionManager();
  private readonly bulkhead: PackageConcurrencyLimiter;
  private readonly resultCache = new Map<string, CachedOutcomeEntry>();
  private readonly jobReads = new JobReads();
  private cacheGeneration = 0;
  private readonly cachePoolIds = new WeakMap<DriverSessionManager, string>();
  private readonly maxCacheEntries: number;
  private readonly maxCacheBytes: number;
  private cacheBytes = 0;
  private expiry?: { at: number; timer: NodeJS.Timeout };
  private readonly stop = new AbortController();
  private executing = 0;
  private onIdle?: () => void;
  private closing?: Promise<void>;

  constructor(readonly plugins = new L4PluginRegistry(), options: DriverDispatcherOptions = {}) {
    this.hook = new L4HookDriver(plugins);
    this.bulkhead = new PackageConcurrencyLimiter(options.maxConcurrentPerPackage, options.maxQueuedPerPackage);
    this.maxCacheBytes = options.maxResultCacheBytes ?? 32 * 1024 * 1024;
    if (!Number.isSafeInteger(this.maxCacheBytes) || this.maxCacheBytes < 0) {
      throw new RangeError("maxResultCacheBytes must be a nonnegative integer");
    }
    this.maxCacheEntries = options.maxResultCacheEntries ?? 256;
    if (!Number.isSafeInteger(this.maxCacheEntries) || this.maxCacheEntries < 0) {
      throw new RangeError("maxResultCacheEntries must be a nonnegative integer");
    }
  }

  clearResultCache(): void {
    this.cancelExpiry();
    this.resultCache.clear();
    this.cacheBytes = 0;
    this.cacheGeneration++;
  }

  getResultCacheStats() {
    this.expireCachedOutcomes();
    return { entries: this.resultCache.size, bytes: this.cacheBytes, maxEntries: this.maxCacheEntries, maxBytes: this.maxCacheBytes };
  }

  getLoad(): DriverLoad { return this.bulkhead.load(); }

  async observeJob(pkg: ConnectPackage, monitor: DriverJobMonitor, recovery: JobObservationContext = {},
    ctx: DriverExecutionContext = {}, schedule: number | { notBefore: number; afterQueue: () => number } = monitor.proof.notBefore, includeOutput = true): Promise<JobObservation> {
    const cap = pkg.capabilities.find(c => c.id === monitor.capabilityId);
    if (pkg.id !== monitor.packageId || !cap || cap.binding.type !== "http" || !cap.binding.job || monitorRevision(pkg, cap) !== monitor.capabilityRevision) {
      throw new JobObservationError(412, "The registered capability no longer matches the accepted job");
    }
    const request = prepareJobObservation(cap.binding, cap.inputSchema, monitor.proof, monitor.handle, recovery);
    const signal = interruptWith(deadline(ctx), this.stop.signal);
    checkDeadline(signal); this.executing++;
    try {
      const admit = async (queued: boolean, current: AbortSignal) => {
        if (ctx.beforeDriverStart) await untilAborted(Promise.resolve(ctx.beforeDriverStart({ packageId: pkg.id, capabilityId: cap.id,
          safetyLevel: "read-only", queued, signal: current })), current);
        checkDeadline(current);
      };
      const key = monitor.capabilityRevision + "/" + monitor.proof.nonce + "/" + monitor.proof.requestDigest;
      const earliest = Math.max(typeof schedule === "number" ? schedule : schedule.notBefore, monitor.proof.notBefore);
      return await this.jobReads.read(key, ctx.timeoutMs ?? DEFAULT_TIMEOUT, earliest, signal, includeOutput, () => admit(false, signal), async shared => {
        const io = interruptWith(deadline({ timeoutMs: ctx.timeoutMs }), shared);
        return this.bulkhead.run<JobObservation>(pkg.id, io, async queued => {
          await admit(queued, io);
          const due = queued && typeof schedule !== "number" ? Math.max(earliest, schedule.afterQueue()) : earliest;
          return this.jobReads.deferred(key, due) ?? readPreparedJob(request, io);
        }, error => ({ state: "unavailable", observedAt: new Date().toISOString(), error }));
      });
    } finally { if (--this.executing === 0) this.onIdle?.(); }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const idle = this.executing ? new Promise<void>(resolve => { this.onIdle = resolve; }) : Promise.resolve();
    this.closing = Promise.all([idle, this.jobReads.close(), Promise.resolve().then(() => this.sessionPool.close())]).then(() => undefined);
    this.stop.abort(new Error("Driver dispatcher is closed"));
    this.clearResultCache();
    return this.closing;
  }

  async executeCapability(pkg: ConnectPackage, capabilityId: string, args: unknown = {},
    ctx: DriverExecutionContext = {}): Promise<DriverExecutionResult> {
    const start = performance.now();
    if (this.stop.signal.aborted) return { ok: false, output: null, errorKind: "cancelled", error: "Driver dispatcher is closed", durationMs: 0 };
    this.executing++;
    try {
      let cap = pkg.capabilities.find(c => c.id === capabilityId);
      if (!cap) throw new Error("Unknown capability: " + capabilityId);
      let jobs: DriverJobReference[] | undefined;
      let monitorWarning = false;
      const context = { ...ctx, signal: interruptWith(deadline(ctx), this.stop.signal), sessionPool: ctx.dryRun ? undefined : ctx.sessionPool,
        onJobAccepted: (job: DriverJobReference) => { (jobs ??= []).push(job); return ctx.onJobAccepted?.(job); },
        onJobMonitor: ctx.onJobMonitor && (async (monitor: DriverJobMonitor) => {
          try {
            const listener = await ctx.onJobMonitor!(monitor);
            if (listener) return async (value: JobObservation) => { try { await listener(value); } catch { monitorWarning = true; } };
          } catch { monitorWarning = true; }
        }),
      };
      if (cap.binding.type === "pipeline") {
        // Validate the entire graph before invoking any step, even for direct library callers.
        const packages = resolvePipelinePackages(pkg, capabilityId, context.resolvePackage);
        pkg = packages.get(pkg.id)!;
        context.resolvePackage = id => packages.get(id);
        cap = pkg.capabilities.find(c => c.id === capabilityId)!;
      }
      const result = await this.dispatch(pkg, cap, args, context);
      return { ...result, ...(jobs && { jobs }), ...(monitorWarning ? { jobMonitorWarning: "A job observation could not be recorded" } : {}),
        durationMs: performance.now() - start, dryRun: ctx.dryRun || undefined };
    } catch (error) {
      return { ok: false, output: null, errorKind: "driver_error", error: errorMessage(error), durationMs: performance.now() - start,
        dryRun: ctx.dryRun || undefined, evidenceUsed: undefined };
    } finally { if (--this.executing === 0) this.onIdle?.(); }
  }

  private resultCacheKey(pkg: ConnectPackage, cap: Capability, input: Inputs, context: DriverExecutionContext): string {
    const pool = context.sessionPool ?? (pkg.sessionStrategy === "daemon-pooled" ? this.sessionPool : undefined);
    let poolId = pool && this.cachePoolIds.get(pool);
    if (pool && !poolId) {
      poolId = randomUUID();
      this.cachePoolIds.set(pool, poolId);
    }
    return JSON.stringify([
      pkg.id, pkg.sessionStrategy, fingerprintResolvedCapability(cap, pkg, context.resolvePackage), sha256Hex(canonicalJson(input)),
      resolve(context.cwd ?? "."), context.axProbeBinaryPath ?? process.env.EC_AX_PROBE_PATH,
      context.visionOcrBinaryPath ?? process.env.EC_VISION_OCR_PATH, context.timeoutMs, poolId,
    ]);
  }

  private cancelExpiry(): void {
    if (this.expiry) clearTimeout(this.expiry.timer);
    this.expiry = undefined;
  }

  private scheduleExpiry(at: number): void {
    if (this.expiry && this.expiry.at <= at) return;
    this.cancelExpiry();
    const timer = setTimeout(() => {
      this.expiry = undefined;
      this.expireCachedOutcomes();
    }, Math.min(2_147_483_647, Math.max(1, Math.ceil(at - performance.now())))).unref();
    this.expiry = { at, timer };
  }

  private expireCachedOutcomes(): void {
    const now = performance.now();
    if (this.expiry && this.expiry.at > now) return;
    this.cancelExpiry();
    let next = Infinity;
    for (const [key, entry] of this.resultCache) {
      if (entry.expiresAt <= now) this.dropCachedOutcome(key);
      else next = Math.min(next, entry.expiresAt);
    }
    if (Number.isFinite(next)) this.scheduleExpiry(next);
  }

  private dropCachedOutcome(key: string): void {
    const entry = this.resultCache.get(key);
    if (entry) {
      this.cacheBytes -= entry.bytes;
      this.resultCache.delete(key);
      if (!this.resultCache.size) this.cancelExpiry();
    }
  }

  private lookupCachedOutcome(key: string): (DriverOutcome & { evidenceUsed?: Evidence[]; cacheHit: true }) | undefined {
    this.expireCachedOutcomes();
    const hit = this.resultCache.get(key);
    if (!hit) return undefined;
    this.resultCache.delete(key);
    this.resultCache.set(key, hit);
    // V8 can deserialize typed arrays as views into the retained bytes. Isolate every caller.
    return { ...structuredClone(deserialize(hit.payload)), cacheHit: true };
  }

  private storeCachedOutcome(generation: number, key: string, ttlMs: number, outcome: DriverOutcome & { evidenceUsed?: Evidence[] }): void {
    if (generation !== this.cacheGeneration || !outcome.ok) return;
    try {
      const payload = serialize(outcome);
      const bytes = payload.byteLength + Buffer.byteLength(key);
      this.expireCachedOutcomes();
      this.dropCachedOutcome(key);
      if (bytes > this.maxCacheBytes) return;
      while (this.resultCache.size >= this.maxCacheEntries || this.cacheBytes + bytes > this.maxCacheBytes) {
        this.dropCachedOutcome(this.resultCache.keys().next().value!);
      }
      const expiresAt = performance.now() + ttlMs;
      this.resultCache.set(key, { expiresAt, payload, bytes });
      this.cacheBytes += bytes;
      this.scheduleExpiry(expiresAt);
    } catch { /* Non-cloneable output is skipped safely. */ }
  }

  private async dispatch(pkg: ConnectPackage, cap: Capability, args: unknown, context: DriverExecutionContext,
    unresolved: readonly string[] = [], jobSteps: string[] = []): Promise<DriverOutcome & { evidenceUsed?: Evidence[]; cacheHit?: boolean }> {
    const binding = cap.binding;
    let mayHaveWritten = false;
    try {
      const input = unresolved.length ? args as Inputs : validateCapabilityInput(cap, args);
      const canCache = this.maxCacheEntries > 0 && this.maxCacheBytes > 0 && !context.dryRun && !context.bypassCache && !context.signal?.aborted;
      const ttlMs = canCache && !unresolved.length && cap.safetyLevel === "read-only"
        ? (cap.cacheTtlMs ?? 0) : 0;
      const generation = this.cacheGeneration;
      const cacheKey = ttlMs > 0 ? this.resultCacheKey(pkg, cap, input, context) : undefined;
      if (cacheKey) {
        const cached = this.lookupCachedOutcome(cacheKey);
        if (cached) {
          if (context.signal) checkDeadline(context.signal);
          return cached;
        }
      }

      if (binding.type === "pipeline") {
        const pipeOut = await this.pipeline(pkg, cap, binding, input, context, unresolved, jobSteps);
        if (cacheKey) this.storeCachedOutcome(generation, cacheKey, ttlMs, pipeOut);
        return pipeOut;
      }

      if (!context.dryRun && !context.sessionPool && pkg.sessionStrategy === "daemon-pooled") {
        context = { ...context, sessionPool: this.sessionPool };
      }

      const runLeaf = async (queued = false): Promise<DriverOutcome> => {
        if (context.signal) checkDeadline(context.signal);
        let sessionContext = context;
        const beforeStart = context.beforeDriverStart;
        if (beforeStart) {
          const admit = async (sessionStage: "connect" | "request" | undefined, waited: boolean, signal: AbortSignal) => {
            checkDeadline(signal);
            try {
              const check = beforeStart({ packageId: pkg.id, capabilityId: cap.id, safetyLevel: cap.safetyLevel,
                queued: queued || waited, sessionStage, signal });
              if (check) await untilAborted(check, signal);
            } catch (error) {
              checkDeadline(signal);
              throw new DriverAdmissionError(errorMessage(error));
            }
            checkDeadline(signal);
          };
          if (!context.dryRun && ["ws", "cdp", "mcp-client", "acp-client"].includes(binding.type)) {
            sessionContext = { ...context, sessionAdmission: admit };
          } else await admit(undefined, false, context.signal ?? deadline(context));
        }
        mayHaveWritten = !context.dryRun && cap.safetyLevel !== "read-only";
        switch (binding.type) {
          case "exec": return this.exec.execute(binding, input, context, cap.inputSchema);
          case "http": return this.net.execute(binding, input, context, cap.inputSchema,
            handle => context.onJobAccepted?.({ packageId: pkg.id, capabilityId: cap.id, steps: jobSteps, handle }),
            context.onJobMonitor && ((proof, handle) => context.onJobMonitor!({ packageId: pkg.id, capabilityId: cap.id, steps: jobSteps,
              ...(handle !== undefined && { handle }), capabilityRevision: monitorRevision(pkg, cap), proof })));
          case "ws": return this.net.execute(binding, input, sessionContext, cap.inputSchema);
          case "cdp": return this.cdp.execute(binding, input, sessionContext);
          case "applescript":
          case "os-ax": return this.os.execute(binding, input, context, cap.inputSchema);
          case "mcp-client": return this.mcp.execute(binding, input, sessionContext);
          case "acp-client": return this.acp.execute(binding, input, sessionContext);
          case "jsonl": return this.jsonl.execute(binding, input, context);
          case "pty": return this.pty.execute(binding, input, context);
          case "script": return this.script.execute(binding, input, context);
          case "sqlite":
            if (cap.safetyLevel === "read-only" && binding.mode === "read-write") {
              throw new Error("Read-only capabilities cannot open SQLite in read-write mode");
            }
            return this.sqlite.execute(binding, input, context, cap.inputSchema);
          case "plist":
            if (cap.safetyLevel === "read-only" && (binding.mode === "read-write" || binding.operation === "set" || binding.operation === "delete")) {
              return { ok: false, output: null, errorKind: "permission_denied", error: "Read-only capabilities cannot use a write-enabled plist binding" };
            }
            return this.plist.execute(binding, input, context);
          case "l4-hook": return this.hook.execute(binding, input, context, cap);
          default: throw new Error("Unknown driver type");
        }
      };

      let outcome = context.dryRun
        ? await runLeaf()
        : await this.bulkhead.run<DriverOutcome>(pkg.id, context.signal, runLeaf, error => ({ ok: false, errorKind: "queue_full", output: null, error }));

      if (!context.dryRun && cap.responseProjection) {
        outcome = applyResponseProjection(outcome, cap);
      }
      const enriched = { ...outcome, evidenceUsed: outcome.ok && !context.dryRun ? cap.evidence : undefined };
      if (cacheKey) this.storeCachedOutcome(generation, cacheKey, ttlMs, enriched);
      return enriched;
    } catch (error) {
      if (error instanceof DriverAdmissionError) return { ok: false, output: null, errorKind: "admission_rejected", error: error.message };
      if (context.signal?.aborted) {
        return { ok: false, output: null, errorKind: abortKind(context.signal), error: errorMessage(context.signal.reason), evidenceUsed: undefined };
      }
      if (error instanceof DOMException && error.name === "TimeoutError") return { ok: false, output: null, errorKind: "timeout", error: error.message };
      if (unresolved.length && binding.type !== "pipeline") {
        return { ok: true, output: { driver: binding.type, deferred: true, unresolved, message: errorMessage(error) } };
      }
      if (error instanceof DriverSessionCapacityError) return { ok: false, output: null, errorKind: "queue_full", error: error.message };
      return { ok: false, output: null, errorKind: "validation_error", error: errorMessage(error), evidenceUsed: undefined };
    } finally {
      // Separate packages can share a database, service or working directory. A failed driver can
      // also have changed its target. Drop earlier and in-flight reads once a write settles.
      if (mayHaveWritten) this.clearResultCache();
    }
  }

  private async executeSingleStep(
    pkg: ConnectPackage,
    step: Binding<"pipeline">["steps"][number],
    input: Inputs,
    stepsSnapshot: Readonly<Inputs>,
    context: DriverExecutionContext,
    inherited: readonly string[],
    marker: (ref: string) => string,
    previewFor: (unresolved: Set<string>) => PipelinePreview | undefined,
    jobSteps: string[],
  ): Promise<
    | { kind: "completed"; output: unknown; evidenceUsed: Evidence[] }
    | { kind: "skipped"; recovered?: { id: string; error: string; policy: "skip" } }
    | { kind: "fallback"; output: unknown; recovered: { id: string; error: string; policy: "fallback" } }
    | FailedStep
  > {
    let failure: string;
    let errorKind: DriverErrorKind = "driver_error";
    try {
      if (context.signal) checkDeadline(context.signal);
      const unresolved = new Set<string>();
      if (step.when) {
        const decision = evaluatePipelineCondition(step.when, input, stepsSnapshot, previewFor(unresolved));
        if (decision === "skipped") return { kind: "skipped" };
        if (decision === "deferred") unresolved.add(step.when.path);
      }
      const args = resolvePipelineStepArgs(step.argsTemplate, input, stepsSnapshot, previewFor(unresolved));
      if (inherited.length) {
        const rendered = JSON.stringify(args);
        for (const reference of inherited) if (rendered.includes(marker(reference))) unresolved.add(reference);
      }
      const targetPackage = step.packageId === undefined || step.packageId === pkg.id ? pkg : context.resolvePackage?.(step.packageId);
      if (!targetPackage) throw new Error("Missing pipeline package: " + step.packageId);
      const target = targetPackage.capabilities.find(item => item.id === step.capabilityId)!;
      await Promise.resolve();
      if (context.signal) checkDeadline(context.signal);
      const maxAttempts = !context.dryRun && step.retry && target.safetyLevel === "read-only" ? step.retry.maxAttempts : 1;
      const backoffMs = step.retry?.backoffMs ?? 150;
      let result!: DriverOutcome & { evidenceUsed?: Evidence[] };
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (context.signal) checkDeadline(context.signal);
        result = await this.dispatch(targetPackage, target, args, context, [...unresolved], jobSteps);
        if (result.errorKind === "job_unknown") {
          return { kind: "failed", errorKind: "job_unknown", error: result.error ?? "Unknown job outcome",
            jobHandle: result.jobHandle, output: result.output };
        }
        if (result.errorKind === "admission_rejected") return { kind: "failed", errorKind: result.errorKind, error: result.error ?? "Driver admission rejected" };
        if (result.ok || attempt === maxAttempts || context.signal?.aborted) break;
        if (backoffMs > 0) await delay(backoffMs, undefined, { signal: context.signal });
      }
      if (result.ok) {
        return { kind: "completed", output: result.output, evidenceUsed: result.evidenceUsed ?? [] };
      }
      failure = result.error ?? "Capability failed";
      errorKind = result.errorKind ?? "driver_error";
    } catch (error) {
      failure = errorMessage(error);
    }
    if (context.signal?.aborted) return { kind: "failed", errorKind: abortKind(context.signal), error: errorMessage(context.signal.reason) };
    if (deadlineElapsed(context.signal)) return { kind: "failed", errorKind: "timeout", error: "The pipeline exceeded its deadline" };
    if (step.onError === "skip") {
      return { kind: "skipped", recovered: { id: step.id, error: failure, policy: "skip" } };
    }
    if (step.onError === "fallback") {
      return { kind: "fallback", output: step.fallbackValue ?? null, recovered: { id: step.id, error: failure, policy: "fallback" } };
    }
    return { kind: "failed", errorKind, error: failure };
  }

  private buildExecutionWaves(pkg: ConnectPackage, binding: Binding<"pipeline">, context: DriverExecutionContext): number[][] {
    if (!binding.parallel || binding.steps.length <= 1) {
      return binding.steps.map((_, index) => [index]);
    }
    const waves: number[][] = [];
    const priorWaves = new Map<string, number>();
    let lastBarrier = -1;

    for (const [index, step] of binding.steps.entries()) {
      const targetPkg = step.packageId === undefined || step.packageId === pkg.id ? pkg : context.resolvePackage?.(step.packageId);
      const targetCap = targetPkg?.capabilities.find(c => c.id === step.capabilityId);
      let wave: number;
      if (targetCap?.safetyLevel === "read-only") {
        wave = lastBarrier + 1;
        for (const dep of inferStepDependencies(step, priorWaves)) wave = Math.max(wave, priorWaves.get(dep)! + 1);
      } else {
        // Every earlier wave must finish before a write, and later steps must wait for it.
        wave = waves.length;
        lastBarrier = wave;
      }
      (waves[wave] ??= []).push(index);
      priorWaves.set(step.id, wave);
    }
    return waves;
  }

  private async pipeline(pkg: ConnectPackage, cap: Capability, binding: Binding<"pipeline">, input: Inputs,
    context: DriverExecutionContext, inherited: readonly string[], jobSteps: string[]): Promise<DriverOutcome & { evidenceUsed?: Evidence[] }> {
    const steps: Inputs = Object.create(null);
    const completedSteps: string[] = [];
    const skippedSteps: string[] = [];
    const recoveredSteps: { id: string; error: string; policy: "skip" | "fallback" }[] = [];
    const evidence = new Map<string, Evidence>();
    const collect = (items: readonly Evidence[]) => {
      for (const item of items) {
        const key = JSON.stringify([item.layer, item.source, item.locator]);
        if (!evidence.has(key)) evidence.set(key, item);
      }
    };
    if (!context.dryRun) collect(cap.evidence);
    let lastOutputIndex = -1;
    const marker = (reference: string) => "EC_PREVIEW(" + reference + ")";
    const previewFor = (unresolved: Set<string>): PipelinePreview | undefined => {
      if (!context.dryRun) return;
      const markers = new Set(inherited.map(marker));
      return {
        stepOutput(reference) {
          unresolved.add(reference);
          const value = marker(reference);
          markers.add(value);
          return value;
        },
        isPlaceholder(value) { return typeof value === "string" && markers.has(value); },
      };
    };

    for (const wave of this.buildExecutionWaves(pkg, binding, context)) {
      const stop = wave.length > 1 ? new AbortController() : undefined;
      const waveContext = stop ? { ...context, signal: context.signal ? interruptWith(context.signal, stop.signal) : stop.signal } : context;
      let failedStep: string | undefined;
      const run = async (index: number) => {
        const step = binding.steps[index];
        let visible = steps;
        if (index < lastOutputIndex) {
          visible = Object.create(null) as Inputs;
          for (let i = 0; i < index; i++) {
            const id = binding.steps[i].id;
            if (Object.hasOwn(steps, id)) visible[id] = steps[id];
          }
        }
        const result = await this.executeSingleStep(pkg, step, input, visible, waveContext, inherited, marker, previewFor, [...jobSteps, step.id]);
        if (result.kind === "failed" && failedStep === undefined) {
          failedStep = step.id;
          stop?.abort(new Error(result.error));
        }
        return { index, id: step.id, result };
      };
      const outcomes = wave.length === 1 ? [await run(wave[0])] : await Promise.all(wave.map(run));
      let cause: FailedStep | undefined;
      let blocking: { id: string; failure: FailedStep } | undefined;
      for (const { index, id, result } of outcomes) {
        if (result.kind === "failed") {
          if (id === failedStep) cause = result;
          if (result.errorKind === "job_unknown" && blocking?.failure.errorKind !== "job_unknown") blocking = { id, failure: result };
          if (result.errorKind === "admission_rejected") blocking ??= { id, failure: result };
        } else if (result.kind === "skipped") {
          skippedSteps.push(id);
          if (result.recovered) recoveredSteps.push(result.recovered);
        } else {
          steps[id] = result.output;
          lastOutputIndex = Math.max(lastOutputIndex, index);
          completedSteps.push(id);
          if (result.kind === "completed") collect(result.evidenceUsed);
          else recoveredSteps.push(result.recovered);
        }
      }
      if (cause) {
        return { ok: false, errorKind: blocking?.failure.errorKind ?? cause.errorKind,
          error: "Pipeline failed at step '" + failedStep + "': " + cause.error,
          ...(blocking?.failure.jobHandle !== undefined && { jobHandle: blocking.failure.jobHandle }),
          output: { completedSteps, failedStep, ...(cause.output !== undefined && { failedOutput: cause.output }),
            ...(blocking && blocking.id !== failedStep && { blockingStep: blocking.id, blockingError: blocking.failure.error }),
            ...(skippedSteps.length && { skippedSteps }), ...(recoveredSteps.length && { recoveredSteps }) },
          evidenceUsed: [...evidence.values()] };
      }
    }

    const skipped = skippedSteps.length ? { skippedSteps } : {};
    const recovered = recoveredSteps.length ? { recoveredSteps } : {};
    if (binding.outputTemplate !== undefined) {
      try {
        const projected = resolvePipelineValue(binding.outputTemplate, input, steps, previewFor(new Set()));
        return { ok: true, output: { steps, ...skipped, ...recovered, lastOutput: projected, projected }, evidenceUsed: [...evidence.values()] };
      } catch (error) {
        return { ok: false, errorKind: "validation_error", error: "Pipeline output projection failed: " + errorMessage(error), output: { completedSteps, ...skipped, ...recovered } };
      }
    }
    const lastOutput = lastOutputIndex < 0 ? undefined : steps[binding.steps[lastOutputIndex].id];
    return { ok: true, output: { steps, ...skipped, ...recovered, lastOutput }, evidenceUsed: [...evidence.values()] };
  }
}

export async function executeCapability(pkg: ConnectPackage, capabilityId: string, args: unknown = {},
  ctx: DriverExecutionContext = {}): Promise<DriverExecutionResult> {
  const dispatcher = new DriverDispatcher();
  try { return await dispatcher.executeCapability(pkg, capabilityId, args, ctx); }
  finally { await dispatcher.close(); }
}
