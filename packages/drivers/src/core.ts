import { spawn } from "node:child_process";
import { errorMessage, type ConnectPackage, type Evidence, type SafetyLevel } from "@everything-connect/ir";

export interface DriverJobReference {
  packageId: string;
  capabilityId: string;
  steps: string[];
  handle: string | number;
}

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
  onJobAccepted?: (job: DriverJobReference) => void;
  /** Final check after queue admission and before entering a leaf driver. */
  beforeDriverStart?: (entry: { packageId: string; capabilityId: string; safetyLevel: SafetyLevel; queued: boolean; signal: AbortSignal }) => void | Promise<void>;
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

export const abortKind = (signal: AbortSignal): "timeout" | "cancelled" =>
  signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled";

export function interruptWith(signal: AbortSignal, stop: AbortSignal): AbortSignal {
  const combined = AbortSignal.any([signal, stop]);
  const expires = deadlines.get(signal);
  if (expires !== undefined) deadlines.set(combined, expires);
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
  try { return JSON.parse(text); } catch { return text; }
}

const secretTokenPattern = /(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi;
export function redactDiagnostic(text: string, maxChars = 2000): string {
  return text.replace(secretTokenPattern, "$1[REDACTED]").trim().slice(0, maxChars);
}

export function killProcessGroupSafe(pid: number | undefined, sig: NodeJS.Signals = "SIGKILL"): void {
  if (!pid || pid <= 1) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", () => undefined);
      killer.unref();
    } catch { /* Fall back to direct PID kill below. */ }
    try { process.kill(pid, sig); } catch { /* Already exited. */ }
    return;
  }
  try { process.kill(-pid, sig); return; } catch { /* Fall back to direct PID kill if not group leader. */ }
  try { process.kill(pid, sig); } catch { /* Already exited. */ }
}

export function runFile(binary: string, args: readonly string[], options: DriverExecutionContext & {
  env?: NodeJS.ProcessEnv; maxBuffer?: number; includeStderr?: boolean; stdin?: string;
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

    const terminate = () => {
      killProcessGroupSafe(child.pid, "SIGKILL");
      try { child.kill("SIGKILL"); } catch { /* Ignore */ }
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const finish = (outcome: DriverOutcome) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    const onAbort = () => {
      terminate();
      const stdout = Buffer.concat(outChunks, outBytes).toString("utf8");
      const stderr = Buffer.concat(errChunks, errBytes).toString("utf8");
      const rawText = options.includeStderr ? [stdout, stderr].filter(Boolean).join("\n") : stdout;
      finish({
        ok: false,
        output: parseOutput(rawText),
        rawText,
        errorKind: abortKind(signal),
        error: errorMessage(signal.reason),
      });
    };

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
      const stdout = Buffer.concat(outChunks, outBytes).toString("utf8");
      const stderr = Buffer.concat(errChunks, errBytes).toString("utf8");
      const rawText = options.includeStderr ? [stdout, stderr].filter(Boolean).join("\n") : stdout;
      const output = parseOutput(rawText);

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
        finish({ ok: true, output, rawText, exitCode: 0 });
        return;
      }
      const diag = redactDiagnostic(stderr) || (code !== null ? `${binary} failed (${code})` : `${binary} failed`);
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
  ready: Promise<DriverSession>;
  tail: Promise<void>;
}

export class DriverSessionManager {
  private readonly entries = new Map<string, SessionSlot>();
  private closed = false;
  constructor(private readonly maxSessions = 64) {}

  async use<T extends DriverSession, R>(key: string, open: () => Promise<T>,
    task: (session: T) => Promise<R>, signal: AbortSignal): Promise<R> {
    signal.throwIfAborted();
    if (this.closed) throw new Error("Driver session manager is closed");
    let slot = this.entries.get(key);
    if (!slot) {
      if (this.entries.size >= this.maxSessions) throw new Error("Driver session limit reached");
      slot = { ready: Promise.resolve().then(open), tail: Promise.resolve() };
      void slot.ready.catch(() => undefined);
      this.entries.set(key, slot);
    }
    const activeSlot = slot;
    const run = slot.tail.then(async () => {
      signal.throwIfAborted();
      if (this.entries.get(key) !== activeSlot) throw new Error("Driver session was invalidated; request was not sent");
      try {
        const session = await activeSlot.ready as T;
        signal.throwIfAborted();
        if (!session.isAlive()) throw new Error("Driver session closed; request was not sent");
        return await task(session);
      } catch (error) {
        if (this.entries.get(key) === activeSlot) {
          this.entries.delete(key);
          await this.dispose(activeSlot);
        }
        throw error;
      }
    });
    slot.tail = run.then(() => undefined, () => undefined);
    return untilAborted(run, signal);
  }

  private async dispose(slot: SessionSlot): Promise<void> {
    try { await (await slot.ready).close(); } catch { /* Close best-effort, never replay work. */ }
  }

  async close(): Promise<void> {
    this.closed = true;
    const slots = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(slots.map(slot => this.dispose(slot)));
  }
}

export async function withSession<T extends DriverSession, R>(
  ctx: DriverExecutionContext, key: string, open: () => Promise<T>,
  task: (session: T) => Promise<R>, signal: AbortSignal,
): Promise<R> {
  if (ctx.sessionPool) return ctx.sessionPool.use(key, open, task, signal);
  signal.throwIfAborted();
  const session = await open();
  try {
    signal.throwIfAborted();
    return await task(session);
  } finally { await session.close(); }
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
