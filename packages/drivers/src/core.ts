import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { errorMessage, type ConnectPackage, type Evidence, type Inputs, type SafetyLevel } from "@everything-connect/ir";

export interface DriverJobReference {
  packageId: string;
  capabilityId: string;
  steps: string[];
  handle: string | number;
}

export interface HttpMonitorProof {
  version: 1;
  nonce: string;
  requestDigest: string;
  method: "GET" | "POST";
  address: "template" | "response-header";
  authorization: boolean;
  notBefore: number;
}
export interface DriverJobMonitor {
  packageId: string;
  capabilityId: string;
  steps: string[];
  handle?: string | number;
  capabilityRevision: string;
  proof: HttpMonitorProof;
}
export type JobObservation =
  | { state: "completed"; observedAt: string; output: unknown }
  | { state: "failed"; observedAt: string; error: string }
  | { state: "pending" | "deferred"; observedAt: string; nextCheckAt: number }
  | { state: "unavailable"; observedAt: string; error: string; httpStatus?: number; nextCheckAt?: number };
export interface JobObservationContext { args?: Inputs; statusUrl?: string }
export type JobObservationListener = (observation: JobObservation) => unknown;
export class JobObservationError extends Error {
  constructor(readonly status: 400 | 409 | 412, message: string) { super(message); }
}

type SessionAdmissionStage = "connect" | "request";

export interface DriverExecutionContext {
  dryRun?: boolean;
  cwd?: string;
  axProbeBinaryPath?: string;
  visionOcrBinaryPath?: string;
  sessionPool?: DriverSessionManager;
  timeoutMs?: number;
  signal?: AbortSignal;
  resolvePackage?: (packageId: string) => ConnectPackage | undefined;
  bypassCache?: boolean;
  /** Async receipts settle before status polling starts. */
  onJobAccepted?: (job: DriverJobReference) => unknown;
  onJobMonitor?: (monitor: DriverJobMonitor) => JobObservationListener | void | Promise<JobObservationListener | void>;
  /** Session transports also check before setup and immediately before sending each request. */
  beforeDriverStart?: (entry: { packageId: string; capabilityId: string; safetyLevel: SafetyLevel; queued: boolean;
    sessionStage?: SessionAdmissionStage; signal: AbortSignal }) => void | Promise<void>;
  /** @internal Per-leaf admission after session queueing, discovery or connection setup. */
  sessionAdmission?: (stage: SessionAdmissionStage, queued: boolean, signal: AbortSignal) => Promise<void>;
}

export type DriverErrorKind =
  | "validation_error"
  | "timeout"
  | "cancelled"
  | "permission_denied"
  | "spawn_error"
  | "exit_nonzero"
  | "output_limit"
  | "queue_full"
  | "admission_rejected"
  | "malformed_output"
  | "http_error"
  | "job_failed"
  | "job_unknown"
  | "target_unreachable"
  | "driver_error";

export interface DriverExecutionResult {
  ok: boolean;
  output: unknown;
  rawText?: string;
  exitCode?: number;
  errorKind?: DriverErrorKind;
  jobHandle?: string | number;
  jobs?: DriverJobReference[];
  jobMonitorWarning?: string;
  durationMs: number;
  dryRun?: boolean;
  cacheHit?: boolean;
  evidenceUsed?: Evidence[];
  error?: string;
}
export type DriverOutcome = Omit<DriverExecutionResult, "durationMs" | "evidenceUsed" | "dryRun">;
export const DEFAULT_TIMEOUT = 30_000;
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const deadlines = new WeakMap<AbortSignal, number>();

export function deadline(ctx: DriverExecutionContext, fallback = DEFAULT_TIMEOUT): AbortSignal {
  const timeout = ctx.timeoutMs ?? fallback;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error("Invalid timeoutMs");
  const expires = performance.now() + timeout;
  if (ctx.signal && (ctx.signal.aborted || (deadlines.get(ctx.signal) ?? Infinity) <= expires)) return ctx.signal;
  const timer = AbortSignal.timeout(timeout);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timer]) : timer;
  deadlines.set(signal, expires);
  return signal;
}

