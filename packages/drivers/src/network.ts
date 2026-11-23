import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { inputValue, interpolateString, interpolateValue, scalarText,
  type Binding, type Inputs, type JsonSchema } from "@everything-connect/ir";
import { deadline, MAX_OUTPUT_BYTES, parseOutput, responseText, withSession,
  type DriverExecutionContext, type DriverOutcome, type DriverSession } from "./core.js";

export interface HttpParameter {
  key: string;
  name: string;
  in: "query" | "path" | "header" | "cookie";
  style?: string;
  explode?: boolean;
}
export interface HttpInputMapping {
  parameters: HttpParameter[];
  body?: { key: string; mediaType: string };
}

function entries(value: unknown): [string, unknown][] | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : undefined;
}

function percent(value: unknown): string {
  return encodeURIComponent(scalarText(value)).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function pathValue(parameter: HttpParameter, value: unknown): string {
  const style = parameter.style ?? "simple";
  const explode = parameter.explode ?? false;
  const object = entries(value);
  const values = object ? object.flatMap(([k, v]) => explode ? [percent(k) + "=" + percent(v)] : [percent(k), percent(v)]) :
    (Array.isArray(value) ? value : [value]).map(percent);
  const name = percent(parameter.name);
  const result = style === "label" ? "." + values.join(explode ? "." : ",") :
    style === "matrix" ? ";" + (explode && object ? values.join(";") :
      explode && Array.isArray(value) ? values.map(v => name + "=" + v).join(";") : name + "=" + values.join(",")) :
      values.join(",");
  if (result === "." || result === "..") throw new Error("Dot path segments are not valid parameters");
  return result;
}

function queryPairs(parameter: HttpParameter, value: unknown): [string, string][] {
  const { name } = parameter;
  const style = parameter.style ?? "form";
  const explode = parameter.explode ?? style === "form";
  const object = entries(value);
  if (style === "deepObject") {
    if (!object) throw new Error("deepObject expects an object: " + name);
    return object.map(([k, v]) => [name + "[" + k + "]", scalarText(v)]);
  }
  if (object) return explode ? object.map(([k, v]) => [k, scalarText(v)]) :
    [[name, object.flatMap(([k, v]) => [k, scalarText(v)]).join(",")]];
  if (!Array.isArray(value)) return [[name, scalarText(value)]];
  return explode ? value.map(v => [name, scalarText(v)]) :
    [[name, value.map(scalarText).join(style === "spaceDelimited" ? " " : style === "pipeDelimited" ? "|" : ",")]];
}

function urlFor(template: string, input: Inputs, protocols: string[],
  encode: (value: unknown, key: string) => string = value => {
    const result = percent(value);
    if (result === "." || result === "..") throw new Error("Dot path segments are not valid parameters");
    return result;
  }): URL {
  const authority = /^[a-z]+:\/\/[^/?#]+/i.exec(template)?.[0];
  if (!authority || authority.includes("{{")) throw new Error("URL must have a fixed scheme and authority");
  const url = new URL(interpolateString(template, input, encode));
  if (!protocols.includes(url.protocol) || url.username || url.password) throw new Error("Invalid URL scheme or credentials in URL");
  return url;
}

export function prepareHttp(binding: Binding<"http">, input: Inputs, schema?: JsonSchema):
  { url: URL; method: string; headers: Headers; body?: string } {
  const mapping = schema?.["x-ec-http"] as unknown as HttpInputMapping | undefined;
  const pathParams = new Map(mapping?.parameters.filter(p => p.in === "path").map(p => [p.key, p]));
  const url = urlFor(binding.urlTemplate, input, ["http:", "https:"], (value, key) => {
    const param = pathParams.get(key);
    return pathValue(param ?? { name: key, key, in: "path" }, value);
  });
  const headers = new Headers(Object.entries(binding.headers ?? {}).map(([k, v]) => [k, interpolateString(v, input)]));
  const cookies: string[] = [];
  for (const param of mapping?.parameters ?? []) {
    if (!Object.hasOwn(input, param.key) || param.in === "path") continue;
    const value = input[param.key];
    if (param.in === "query") for (const [k, v] of queryPairs(param, value)) url.searchParams.append(k, v);
    if (param.in === "cookie") for (const [k, v] of queryPairs(param, value)) cookies.push(percent(k) + "=" + percent(v));
    if (param.in === "header") {
      const object = entries(value);
      headers.set(param.name, object ?
        object.flatMap(([k, v]) => param.explode ? [k + "=" + scalarText(v)] : [k, scalarText(v)]).join(",") :
        (Array.isArray(value) ? value : [value]).map(scalarText).join(","));
    }
  }
  if (cookies.length) headers.set("cookie", [headers.get("cookie"), ...cookies].filter(Boolean).join("; "));
  const method = binding.method.toUpperCase();
  if (!/^[A-Z]+$/.test(method)) throw new Error("Invalid HTTP method");
  let body: string | undefined;
  const mappedBody = mapping?.body;
  const value = mappedBody && Object.hasOwn(input, mappedBody.key) ? input[mappedBody.key] :
    interpolateValue(binding.bodyTemplate, input);
  if (value !== undefined) {
    if (method === "GET" || method === "HEAD") throw new Error(method + " does not support a request body");
    const mediaType = mappedBody?.mediaType ?? headers.get("content-type") ?? "application/json";
    headers.set("content-type", mediaType);
    if (mediaType === "application/x-www-form-urlencoded") {
      const fields = entries(value);
      if (!fields) throw new Error("Form request body must be an object");
      body = new URLSearchParams(fields.flatMap(([key, item]) =>
        queryPairs({ key, name: key, in: "query" }, item))).toString();
    } else if (mediaType.split(";")[0] === "application/json" || /\+json(?:;|$)/.test(mediaType)) {
      body = JSON.stringify(value);
    } else body = scalarText(value);
  }
  return { url, method, headers, body };
}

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
    schema?: JsonSchema): Promise<DriverOutcome> {
    if (binding.type === "http") {
      const request = prepareHttp(binding, input, schema);
      if (ctx.dryRun) return { ok: true, output: { method: request.method, url: request.url.origin + request.url.pathname } };
      const response = await fetch(request.url, { ...request, signal: deadline(ctx), redirect: "error" });
      const rawText = await responseText(response);
      return { ok: response.ok, output: rawText ? parseOutput(rawText) : null, rawText,
        error: response.ok ? undefined : "HTTP " + response.status };
    }
    const url = urlFor(binding.url, input, ["ws:", "wss:"]);
    const message = interpolateValue(binding.messageTemplate, input);
    if (ctx.dryRun) return { ok: true, output: { transport: "ws", endpoint: url.origin + url.pathname } };
    const signal = deadline(ctx);
    return withSession(ctx, "ws:" + url.href, () => openSocket(url, signal), async session => ({
      ok: true, ...await exchange(session.socket, typeof message === "string" ? message : JSON.stringify(message), signal),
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
    return withSession(ctx, "cdp:" + url.href, () => openSocket(url, signal), async session => {
      const id = Number.parseInt(randomUUID().slice(0, 8), 16) & 0x7fffffff;
      const { output } = await exchange(session.socket, JSON.stringify({
        id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise },
      }), signal, value => (value as { id?: number } | null)?.id === id);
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
    if (ctx.dryRun) return { ok: true, output: { transport: "cdp", port, method: "Runtime.evaluate" } };
    const signal = deadline(ctx);
    const pages = (await discoverCdpTargets(port, signal)).filter(t => t.type === "page" || t.type === "webview");
    if (pages.length !== 1) throw new Error("CDP requires exactly one page or webview; found " + pages.length);
    return { ok: true, output: await this.evaluate(pages[0], port, expression, ctx, signal, binding.awaitPromise ?? true) };
  }
}
