import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  errorMessage, interpolateString, interpolateValue, jsonEquals, scalarText, selectPointer,
  type Binding, type HttpJobPolling, type Inputs, type JsonSchema,
} from "@everything-connect/ir";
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
    if (!Object.hasOwn(input, param.key) || input[param.key] === undefined || param.in === "path") continue;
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
      body = new URLSearchParams(fields.filter(([, v]) => v !== undefined).flatMap(([key, item]) =>
        queryPairs({ key, name: key, in: "query" }, item))).toString();
    } else if (mediaType.split(";")[0] === "application/json" || /\+json(?:;|$)/.test(mediaType)) {
      body = JSON.stringify(value);
    } else body = scalarText(value);
  }
  return { url, method, headers, body };
}

async function fetchControlled(
  initialUrl: URL,
  init: { method: string; headers: Headers; body?: string },
  followMode: Binding<"http">["followRedirects"],
  signal: AbortSignal,
): Promise<Response> {
  const mode = followMode ?? "none";
  if (mode === "none") {
    return fetch(initialUrl, { ...init, signal, redirect: "error" });
  }
  let currentUrl = initialUrl;
  let currentMethod = init.method;
  let currentBody = init.body;
  const currentHeaders = new Headers(init.headers);
  for (let hop = 0; hop <= 5; hop++) {
    const res = await fetch(currentUrl, { method: currentMethod, headers: currentHeaders, body: currentBody, signal, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    const location = res.headers.get("location");
    await res.body?.cancel().catch(() => undefined);
    if (!location || hop === 5) throw new Error(`HTTP redirect limit reached or missing Location (${res.status})`);
    const nextUrl = new URL(location, currentUrl);
    if (nextUrl.username || nextUrl.password) throw new Error("Redirect target contains credentials");
    if (mode === "same-origin" && nextUrl.origin !== initialUrl.origin) {
      throw new Error(`Blocked cross-origin redirect from ${initialUrl.origin} to ${nextUrl.origin}`);
    }
    if (mode === "https" && nextUrl.protocol !== "https:" && nextUrl.origin !== initialUrl.origin) {
      throw new Error("Cross-origin redirect requires https://");
    }
    if (nextUrl.origin !== currentUrl.origin) {
      currentHeaders.delete("authorization");
      currentHeaders.delete("cookie");
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === "POST")) {
      currentMethod = "GET";
      currentBody = undefined;
      currentHeaders.delete("content-type");
    }
    currentUrl = nextUrl;
  }
  throw new Error("HTTP redirect loop");
}

function classifyJobStatus(payload: unknown, job: HttpJobPolling):
  | { state: "terminal"; output: unknown }
  | { state: "failed"; error: string }
  | { state: "pending" } {
  const stateVal = selectPointer(payload, job.statePointer);
  const stateStr = typeof stateVal === "string" || typeof stateVal === "number" ? String(stateVal) : undefined;
  if (stateStr !== undefined) {
    if (job.failureStates?.includes(stateStr)) {
      const errDetail = job.errorPointer !== undefined ? selectPointer(payload, job.errorPointer) : undefined;
      return { state: "failed", error: typeof errDetail === "string" ? errDetail : `Async job failed with state '${stateStr}'` };
    }
    if (job.terminalStates.includes(stateStr)) {
      const result = job.resultPointer !== undefined ? selectPointer(payload, job.resultPointer) : payload;
      return { state: "terminal", output: result === undefined ? payload : result };
    }
  }
  return { state: "pending" };
}

function jobPollDelay(headers: Headers, intervalMs: number): number {
  const value = headers.get("retry-after");
  if (!value) return intervalMs;
  let ms: number;
  if (/^\d+$/.test(value)) ms = Number(value) * 1000;
  else if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/.test(value)) {
    // The obsolete asctime HTTP-date form has no explicit zone and also denotes UTC.
    ms = Date.parse(value.endsWith("GMT") ? value : value + " GMT") - Date.now();
  } else return intervalMs;
  return Number.isNaN(ms) ? intervalMs : Math.max(intervalMs, Math.min(2_147_483_647, ms));
}

function jobStatusUrl(job: HttpJobPolling, params: Inputs, response: Response): URL {
  if (job.statusUrlTemplate) return urlFor(job.statusUrlTemplate, params, ["http:", "https:"]);
  const location = job.statusUrlHeader && response.headers.get(job.statusUrlHeader);
  if (!location) throw new Error("Missing job status URL response header");
  const source = new URL(response.url);
  const url = new URL(location, source);
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== source.origin || url.username || url.password) {
    throw new Error("Job status URL response header must reference the responding HTTP origin");
  }
  return url;
}

const usableJobHandle = (value: unknown) => value !== undefined && value !== null &&
  !(typeof value === "string" && (!value.trim() || value === "." || value === ".."));

