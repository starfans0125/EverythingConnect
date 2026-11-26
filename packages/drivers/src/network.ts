import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { interpolateString, interpolateValue, jsonEquals, selectPointer, type Binding, type Inputs, type JsonSchema } from "@everything-connect/ir";
import { deadline, MAX_OUTPUT_BYTES, parseOutput, responseText, withSession, type DriverExecutionContext, type DriverOutcome, type DriverSession } from "./core.js";
import { fetchControlled, prepareHttp, urlFor } from "./http-request.js";
import { pollHttpJob, type MonitorAccepted } from "./http-job.js";
export { prepareHttp, type HttpInputMapping, type HttpParameter } from "./http-request.js";

class SocketSession implements DriverSession {
  constructor(readonly socket: WebSocket) { socket.on("error", () => undefined); }
  isAlive() { return this.socket.readyState === WebSocket.OPEN; }
  close() { this.socket.terminate(); }
}
async function openSocket(url: URL, signal: AbortSignal): Promise<SocketSession> {
  signal.throwIfAborted();
  const session = new SocketSession(new WebSocket(url, { maxPayload: MAX_OUTPUT_BYTES, perMessageDeflate: false }));
  const socket = session.socket;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      socket.off("open", opened).off("error", failed).off("close", closed);
    };
    const opened = () => { cleanup(); resolve(); };
    const failed = (err: unknown) => { cleanup(); session.close(); reject(err); };
    const abort = () => failed(signal.reason);
    const closed = () => failed(new Error("WebSocket closed during connection"));
    socket.once("open", opened).once("error", failed).once("close", closed);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  return session;
}

function exchange(socket: WebSocket, message: string, signal: AbortSignal,
  match: (value: unknown) => boolean = () => true): Promise<{ output: unknown; rawText: string }> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off("message", received).off("error", failed).off("close", closed);
      signal.removeEventListener("abort", abort);
    };
    const failed = (err: unknown) => { cleanup(); reject(err); };
    const abort = () => failed(signal.reason);
    const closed = () => failed(new Error("WebSocket closed before response"));
    const received = (raw: Buffer | ArrayBuffer | Buffer[]) => {
      const rawText = (Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as Buffer)).toString("utf8");
      const output = parseOutput(rawText);
      if (match(output)) { cleanup(); resolve({ output, rawText }); }
    };
    socket.on("message", received).once("error", failed).once("close", closed);
    signal.addEventListener("abort", abort, { once: true });
    socket.send(message, err => { if (err) failed(err); });
  });
}

export class HttpWsDriver {
  async execute(binding: Binding<"http" | "ws">, input: Inputs, ctx: DriverExecutionContext,
    schema?: JsonSchema, onAccepted?: (handle: string | number) => unknown, onMonitor?: MonitorAccepted): Promise<DriverOutcome> {
    if (binding.type === "http") {
      const request = prepareHttp(binding, input, schema);
      if (ctx.dryRun) return {
        ok: true,
        output: {
          method: request.method,
          url: request.url.origin + request.url.pathname,
          ...(binding.job?.statusUrlTemplate && { asyncJobStatusUrl: binding.job.statusUrlTemplate }),
          ...(binding.job?.statusUrlHeader && { asyncJobStatusHeader: binding.job.statusUrlHeader }),
        },
      };
      const sig = deadline(ctx);
      const response = await fetchControlled(request.url, request, binding.followRedirects, sig);
      if (response.ok && binding.job) return pollHttpJob(response, request, input, binding.followRedirects, binding.job, sig, onAccepted, onMonitor);
      const rawText = await responseText(response);
      const parsed = rawText ? parseOutput(rawText) : null;
      if (!response.ok) {
        return { ok: false, output: parsed, rawText, errorKind: "http_error", error: "HTTP " + response.status };
      }
      return { ok: true, output: parsed, rawText };
    }
    const url = urlFor(binding.url, input, ["ws:", "wss:"]);
    const message = interpolateValue(binding.messageTemplate, input);
    if (ctx.dryRun) return { ok: true, output: { transport: "ws", endpoint: url.origin + url.pathname } };
    const signal = deadline(ctx);
    const matchFn = binding.matchPointer !== undefined
      ? (val: unknown) => {
          const hit = selectPointer(val, binding.matchPointer!);
          return binding.matchEquals === undefined ? hit !== undefined : jsonEquals(hit, binding.matchEquals);
        }
      : () => true;
    return withSession(ctx, "ws:" + url.href, current => openSocket(url, current), async (session, current) => ({
      ok: true, ...await exchange(session.socket, typeof message === "string" ? message : JSON.stringify(message), current, matchFn),
    }), signal);
  }
}

