import { createHash } from "node:crypto";
import WebSocket from "ws";
import { deadline, discoverCdpTargets, untilAborted, type HttpParameter } from "@everything-connect/drivers";
import { capabilityId, validateConnectPackage, type Capability, type ConnectPackage, type JsonSchema, type SafetyLevel } from "@everything-connect/ir";
import { evidence } from "./model.js";

type JsonType = "string" | "integer" | "number" | "boolean" | "null" | "object" | "array";
const jsonTypes = new Set<string>(["string", "integer", "number", "boolean", "null", "object", "array"]);
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const uuidPattern = new RegExp("^" + uuid + "$");
const objectIdPattern = /^[0-9a-fA-F]{24}$/;
const ulidPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const prefixedIdPattern = /^(?:usr|org|proj|doc|msg|item|order|task|file|chat|chn|repo|run|job|inv|cus|sub|evt|id)_[A-Za-z0-9]{6,32}$/;
const sensitive = /(?:auth|cookie|token|secret|passw|api[-_]?key|session|credential|signature|^sig$|^jwt$|csrf|xsrf|private[-_]?key)/i;
const safeKey = (key: string) => /^[A-Za-z_][A-Za-z0-9_.-]{0,79}$/.test(key) &&
  !sensitive.test(key) && !["__proto__", "constructor", "prototype"].includes(key);
const methods: ReadonlyMap<string, SafetyLevel> = new Map([
  ["GET", "read-only"], ["HEAD", "read-only"], ["POST", "mutating"], ["PUT", "mutating"],
  ["PATCH", "mutating"], ["DELETE", "destructive"],
]);
const loopback = (url: URL) => ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
const jsonMediaType = (value: string) => /^(?:application\/json|[\w.+-]+\/[\w.+-]+\+json)(?:\s*;|$)/i.test(value);

export type PathParamKind = "numeric" | "uuid" | "objectid" | "ulid" | "prefixed" | "slug";

export interface HttpTrace {
  method: string;
  url: string;
  requestHeaders?: Record<string, string>;
  requestBody?: unknown;
  responseStatus?: number;
  responseBody?: unknown;
}

export interface CapturedRpcShape {
  protocol: "graphql" | "jsonrpc";
  operation: string;
  operationType?: "query" | "mutation";
  paramsSchema?: JsonSchema;
}

export interface CapturedHttpTrace {
  kind: "cdp-http-shape";
  method: string;
  origin: string;
  route: string;
  pathParams: { key: string; kind: PathParamKind }[];
  query: { name: string; types: ("integer" | "boolean" | "string")[]; multiple: boolean }[];
  requestSchema?: JsonSchema;
  responseStatus?: number;
  responseSchema?: JsonSchema;
  rpc?: CapturedRpcShape;
}

export interface HttpTraceSynthesisOptions { id?: string; name?: string; allowedOrigins?: readonly string[] }
export interface CdpHttpCaptureOptions { port: number; durationMs?: number; maxRequests?: number; signal?: AbortSignal;
  targetId?: string; allowedOrigin?: string; metadataOnly?: boolean }

function httpUrl(raw: string): URL | undefined {
  if (raw.length > 8192) return;
  try {
    const url = new URL(raw);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { /* Invalid URL; not an HTTP trace. */ }
}

function schemaShape(value: unknown, depth = 0, budget = { nodes: 1024 }): JsonSchema {
  if (depth > 5 || budget.nodes-- <= 0) return {};
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) return { type: "array", items: mergeShapes(value.slice(0, 12).map(item => schemaShape(item, depth + 1, budget))) };
  if (typeof value === "object") {
    return { type: "object", properties: Object.fromEntries(Object.entries(value).filter(([key]) => safeKey(key)).slice(0, 32)
      .map(([key, entry]) => [key, schemaShape(entry, depth + 1, budget)])), additionalProperties: false };
  }
  if (typeof value === "string" || typeof value === "boolean") return { type: typeof value };
  if (typeof value === "number") return { type: Number.isSafeInteger(value) ? "integer" : "number" };
  return {};
}

