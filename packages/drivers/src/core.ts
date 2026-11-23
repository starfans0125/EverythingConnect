import { execFile } from "node:child_process";
import { errorMessage, type ConnectPackage, type Evidence } from "@everything-connect/ir";

export interface DriverExecutionContext {
  dryRun?: boolean;
  cwd?: string;
  axProbeBinaryPath?: string;
  sessionPool?: DriverSessionManager;
  timeoutMs?: number;
  signal?: AbortSignal;
  resolvePackage?: (packageId: string) => ConnectPackage | undefined;
}

export interface DriverExecutionResult {
  ok: boolean;
  output: unknown;
  rawText?: string;
  exitCode?: number;
  durationMs: number;
  dryRun?: boolean;
  evidenceUsed?: Evidence[];
  error?: string;
}
export type DriverOutcome = Omit<DriverExecutionResult, "durationMs" | "evidenceUsed" | "dryRun">;
export const DEFAULT_TIMEOUT = 30_000;
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export function deadline(ctx: DriverExecutionContext, fallback = DEFAULT_TIMEOUT): AbortSignal {
  const timeout = ctx.timeoutMs ?? fallback;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error("Invalid timeoutMs");
  return ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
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

export function runFile(binary: string, args: readonly string[], options: DriverExecutionContext & {
  env?: NodeJS.ProcessEnv; maxBuffer?: number; includeStderr?: boolean; stdin?: string;
} = {}): Promise<DriverOutcome> {
  const signal = deadline(options);
  signal.throwIfAborted();
  return new Promise(resolve => {
    let stdinError: string | undefined;
    const abort = () => {
      child.kill("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const child = execFile(binary, [...args], {
      shell: false, cwd: options.cwd, env: options.env, encoding: "utf8",
      killSignal: "SIGKILL", maxBuffer: options.maxBuffer ?? MAX_OUTPUT_BYTES, windowsHide: true,
    }, (error, stdout, stderr) => {
      signal.removeEventListener("abort", abort);
      const rawText = options.includeStderr ? [stdout, stderr].filter(Boolean).join("\n") : stdout;
      const output = parseOutput(rawText);
      if (signal.aborted || stdinError) return resolve({ ok: false, output, rawText,
        error: signal.aborted ? errorMessage(signal.reason) : stdinError });
      if (!error) return resolve({ ok: true, output, rawText, exitCode: 0 });
      const code = error.code;
      resolve({ ok: false, output, rawText,
        exitCode: typeof code === "number" ? code : undefined,
        error: stderr.trim().slice(0, 2000) || (code ? binary + " failed (" + code + ")" : binary + " failed"),
      });
    });
    // Wait for child exit before callers remove resources used by the subprocess.
    signal.addEventListener("abort", abort, { once: true });
    if (options.stdin !== undefined) {
      child.stdin?.on("error", error => { stdinError = "Could not write subprocess input: " + errorMessage(error); });
      child.stdin?.end(options.stdin);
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
  const decoder = new TextDecoder();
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