export function deadlineElapsed(signal?: AbortSignal): boolean {
  const end = signal && deadlines.get(signal);
  return end !== undefined && performance.now() >= end;
}

/** Synchronous native work can outlast its timer before Node delivers the abort event. */
export function checkDeadline(signal: AbortSignal): void {
  signal.throwIfAborted();
  if (deadlineElapsed(signal)) {
    throw new DOMException("The operation exceeded its deadline", "TimeoutError");
  }
}

export const abortKind = (signal: AbortSignal): "timeout" | "cancelled" =>
  signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled";

export function interruptWith(signal: AbortSignal, stop: AbortSignal): AbortSignal {
  const combined = AbortSignal.any([signal, stop]);
  const expires = Math.min(deadlines.get(signal) ?? Infinity, deadlines.get(stop) ?? Infinity);
  if (Number.isFinite(expires)) deadlines.set(combined, expires);
  return combined;
}

export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    work.then(value => { signal.removeEventListener("abort", abort); resolve(value); },
      error => { signal.removeEventListener("abort", abort); reject(error); });
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export function parseOutput(text: string): unknown {
  try { return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text); } catch { return text; }
}

const secretTokenPattern = /(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi;
export function redactDiagnostic(text: string, maxChars = 2000): string {
  return text.replace(secretTokenPattern, "$1[REDACTED]").trim().slice(0, maxChars);
}

export function killProcessGroupSafe(target: number | ChildProcess | undefined, sig: NodeJS.Signals = "SIGKILL"): void {
  const child = typeof target === "object" ? target : undefined;
  const pid = typeof target === "number" ? target : child?.pid;
  if (!pid || pid <= 1) return;
  const signalLeader = () => {
    try {
      if (!child) process.kill(pid, sig);
      else if (child.exitCode === null && child.signalCode === null) child.kill(sig);
    } catch { /* Already exited. */ }
  };
  if (process.platform === "win32") {
    if (child && (child.exitCode !== null || child.signalCode !== null)) return;
    try {
      const killer = spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        stdio: "ignore",
        windowsHide: true,
      });
      // Give taskkill a live root from which to enumerate descendants.
      killer.once("error", signalLeader);
      killer.once("exit", code => { if (code !== 0 && child) signalLeader(); });
      killer.unref();
    } catch { signalLeader(); }
    return;
  }
  try { process.kill(-pid, sig); } catch { signalLeader(); }
}

type ProcessEncoding = "utf-8" | "utf-16le" | "utf-16be";

function decodeProcessOutput(chunks: Buffer[], size: number, selected?: ProcessEncoding) {
  const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
  const mark = bytes.length >= 2 ? bytes.readUInt16BE(0) : 0;
  let indicated: ProcessEncoding | undefined;
  if (mark === 0xfffe) indicated = "utf-16le";
  else if (mark === 0xfeff) indicated = "utf-16be";
  else if (mark === 0xefbb && bytes[2] === 0xbf) indicated = "utf-8";
  const encoding = indicated ?? selected ?? "utf-8";
  // Preserve the marker in rawText. A declared encoding must agree with the one on the wire.
  try { return { text: new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes),
    valid: !selected || !indicated || selected === indicated }; }
  catch { return { text: new TextDecoder(encoding, { ignoreBOM: true }).decode(bytes), valid: false }; }
}