function mergeShapes(shapes: JsonSchema[]): JsonSchema {
  if (!shapes.length || shapes.some(shape => !shape.type)) return {};
  const types = [...new Set(shapes.flatMap(shape => shape.type as JsonType | JsonType[]))].sort();
  if (types.length !== 1) return { type: types };
  if (types[0] === "object") {
    const groups = new Map<string, JsonSchema[]>();
    for (const shape of shapes) for (const [key, value] of Object.entries(shape.properties as Record<string, JsonSchema> ?? {})) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(value);
    }
    return { type: "object", additionalProperties: false,
      properties: Object.fromEntries([...groups].sort(([a], [b]) => a.localeCompare(b)).slice(0, 64)
        .map(([key, group]) => [key, mergeShapes(group)])) };
  }
  if (types[0] === "array") return { type: "array", items: mergeShapes(shapes.map(shape => shape.items as JsonSchema ?? {})) };
  return { type: types[0] };
}

function cleanShape(value: unknown, depth = 0, budget = { nodes: 1024 }): JsonSchema {
  if (depth > 5 || budget.nodes-- <= 0) return {};
  const { type, properties, items } = record(value);
  const types = [...new Set((Array.isArray(type) ? type.slice(0, 7) : [type]).filter((t): t is JsonType =>
    typeof t === "string" && jsonTypes.has(t)))];
  if (types.length !== 1) return types.length ? { type: types } : {};
  if (types[0] === "object") return { type: "object", additionalProperties: false,
    properties: Object.fromEntries(Object.entries(record(properties)).filter(([key]) => safeKey(key)).slice(0, 64)
      .map(([key, value]) => [key, cleanShape(value, depth + 1, budget)])) };
  if (types[0] === "array") return { type: "array", items: cleanShape(items, depth + 1, budget) };
  return { type: types[0] };
}

