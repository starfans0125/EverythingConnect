import type { Inputs } from "@everything-connect/ir";
import type { Readable } from "node:stream";
import { parseJsonObject } from "./commands.js";

export const MAX_JSON_INPUT_BYTES = 8 * 1024 * 1024;

/** A lone dash reads one UTF-8 object through EOF. Other values retain the inline JSON contract. */
export async function readCliJsonObject(source: string, signal?: AbortSignal): Promise<Inputs> {
  signal?.throwIfAborted();
  if (source !== "-") return parseJsonObject(source);
  return readCliJsonStream(process.stdin, signal);
}

export async function readCliJsonStream(input: Readable, signal?: AbortSignal, label = "standard input"): Promise<Inputs> {
  if (signal?.aborted) { input.destroy(); signal.throwIfAborted(); }
  const stop = () => { input.destroy(); };
  signal?.addEventListener("abort", stop, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts: string[] = [];
  let bytes = 0;
  try {
    for await (const value of input) {
      const chunk = typeof value === "string" ? Buffer.from(value) : value as Buffer;
      bytes += chunk.byteLength;
      if (bytes > MAX_JSON_INPUT_BYTES) throw new Error("JSON " + label + " exceeds 8 MiB");
      try { parts.push(decoder.decode(chunk, { stream: true })); }
      catch { throw new Error("JSON " + label + " must contain valid UTF-8"); }
    }
    signal?.throwIfAborted();
    try { parts.push(decoder.decode()); }
    catch { throw new Error("JSON " + label + " ends with incomplete UTF-8"); }
    return parseJsonObject(parts.join(""));
  } finally { signal?.removeEventListener("abort", stop); }
}

export async function withCliSignals(run: (signal: AbortSignal) => Promise<number>): Promise<number> {
  const controller = new AbortController();
  let signalExitCode: number | undefined;
  const interrupt = () => { signalExitCode ??= 130; controller.abort(new Error("Interrupted by SIGINT")); };
  const terminate = () => { signalExitCode ??= 143; controller.abort(new Error("Interrupted by SIGTERM")); };
  process.once("SIGINT", interrupt).once("SIGTERM", terminate);
  try {
    const code = await run(controller.signal);
    return signalExitCode ?? code;
  } catch (error) {
    if (signalExitCode !== undefined) return signalExitCode;
    throw error;
  } finally { process.off("SIGINT", interrupt).off("SIGTERM", terminate); }
}