export interface CdpTarget {
  id: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl: string;
}
export async function discoverCdpTargets(port: number, signal: AbortSignal): Promise<CdpTarget[]> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid CDP port");
  const response = await fetch("http://127.0.0.1:" + port + "/json", { signal, redirect: "error" });
  if (!response.ok) throw new Error("CDP discovery returned HTTP " + response.status);
  const list: unknown = JSON.parse(await responseText(response, 1024 * 1024));
  if (!Array.isArray(list)) throw new Error("CDP returned an invalid target list");
  return list.filter((item): item is CdpTarget => typeof item?.id === "string" &&
    typeof item.type === "string" && typeof item.webSocketDebuggerUrl === "string");
}

export function javascriptWithInputs(source: string, inputs: Inputs, expression: boolean): string {
  const data = JSON.stringify(JSON.stringify(inputs)).replace(/[\u2028\u2029]/g, c =>
    "\\u" + c.charCodeAt(0).toString(16));
  const code = interpolateString(source, inputs, (_, key) => "ecInputs[" + JSON.stringify(key) + "]");
  return expression ? "(() => { const ecInputs = JSON.parse(" + data + "); return (" + code + "\n); })()" :
    "const ecInputs = JSON.parse(" + data + ");\n" + code;
}

export class CdpDriver {
  async evaluate(target: CdpTarget, port: number, expression: string, ctx: DriverExecutionContext,
    signal = deadline(ctx), awaitPromise = true): Promise<unknown> {
    const url = new URL(target.webSocketDebuggerUrl);
    if (url.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      Number(url.port || 80) !== port || url.username || url.password) {
      throw new Error("CDP WebSocket must use the requested loopback port");
    }
    if (url.hostname === "localhost") url.hostname = "127.0.0.1";
    return withSession(ctx, "cdp:" + url.href, current => openSocket(url, current), async (session, current) => {
      const id = Number.parseInt(randomUUID().slice(0, 8), 16) & 0x7fffffff;
      const { output } = await exchange(session.socket, JSON.stringify({
        id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise },
      }), current, value => (value as { id?: number } | null)?.id === id);
      const reply = output as { error?: { message?: string }; result?: {
        exceptionDetails?: { text?: string; exception?: { description?: string } };
        result?: { value?: unknown; unserializableValue?: string; type?: string };
      } };
      if (reply.error) throw new Error(reply.error.message ?? "CDP evaluation failed");
      const failure = reply.result?.exceptionDetails;
      if (failure) throw new Error(failure.exception?.description ?? failure.text ?? "CDP evaluation threw");
      const result = reply.result?.result;
      if (!result) throw new Error("Invalid CDP evaluation response");
      return result.value ?? result.unserializableValue ?? null;
    }, signal);
  }

  async execute(binding: Binding<"cdp">, args: Inputs, ctx: DriverExecutionContext): Promise<DriverOutcome> {
    const port = binding.targetPort ?? 9222;
    const expression = javascriptWithInputs(binding.expressionTemplate, args, true);
    if (ctx.dryRun) return { ok: true, output: { transport: "cdp", port, method: "Runtime.evaluate",
      ...(binding.targetUrlPattern ? { targetUrlPattern: binding.targetUrlPattern } : {}),
      ...(binding.targetTitlePattern ? { targetTitlePattern: binding.targetTitlePattern } : {}) } };
    const signal = deadline(ctx);
    if (ctx.sessionAdmission) {
      await ctx.sessionAdmission("connect", false, signal);
      signal.throwIfAborted();
    }
    let pages = (await discoverCdpTargets(port, signal)).filter(t => t.type === "page" || t.type === "webview");
    if (binding.targetUrlPattern) {
      const needle = binding.targetUrlPattern.toLowerCase();
      pages = pages.filter(t => (t.url ?? "").toLowerCase().includes(needle));
    }
    if (binding.targetTitlePattern) {
      const needle = binding.targetTitlePattern.toLowerCase();
      pages = pages.filter(t => (t.title ?? "").toLowerCase().includes(needle));
    }
    if (pages.length !== 1) throw new Error("CDP requires exactly one matching page or webview; found " + pages.length);
    return { ok: true, output: await this.evaluate(pages[0], port, expression, ctx, signal, binding.awaitPromise ?? true) };
  }
}