function detectRpcShape(method: string, body: unknown): CapturedRpcShape | undefined {
  if (method !== "POST" || !body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const obj = body as Record<string, unknown>;
  // JSON-RPC 2.0 detection (never retains parameter values)
  if (obj.jsonrpc === "2.0" && typeof obj.method === "string" && /^[A-Za-z0-9_.:/-]{1,80}$/.test(obj.method)) {
    return {
      protocol: "jsonrpc",
      operation: obj.method,
      paramsSchema: obj.params !== undefined ? schemaShape(obj.params) : undefined,
    };
  }
  // GraphQL detection (never retains query string literals or variable values)
  if (typeof obj.query === "string" && obj.query.length <= 64 * 1024) {
    const header = /^\s*(query|mutation)\s+([A-Za-z_][A-Za-z0-9_]{0,63})?/.exec(obj.query);
    const opName = typeof obj.operationName === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(obj.operationName)
      ? obj.operationName : header?.[2];
    if (opName && (header || /\b(?:query|mutation)\b/.test(obj.query))) {
      return {
        protocol: "graphql",
        operation: opName,
        operationType: header?.[1] === "mutation" ? "mutation" : "query",
        paramsSchema: obj.variables !== undefined && typeof obj.variables === "object" ? schemaShape(obj.variables) : undefined,
      };
    }
  }
  return undefined;
}

function classifyPathParam(part: string): PathParamKind | undefined {
  if (/^\d{1,30}$/.test(part)) return "numeric";
  if (uuidPattern.test(part)) return "uuid";
  if (objectIdPattern.test(part)) return "objectid";
  if (ulidPattern.test(part)) return "ulid";
  if (prefixedIdPattern.test(part)) return "prefixed";
  return undefined;
}

function shapeTrace(trace: HttpTrace): CapturedHttpTrace | undefined {
  const url = httpUrl(trace.url);
  const method = trace.method.toUpperCase();
  if (!url || !methods.has(method) || url.pathname.length > 512) return;
  const pathParams: CapturedHttpTrace["pathParams"] = [];
  const parts: string[] = [];
  for (const part of url.pathname.split("/")) {
    const kind = classifyPathParam(part);
    if (kind) {
      const key = pathParams.length ? "id" + (pathParams.length + 1) : "id";
      pathParams.push({ key, kind });
      parts.push("{{" + key + "}}");
    } else {
      if (!/^[A-Za-z0-9_~.-]{0,50}$/.test(part) || /[A-Za-z0-9]{24,}/.test(part)) return;
      parts.push(part);
    }
  }
  const query = new Map<string, CapturedHttpTrace["query"][number]>();
  for (const [name, value] of url.searchParams) {
    if (!safeKey(name)) continue;
    const type = /^(?:0|-?[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)) ? "integer" :
      /^(?:true|false)$/.test(value) ? "boolean" : "string";
    const prior = query.get(name);
    if (prior) { if (!prior.types.includes(type)) prior.types.push(type); prior.multiple = true; }
    else if (query.size < 32) query.set(name, { name, types: [type], multiple: false });
  }
  const rpc = detectRpcShape(method, trace.requestBody);
  return { kind: "cdp-http-shape", method, origin: url.origin, route: parts.join("/"), pathParams,
    query: [...query.values()], responseStatus: trace.responseStatus,
    requestSchema: trace.requestBody === undefined ? undefined : schemaShape(trace.requestBody),
    responseSchema: trace.responseBody === undefined ? undefined : schemaShape(trace.responseBody),
    ...(rpc ? { rpc } : {}) };
}

function patternForKinds(kinds: Set<PathParamKind>): string {
  const parts: string[] = [];
  if (kinds.has("numeric")) parts.push("[0-9]{1,30}");
  if (kinds.has("uuid")) parts.push(uuid);
  if (kinds.has("objectid")) parts.push("[0-9a-fA-F]{24}");
  if (kinds.has("ulid")) parts.push("[0-9A-HJKMNP-TV-Z]{26}");
  if (kinds.has("prefixed")) parts.push("[a-z]{2,5}_[A-Za-z0-9]{6,32}");
  if (kinds.has("slug")) parts.push("[A-Za-z0-9_~.-]{1,64}");
  return parts.length === 1 ? "^" + parts[0] + "$" : "^(?:" + parts.join("|") + ")$";
}

/** Generalize repeated static segments across >= 3 sibling routes sharing identical surrounding segments. */
function clusterParametricRoutes(items: CapturedHttpTrace[]): CapturedHttpTrace[] {
  const buckets = new Map<string, number[]>();
  const splitRoutes = items.map(item => item.route.split("/"));
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    if (item.rpc) continue;
    const key = item.method + "\0" + item.origin + "\0" + splitRoutes[idx].length;
    const list = buckets.get(key) ?? [];
    list.push(idx);
    buckets.set(key, list);
  }
  const next = items.map(item => ({ ...item, pathParams: item.pathParams.map(p => ({ ...p })) }));
  const versionOrStatic = /^(?:v\d+|api|rpc|graphql|health|status|auth|login|logout)$/i;
  for (const indices of buckets.values()) {
    if (indices.length < 3) continue;
    const segLen = splitRoutes[indices[0]].length;
    for (let pos = 1; pos < segLen; pos++) {
      // Group traces whose segments are identical at every position EXCEPT `pos`.
      const templates = new Map<string, { indices: number[]; values: Set<string> }>();
      for (const idx of indices) {
        const segs = splitRoutes[idx];
        const seg = segs[pos];
        if (!seg || seg.startsWith("{{") || versionOrStatic.test(seg)) continue;
        const skeleton = segs.map((s, i) => i === pos ? "*" : s).join("/");
        let entry = templates.get(skeleton);
        if (!entry) { entry = { indices: [], values: new Set() }; templates.set(skeleton, entry); }
        entry.indices.push(idx);
        entry.values.add(seg);
      }
      for (const entry of templates.values()) {
        if (entry.values.size < 3) continue;
        for (const idx of entry.indices) {
          const segs = next[idx].route.split("/");
          if (segs[pos]?.startsWith("{{")) continue;
          const usedKeys = new Set(next[idx].pathParams.map(p => p.key));
          let paramKey = usedKeys.has("id") ? "id" + (next[idx].pathParams.length + 1) : "id";
          for (let n = 2; usedKeys.has(paramKey); n++) paramKey = "id" + n;
          segs[pos] = "{{" + paramKey + "}}";
          next[idx].route = segs.join("/");
          next[idx].pathParams.push({ key: paramKey, kind: "slug" });
        }
      }
    }
  }
  return next;
}