async function pollHttpJob(
  response: Response, request: ReturnType<typeof prepareHttp>, input: Inputs,
  followMode: Binding<"http">["followRedirects"],
  job: HttpJobPolling,
  signal: AbortSignal,
  onAccepted?: (handle: string | number) => void,
): Promise<DriverOutcome> {
  let handle: unknown = job.handleHeader ? response.headers.get(job.handleHeader) ?? undefined : undefined;
  let lastPayload: unknown = null;
  const unknown = (error: string, rawText?: string): DriverOutcome => ({
    ok: false, output: lastPayload, errorKind: "job_unknown", error,
    ...(usableJobHandle(handle) && (typeof handle === "string" || typeof handle === "number") ? { jobHandle: handle } : {}),
    ...(rawText !== undefined ? { rawText } : {}),
  });
  if (typeof handle === "string" && usableJobHandle(handle)) {
    try { onAccepted?.(handle); }
    catch (error) {
      await response.body?.cancel().catch(() => undefined);
      return unknown("Could not record accepted job: " + errorMessage(error));
    }
  }
  // A header-only 202 can keep its body open indefinitely. The monitor is already available.
  let initialJson: unknown = null;
  if (response.status === 202 && job.statusUrlHeader && response.headers.has(job.statusUrlHeader) && job.handlePointer === undefined &&
      (!job.handleHeader || usableJobHandle(handle))) {
    await response.body?.cancel().catch(() => undefined);
  } else {
    try {
      const rawText = await responseText(response);
      initialJson = rawText ? parseOutput(rawText) : null;
    } catch (error) { return unknown("Could not read accepted job response: " + errorMessage(error)); }
  }
  lastPayload = initialJson;
  const initialCheck = classifyJobStatus(initialJson, job);
  if (initialCheck.state === "terminal") {
    return { ok: true, output: initialCheck.output, rawText: JSON.stringify(initialCheck.output) };
  }
  if (initialCheck.state === "failed") {
    return { ok: false, output: initialJson, errorKind: "job_failed", error: initialCheck.error };
  }

  if (job.handlePointer !== undefined) handle = selectPointer(initialJson, job.handlePointer);
  if ((job.handleHeader || job.handlePointer !== undefined) && !usableJobHandle(handle)) return unknown("Accepted job response did not contain a usable job handle");
  if (job.handlePointer !== undefined && (typeof handle === "number" || typeof handle === "string")) {
    try { onAccepted?.(handle); }
    catch (error) { return unknown("Could not record accepted job: " + errorMessage(error)); }
  }
  const pollParams: Inputs = {
    ...input,
    ...(handle !== undefined ? { jobId: handle, handle } : {}),
    ...(initialJson && typeof initialJson === "object" && !Array.isArray(initialJson) ? { response: initialJson } : {}),
  };
  let pollUrl: URL;
  try { pollUrl = jobStatusUrl(job, pollParams, response); }
  catch (error) { return unknown("Cannot resolve the accepted job's status URL: " + errorMessage(error)); }
  const pollMethod = job.method ?? "GET";
  const pollHeaders = new Headers();
  const auth = request.headers.get("authorization");
  if (auth && pollUrl.origin === request.url.origin) pollHeaders.set("authorization", auth);
  pollHeaders.set("accept", "application/json");

  const maxPolls = job.maxPolls ?? 60;
  const intervalMs = job.pollIntervalMs ?? 250;
  let waitMs = jobPollDelay(response.headers, intervalMs);
  let transientFailures = 0;
  const retryStatusGet = () => {
    if (pollMethod !== "GET" || ++transientFailures > 2) return false;
    waitMs = Math.max(waitMs, intervalMs * 2 ** (transientFailures - 1));
    return true;
  };

  for (let attempt = 0; attempt < maxPolls; attempt++) {
    let res: Response;
    let rawText: string;
    try {
      await delay(waitMs, undefined, { signal });
      waitMs = intervalMs;
      res = await fetchControlled(pollUrl, { method: pollMethod, headers: pollHeaders }, followMode, signal);
      waitMs = jobPollDelay(res.headers, intervalMs);
      rawText = await responseText(res);
    } catch (err) {
      if (signal.aborted) return unknown("Observation of accepted job stopped: " + errorMessage(signal.reason));
      if (retryStatusGet()) continue;
      return unknown("Async job status became unreachable: " + errorMessage(err));
    }
    if (!res.ok) {
      if ((res.status === 429 || res.status >= 500) && retryStatusGet()) continue;
      return unknown("Async job status polling returned HTTP " + res.status, rawText);
    }
    transientFailures = 0;
    if (!rawText.trim() && res.status === 202) continue;
    lastPayload = parseOutput(rawText);
    const check = classifyJobStatus(lastPayload, job);
    if (check.state === "terminal") {
      return { ok: true, output: check.output, rawText };
    }
    if (check.state === "failed") {
      return { ok: false, output: lastPayload, rawText, errorKind: "job_failed", error: check.error };
    }
  }

  return unknown(`Async job did not reach a terminal state within ${maxPolls} polls`);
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
    schema?: JsonSchema, onAccepted?: (handle: string | number) => void): Promise<DriverOutcome> {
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
      if (response.ok && binding.job) return pollHttpJob(response, request, input, binding.followRedirects, binding.job, sig, onAccepted);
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