export function runFile(binary: string, args: readonly string[], options: DriverExecutionContext & {
  env?: NodeJS.ProcessEnv; maxBuffer?: number; includeStderr?: boolean; stdin?: string; stdoutEncoding?: ProcessEncoding; strictStdout?: boolean;
} = {}): Promise<DriverOutcome> {
  const signal = deadline(options);
  signal.throwIfAborted();

  const maxBytes = options.maxBuffer ?? MAX_OUTPUT_BYTES;
  const useProcessGroup = process.platform !== "win32";

  return new Promise(resolve => {
    let stdinError: string | undefined;
    let overflowError: string | undefined;
    let spawnErr: Error | undefined;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;

    const child = spawn(binary, [...args], {
      shell: false,
      cwd: options.cwd,
      env: options.env,
      detached: useProcessGroup,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stopping = false;
    const terminate = () => {
      if (stopping) return;
      stopping = true;
      killProcessGroupSafe(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const finish = (outcome: DriverOutcome) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    // The close handler retains the output and the abort reason after the child has relinquished its handles.
    const onAbort = terminate;
    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes + chunk.length > maxBytes) {
        overflowError = `Subprocess output exceeded ${maxBytes} bytes`;
        terminate();
        return;
      }
      outChunks.push(chunk);
      outBytes += chunk.length;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const limit = options.includeStderr ? maxBytes : Math.min(maxBytes, 64 * 1024);
      if (errBytes + chunk.length <= limit) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      } else if (options.includeStderr) {
        overflowError = `Subprocess stderr exceeded ${maxBytes} bytes`;
        terminate();
      }
    });

    child.once("error", error => {
      spawnErr = error;
    });

    child.once("close", code => {
      const stdout = decodeProcessOutput(outChunks, outBytes, options.stdoutEncoding);
      const stderr = decodeProcessOutput(errChunks, errBytes);
      const rawText = options.includeStderr ? [stdout.text, stderr.text].filter(Boolean).join("\n") : stdout.text;
      const output = stdout.valid && (!options.includeStderr || stderr.valid) ? parseOutput(rawText) : rawText;

      if (overflowError) {
        finish({ ok: false, output, rawText, errorKind: "output_limit", error: overflowError });
        return;
      }
      if (signal.aborted) {
        finish({ ok: false, output, rawText, errorKind: abortKind(signal), error: errorMessage(signal.reason) });
        return;
      }
      if (stdinError) {
        finish({ ok: false, output, rawText, errorKind: "driver_error", error: stdinError });
        return;
      }
      if (spawnErr) {
        finish({ ok: false, output: null, rawText, errorKind: "spawn_error", error: errorMessage(spawnErr) });
        return;
      }
      if (code === 0) {
        if (!stdout.valid && (options.strictStdout || options.stdoutEncoding)) {
          finish({ ok: false, output: null, rawText, exitCode: 0, errorKind: "malformed_output", error: "Invalid text encoding in subprocess output" });
          return;
        }
        finish({ ok: true, output, rawText, exitCode: 0 });
        return;
      }
      const diag = redactDiagnostic(stderr.text) || (code !== null ? `${binary} failed (${code})` : `${binary} failed`);
      const errorKind: DriverErrorKind = /PERMISSION_DENIED|AX_SECURE_FIELD_BLOCKED|SCREEN_CAPTURE_DENIED/i.test(diag)
        ? "permission_denied" : "exit_nonzero";
      finish({ ok: false, output, rawText, exitCode: code ?? undefined, errorKind, error: diag });
    });

    if (options.stdin !== undefined) {
      child.stdin?.on("error", error => { stdinError = "Could not write subprocess input: " + errorMessage(error); });
      child.stdin?.end(options.stdin);
    } else {
      child.stdin?.end();
    }
  });
}

export interface DriverSession {
  close(): void | Promise<void>;
  isAlive(): boolean;
}
interface SessionSlot {
  session?: DriverSession;
  stop: AbortController;
  waiting: Set<() => void>;
  busy: boolean;
}

export class DriverSessionCapacityError extends Error {}
export class DriverAdmissionError extends Error {}

function closeSession(session: DriverSession): Promise<void> {
  return Promise.resolve().then(() => session.close());
}

async function runSession<T extends DriverSession, R>(owner: { session?: DriverSession },
  open: (signal: AbortSignal) => Promise<T>, task: (session: T, signal: AbortSignal, queued: boolean) => Promise<R>,
  signal: AbortSignal, queued: boolean): Promise<R> {
  checkDeadline(signal);
  if (!owner.session) {
    await untilAborted(open(signal).then(session => {
      if (signal.aborted) void closeSession(session).catch(() => undefined);
      else owner.session = session;
    }), signal);
  }
  checkDeadline(signal);
  const session = owner.session as T | undefined;
  if (!session?.isAlive()) throw new Error("Driver session closed before sending the request");
  return untilAborted(task(session, signal, queued), signal);
}