const validPathParamKinds = new Set<string>(["numeric", "uuid", "objectid", "ulid", "prefixed", "slug"]);

export function synthesizeCapabilitiesFromHttpTraces(traces: readonly (HttpTrace | CapturedHttpTrace)[],
  options: HttpTraceSynthesisOptions = {}): ConnectPackage {
  if (traces.length > 500) throw new Error("HTTP synthesis accepts at most 500 observations");
  const allowed = new Set(options.allowedOrigins?.map(origin => {
    const url = httpUrl(origin);
    if (!url || (url.href !== url.origin + "/")) throw new Error("Expected an HTTP(S) origin without a path, query or credentials");
    return url.origin;
  }));
  const validShaped: CapturedHttpTrace[] = [];
  for (const trace of traces) {
    const shaped = "kind" in trace ? { ...trace,
      requestSchema: trace.requestSchema && cleanShape(trace.requestSchema),
      rpc: trace.rpc ? { ...trace.rpc, paramsSchema: trace.rpc.paramsSchema && cleanShape(trace.rpc.paramsSchema) } : undefined,
    } : shapeTrace(trace);
    if (!shaped || (shaped.responseStatus !== undefined && !(shaped.responseStatus >= 200 && shaped.responseStatus < 300))) continue;
    const origin = httpUrl(shaped.origin);
    if (!origin || origin.origin !== shaped.origin || !(options.allowedOrigins ? allowed.has(shaped.origin) : loopback(origin))) continue;
    if (!methods.has(shaped.method) || !/^\/(?:[A-Za-z0-9_~./-]|\{\{id\d*\}\}){0,512}$/.test(shaped.route) || shaped.route.startsWith("//") ||
        shaped.route.split("/").some(part => part === "." || part === ".." || /[A-Za-z0-9]{24,}/.test(part))) continue;
    const placeholders = new Set([...shaped.route.matchAll(/\{\{(id\d*)\}\}/g)].map(match => match[1]));
    if (shaped.pathParams.length !== placeholders.size || !shaped.pathParams.every(param => placeholders.delete(param.key) &&
        validPathParamKinds.has(param.kind))) continue;
    validShaped.push(shaped);
  }

  const clustered = clusterParametricRoutes(validShaped);
  const groups = new Map<string, CapturedHttpTrace[]>();
  for (const shaped of clustered) {
    const rpcSuffix = shaped.rpc ? " [" + shaped.rpc.protocol + ":" + shaped.rpc.operation + "]" : "";
    const key = shaped.method + " " + shaped.origin + shaped.route + rpcSuffix;
    const group = groups.get(key);
    if (group) group.push(shaped);
    else groups.set(key, [shaped]);
  }

  const capabilities: Capability[] = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, group]): Capability => {
    const { method, origin, route, pathParams, rpc } = group[0];
    if (rpc?.protocol === "jsonrpc") {
      const mergedParams = mergeShapes(group.flatMap(t => t.rpc?.paramsSchema ? [t.rpc.paramsSchema] : []));
      const hasParams = Object.keys(mergedParams).length > 0;
      const id = capabilityId("rpc-" + rpc.operation).slice(0, 88) + "-" + createHash("sha256").update(key).digest("hex").slice(0, 12);
      const rpcProps: Record<string, JsonSchema> = hasParams ? { params: mergedParams } : {};
      return {
        id, name: "JSON-RPC " + rpc.operation,
        description: "Draft JSON-RPC 2.0 method '" + rpc.operation + "' inferred from " + group.length + " observation(s).",
        safetyLevel: "mutating" as const,
        inputSchema: {
          type: "object",
          properties: rpcProps,
          ...(hasParams ? { required: ["params"] } : {}),
          additionalProperties: false,
        },
        binding: {
          type: "http" as const, method: "POST", urlTemplate: origin + route,
          bodyTemplate: hasParams
            ? { jsonrpc: "2.0", id: 1, method: rpc.operation, params: "{{params}}" }
            : { jsonrpc: "2.0", id: 1, method: rpc.operation },
        },
        evidence: [evidence("L2-ELECTRON", origin, "POST " + route + " jsonrpc:" + rpc.operation, 0.85,
          "Observed JSON-RPC 2.0 method shape only. No credentials or values are included.")],
      };
    }
    if (rpc?.protocol === "graphql") {
      const mergedVars = mergeShapes(group.flatMap(t => t.rpc?.paramsSchema ? [t.rpc.paramsSchema] : []));
      const hasVars = Object.keys(mergedVars).length > 0;
      const id = capabilityId("graphql-" + rpc.operation).slice(0, 88) + "-" + createHash("sha256").update(key).digest("hex").slice(0, 12);
      const gqlProps: Record<string, JsonSchema> = {
        query: { type: "string", minLength: 1, description: "GraphQL operation document" },
        ...(hasVars ? { variables: mergedVars } : {}),
      };
      return {
        id, name: "GraphQL " + rpc.operation,
        description: "Draft GraphQL " + (rpc.operationType ?? "query") + " '" + rpc.operation + "' inferred from " + group.length + " observation(s). Provide the GraphQL query document before enabling.",
        safetyLevel: (rpc.operationType === "mutation" ? "mutating" : "read-only") as SafetyLevel,
        inputSchema: {
          type: "object",
          properties: gqlProps,
          required: hasVars ? ["query", "variables"] : ["query"],
          additionalProperties: false,
        },
        binding: {
          type: "http" as const, method: "POST", urlTemplate: origin + route,
          bodyTemplate: hasVars
            ? { operationName: rpc.operation, query: "{{query}}", variables: "{{variables}}" }
            : { operationName: rpc.operation, query: "{{query}}" },
        },
        evidence: [evidence("L2-ELECTRON", origin, "POST " + route + " graphql:" + rpc.operation, 0.85,
          "Observed GraphQL operation shape only. No credentials, query literals, or variable values are included.")],
      };
    }

    const hasBody = method !== "GET" && method !== "HEAD" && group.some(trace => trace.requestSchema);
    const keys = new Set(hasBody ? ["body"] : []);
    const properties: Record<string, JsonSchema> = Object.create(null);
    const required: string[] = [];
    const parameters: HttpParameter[] = [];
    for (const { key: paramKey } of pathParams) {
      if (!/^id\d*$/.test(paramKey) || !route.includes("{{" + paramKey + "}}") || keys.has(paramKey)) continue;
      keys.add(paramKey);
      required.push(paramKey);
      const kinds = new Set(group.flatMap(sample => sample.pathParams.filter(param => param.key === paramKey).map(param => param.kind)));
      properties[paramKey] = { type: "string", pattern: patternForKinds(kinds) };
      parameters.push({ key: paramKey, name: paramKey, in: "path" });
    }
    const query = new Map<string, { types: Set<JsonType>; multiple: boolean }>();
    for (const sample of group) for (const item of sample.query) {
      if (!safeKey(item.name)) continue;
      let rule = query.get(item.name);
      if (!rule) {
        if (query.size >= 32) continue;
        rule = { types: new Set(), multiple: false };
        query.set(item.name, rule);
      }
      for (const type of item.types) if (["integer", "boolean", "string"].includes(type)) rule.types.add(type);
      rule.multiple ||= item.multiple;
    }
    for (const [name, rule] of [...query].sort(([a], [b]) => a.localeCompare(b))) {
      let qkey = name;
      for (let index = 1; keys.has(qkey); index++) qkey = "q" + index + "_" + name;
      keys.add(qkey);
      const types = [...rule.types].sort();
      const scalar = { type: types.length > 1 ? types : types[0] ?? "string" };
      properties[qkey] = rule.multiple ? { type: "array", items: scalar, maxItems: 64 } : scalar;
      parameters.push({ key: qkey, name, in: "query" });
    }
    if (hasBody) {
      properties.body = mergeShapes(group.flatMap(trace => trace.requestSchema ? [trace.requestSchema] : []));
      required.push("body");
    }
    const locator = method + " " + route;
    const id = capabilityId(method.toLowerCase() + "-" + route.replace(/\{\{(.*?)\}\}/g, "$1")).slice(0, 88) +
      "-" + createHash("sha256").update(key).digest("hex").slice(0, 12);
    return { id, name: locator, description: "Draft HTTP operation inferred from " + group.length + " observation(s). Review before enabling.",
      safetyLevel: methods.get(method)!, inputSchema: { type: "object", properties, required, additionalProperties: false,
        "x-ec-http": { parameters: parameters.map(param => ({ ...param })), ...(hasBody ? { body: { key: "body", mediaType: "application/json" } } : {}) } },
      binding: { type: "http", method, urlTemplate: origin + route },
      evidence: [evidence("L2-ELECTRON", origin, locator, 0.85, "Observed traffic shape only. No captured credentials or payload values are included.")],
    };
  });
  return validateConnectPackage({ irVersion: "1.0", id: options.id ?? "cdp-http-draft", name: options.name ?? "Captured HTTP Draft",
    version: "1.0.0", description: "Unverified HTTP operations inferred from traffic metadata. Review the target and each operation before registering.",
    sourceType: "deconstructed-app", sessionStrategy: "stateless", exposedProtocols: { cli: false, mcp: false, acp: false }, capabilities });
}

function parseBody(text: unknown): unknown {
  if (typeof text !== "string" || Buffer.byteLength(text) > 64 * 1024) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

export async function captureCdpHttpTraces(options: CdpHttpCaptureOptions): Promise<CapturedHttpTrace[]> {
  const { port, signal, targetId, metadataOnly } = options;
  const durationMs = options.durationMs ?? 5000, maxRequests = options.maxRequests ?? 100;
  if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 30_000 ||
      !Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 500) throw new Error("Invalid CDP durationMs or maxRequests");
  const startup = deadline({ signal }, 4000);
  const pages = (await discoverCdpTargets(port, startup)).filter(target => ["page", "webview"].includes(target.type) &&
    (targetId === undefined || target.id === targetId));
  if (pages.length !== 1) throw new Error("CDP capture requires exactly one selected development page or webview");
  const originUrl = httpUrl(options.allowedOrigin ?? pages[0].url ?? "");
  if (!originUrl || !loopback(originUrl) || (options.allowedOrigin !== undefined && originUrl.href !== originUrl.origin + "/")) {
    throw new Error("CDP capture requires a loopback development origin (set allowedOrigin for file-based Electron pages)");
  }
  const debuggerUrl = new URL(pages[0].webSocketDebuggerUrl);
  if (debuggerUrl.protocol !== "ws:" || !loopback(debuggerUrl) || Number(debuggerUrl.port || 80) !== port ||
    debuggerUrl.username || debuggerUrl.password || !/^\/devtools\/page\/[A-Za-z0-9_.-]+$/.test(debuggerUrl.pathname) || debuggerUrl.search || debuggerUrl.hash) {
    throw new Error("Expected a CDP page WebSocket at the requested loopback port");
  }
  if (debuggerUrl.hostname === "localhost") debuggerUrl.hostname = "127.0.0.1";
  startup.throwIfAborted();
  const socket = new WebSocket(debuggerUrl, { maxPayload: 2 * 1024 * 1024, perMessageDeflate: false, handshakeTimeout: 4000 });
  const output: CapturedHttpTrace[] = [];
  const active = new Map<string, { trace: CapturedHttpTrace; json: boolean; readingBody?: boolean }>();
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }>();
  let seq = 0, accepting = false, enabled = false;
  function send(method: string, params?: object): Promise<Record<string, unknown>> {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }), error => {
        if (error && pending.delete(id)) reject(error);
      });
    });
  }
  let endCapture!: () => void, failCapture!: (error: Error) => void;
  const finished = new Promise<void>((resolve, reject) => { endCapture = resolve; failCapture = reject; });
  void finished.catch(() => undefined);
  const disconnected = () => {
    const error = new Error("CDP connection closed before capture completed");
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    failCapture(error);
  };
  socket.on("error", disconnected).on("close", disconnected);
  socket.on("message", raw => {
    let wire: Record<string, unknown>;
    try { wire = record(JSON.parse(raw.toString())); } catch { return; }
    if (typeof wire.id === "number") {
      const entry = pending.get(wire.id);
      if (!entry) return;
      pending.delete(wire.id);
      if (wire.error) entry.reject(new Error("CDP Network command failed"));
      else entry.resolve(record(wire.result));
      return;
    }
    if (!accepting) return;
    const params = record(wire.params);
    const requestId = params.requestId;
    if (typeof requestId !== "string" || requestId.length > 256) return;
    const current = active.get(requestId);
    if (wire.method === "Network.requestWillBeSent") {
      if (current) {
        active.delete(requestId);
        const status = record(params.redirectResponse).status;
        if (typeof status === "number") current.trace.responseStatus = status;
      }
      const req = record(params.request);
      const url = typeof req.url === "string" ? httpUrl(req.url) : undefined;
      if (output.length < maxRequests && (!params.type || ["XHR", "Fetch", "Document"].some(type => type === params.type)) &&
        typeof req.method === "string" && url?.origin === originUrl.origin) {
        const contentType = metadataOnly ? undefined :
          Object.entries(record(req.headers)).find(([name]) => name.toLowerCase() === "content-type")?.[1];
        const trace = shapeTrace({ url: metadataOnly ? url.origin + url.pathname : url.href, method: req.method,
          requestBody: typeof contentType === "string" && jsonMediaType(contentType) ? parseBody(req.postData) : undefined });
        if (trace) { output.push(trace); active.set(requestId, { trace, json: false }); }
      }
    } else if (current && wire.method === "Network.responseReceived") {
      const response = record(params.response);
      if (typeof response.status === "number") current.trace.responseStatus = response.status;
      current.json = !metadataOnly && typeof response.mimeType === "string" && jsonMediaType(response.mimeType) &&
        (response.url === undefined || (typeof response.url === "string" && httpUrl(response.url)?.origin === originUrl.origin));
    } else if (current && (wire.method === "Network.loadingFinished" || wire.method === "Network.loadingFailed")) {
      if (current.readingBody) return;
      if (wire.method === "Network.loadingFinished" && current.json && typeof params.encodedDataLength === "number" && params.encodedDataLength <= 64 * 1024) {
        current.readingBody = true;
        void send("Network.getResponseBody", { requestId }).then(reply => {
          if (!accepting) return;
          const rawBody = reply.base64Encoded === true && typeof reply.body === "string" && reply.body.length <= 88_000 ?
            Buffer.from(reply.body, "base64").toString("utf8") : reply.body;
          const body = parseBody(rawBody);
          if (body !== undefined) current.trace.responseSchema = schemaShape(body);
        }).catch(() => undefined).finally(() => {
          if (active.get(requestId) === current) active.delete(requestId);
          if (output.length >= maxRequests && !active.size) endCapture();
        });
        return;
      }
      if (wire.method === "Network.loadingFailed" && current.trace.responseStatus === undefined) current.trace.responseStatus = 0;
      active.delete(requestId);
    }
    if (output.length >= maxRequests && !active.size) endCapture();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await untilAborted(new Promise<void>((resolve, reject) => {
      socket.once("open", resolve).once("error", reject).once("close", () => reject(new Error("CDP WebSocket closed during connection")));
    }), startup);
    accepting = true;
    await untilAborted(send("Network.enable", { maxPostDataSize: metadataOnly ? 0 : 64 * 1024, maxResourceBufferSize: 64 * 1024,
      maxTotalBufferSize: 2 * 1024 * 1024 }), startup);
    enabled = true;
    timer = setTimeout(endCapture, durationMs);
    await (signal ? untilAborted(finished, signal) : finished);
    return output;
  } finally {
    accepting = false;
    clearTimeout(timer);
    if (enabled && socket.readyState === WebSocket.OPEN) {
      await untilAborted(send("Network.disable"), AbortSignal.timeout(500)).catch(() => undefined);
    }
    socket.terminate();
  }
}