export class DriverSessionManager {
  private readonly entries = new Map<string, SessionSlot>();
  private readonly closing = new Set<Promise<void>>();
  private closed = false;
  constructor(private readonly maxSessions = 64, private readonly maxQueuedPerSession = 256) {
    if (!Number.isSafeInteger(maxSessions) || maxSessions < 1) throw new RangeError("maxSessions must be a positive integer");
    if (!Number.isSafeInteger(maxQueuedPerSession) || maxQueuedPerSession < 0) throw new RangeError("maxQueuedPerSession must be a nonnegative integer");
  }

  async use<T extends DriverSession, R>(key: string, open: (signal: AbortSignal) => Promise<T>,
    task: (session: T, signal: AbortSignal, queued: boolean) => Promise<R>, signal: AbortSignal): Promise<R> {
    checkDeadline(signal);
    if (this.closed) throw new Error("Driver session manager is closed");
    let slot = this.entries.get(key);
    if (!slot) {
      if (this.entries.size >= this.maxSessions) {
        for (const [oldKey, idle] of this.entries) {
          if (!idle.busy && idle.session && !idle.session.isAlive()) this.invalidate(oldKey, idle);
        }
        if (this.entries.size >= this.maxSessions) throw new DriverSessionCapacityError("Driver session limit reached");
      }
      slot = { stop: new AbortController(), waiting: new Set(), busy: false };
      this.entries.set(key, slot);
    }
    const active = slot;
    const callSignal = interruptWith(signal, active.stop.signal);
    const queued = active.busy;
    if (queued) await this.waitForTurn(active, callSignal);
    active.busy = true;
    let entered = false;
    try {
      checkDeadline(callSignal);
      entered = true;
      if (active.session && !active.session.isAlive()) {
        this.dispose(active.session);
        active.session = undefined;
      }
      return await runSession(active, open, task, callSignal, queued);
    } catch (error) {
      if (entered && !(error instanceof DriverAdmissionError)) this.invalidate(key, active);
      throw error;
    } finally {
      const next = active.waiting.values().next().value;
      if (next) next();
      else {
        active.busy = false;
        if (!active.session) this.invalidate(key, active);
      }
    }
  }

  private waitForTurn(slot: SessionSlot, signal: AbortSignal): Promise<void> {
    if (slot.waiting.size >= this.maxQueuedPerSession) throw new DriverSessionCapacityError("Driver session queue is full");
    return new Promise((resolve, reject) => {
      const wake = () => {
        slot.waiting.delete(wake);
        signal.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        slot.waiting.delete(wake);
        reject(slot.stop.signal.aborted ? new Error("Driver session was invalidated; queued request was not sent") : signal.reason);
      };
      slot.waiting.add(wake);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private dispose(session: DriverSession): void {
    const done = untilAborted(closeSession(session), AbortSignal.timeout(2500)).catch(() => undefined);
    this.closing.add(done);
    void done.then(() => this.closing.delete(done));
  }

  private invalidate(key: string, slot: SessionSlot): void {
    if (this.entries.get(key) !== slot) return;
    this.entries.delete(key);
    slot.stop.abort(new Error("Driver session was closed"));
    if (slot.session) this.dispose(slot.session);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const [key, slot] of this.entries) this.invalidate(key, slot);
    await Promise.all(this.closing);
  }
}

export async function withSession<T extends DriverSession, R>(
  ctx: DriverExecutionContext, key: string, open: (signal: AbortSignal) => Promise<T>,
  task: (session: T, signal: AbortSignal) => Promise<R>, signal: AbortSignal,
): Promise<R> {
  const admit = ctx.sessionAdmission;
  const connect = !admit ? open : async (current: AbortSignal) => {
    await admit("connect", false, current);
    checkDeadline(current);
    return open(current);
  };
  const request = !admit ? task : async (session: T, current: AbortSignal, queued: boolean) => {
    await admit("request", queued, current);
    checkDeadline(current);
    return task(session, current);
  };
  if (ctx.sessionPool) return ctx.sessionPool.use(key, connect, request, signal);
  const owner: { session?: DriverSession } = {};
  try { return await runSession(owner, connect, request, signal, false); }
  finally { if (owner.session) await untilAborted(closeSession(owner.session), signal); }
}

export async function responseText(response: Response, limit = MAX_OUTPUT_BYTES): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) throw new Error("Response exceeds " + limit + " bytes");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
