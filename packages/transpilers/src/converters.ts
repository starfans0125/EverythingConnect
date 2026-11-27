import { readFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import {
  capabilityId, emptyInput, escapeTemplateLiteral, isSafePathKey, validateConnectPackage,
  type Capability, type ConnectPackage, type JsonSchema, type SafetyLevel,
} from "@everything-connect/ir";

const sensitiveHeader = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;
const staticAssetExt = /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|mp4|webm|mp3|wav)$/i;
const idSegmentPattern = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24}|[0-9A-HJKMNP-TV-Z]{26}|(?:usr|org|proj|doc|msg|ord|inv|req|item|task|file|chat|conv|acct)_[A-Za-z0-9_-]{4,})$/i;

function httpSafety(method: string): SafetyLevel {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return "read-only";
  if (m === "DELETE") return "destructive";
  return "mutating";
}

function inferJsonValueSchema(value: unknown, depth = 0): JsonSchema {
  if (depth > 4 || value === null || value === undefined) return {};
  if (typeof value === "string") return { type: "string" };
  if (typeof value === "boolean") return { type: "boolean" };
  if (typeof value === "number" && Number.isFinite(value)) return { type: Number.isSafeInteger(value) ? "integer" : "number" };
  if (Array.isArray(value)) return { type: "array", items: value.length ? inferJsonValueSchema(value[0], depth + 1) : {} };
  if (typeof value === "object") {
    const props: Record<string, JsonSchema> = Object.create(null);
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 48)) {
      if (!isSafePathKey(k)) continue;
      props[k] = inferJsonValueSchema(v, depth + 1);
    }
    return { type: "object", properties: props, additionalProperties: true };
  }
  return {};
}

function normalizePathAndParams(pathname: string): { template: string; pathParams: string[] } {
  const pathParams: string[] = [];
  let idx = 0;
  const parts = pathname.split("/").map(seg => {
    if (!seg) return "";
    // Preserve existing {param} or :param placeholders
    const brace = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(seg);
    if (brace) { pathParams.push(brace[1]); return "{{" + brace[1] + "}}"; }
    const colon = /^:([A-Za-z_][A-Za-z0-9_]*)$/.exec(seg);
    if (colon) { pathParams.push(colon[1]); return "{{" + colon[1] + "}}"; }
    if (idSegmentPattern.test(seg)) {
      const name = idx++ === 0 ? "id" : "id" + idx;
      pathParams.push(name);
      return "{{" + name + "}}";
    }
    return seg;
  });
  return { template: parts.join("/") || "/", pathParams };
}

function buildHttpCapability(spec: {
  idHint?: string;
  name?: string;
  description?: string;
  method: string;
  rawUrl: string;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  jsonBody?: unknown;
  optionalBodyKeys?: ReadonlySet<string>;
  rawBody?: string;
  sourceLocator: string;
}): Capability {
  const parsed = new URL(spec.rawUrl);
  const { template, pathParams } = normalizePathAndParams(parsed.pathname);
  const properties: Record<string, JsonSchema> = Object.create(null);
  const required: string[] = [];
  for (const p of pathParams) {
    properties[p] = { type: "string", minLength: 1 };
    required.push(p);
  }
  const allQuery = new Map<string, string>();
  for (const [k, v] of parsed.searchParams.entries()) allQuery.set(k, v);
  for (const [k, v] of Object.entries(spec.queryParams ?? {})) allQuery.set(k, v);

  const httpParameters: Array<{ key: string; name: string; in: "query" | "path" }> = [];
  for (const p of pathParams) {
    httpParameters.push({ key: p, name: p, in: "path" });
  }
  for (const [k, v] of allQuery) {
    if (!isSafePathKey(k)) continue;
    const paramKey = Object.hasOwn(properties, k) ? "query_" + k : k;
    properties[paramKey] = { type: "string", ...(v ? { default: v } : {}) };
    httpParameters.push({ key: paramKey, name: k, in: "query" });
  }
  const urlTemplate = parsed.origin + template;

  const safeHeaders: Record<string, string> = {};
  for (const [hk, hv] of Object.entries(spec.headers ?? {})) {
    const trimmed = hk.trim();
    if (!trimmed || sensitiveHeader.test(trimmed)) continue;
    safeHeaders[trimmed] = hv;
  }

  let bodyTemplate: Record<string, unknown> | string | undefined;
  if (spec.jsonBody && typeof spec.jsonBody === "object" && !Array.isArray(spec.jsonBody)) {
    const templateObj: Record<string, unknown> = {};
    const optionalBodyKeys = spec.optionalBodyKeys ?? new Set<string>();
    for (const [bk, bv] of Object.entries(spec.jsonBody as Record<string, unknown>).slice(0, 48)) {
      if (!isSafePathKey(bk)) continue;
      const paramKey = Object.hasOwn(properties, bk) ? "body_" + bk : bk;
      properties[paramKey] = inferJsonValueSchema(bv);
      if (optionalBodyKeys.has(bk)) {
        templateObj["?" + bk] = { $ec: paramKey };
      } else {
        required.push(paramKey);
        templateObj[bk] = { $ec: paramKey };
      }
    }
    bodyTemplate = templateObj;
  } else if (spec.rawBody !== undefined && spec.rawBody.length > 0) {
    properties.body = { type: "string" };
    required.push("body");
    bodyTemplate = "{{body}}";
  }

  const method = spec.method.toUpperCase();
  const pathSlug = parsed.pathname.split("/").filter(Boolean).filter(s => !idSegmentPattern.test(s) && !/^[:{]/.test(s)).slice(-2).join("-") || "root";
  const id = capabilityId((spec.idHint ?? (method.toLowerCase() + "-" + pathSlug)).toLowerCase());
  const inputSchema: JsonSchema = Object.keys(properties).length
    ? {
        type: "object",
        properties,
        ...(required.length ? { required: [...new Set(required)] } : {}),
        additionalProperties: false,
        ...(httpParameters.length ? { "x-ec-http": { parameters: httpParameters } } : {}),
      }
    : emptyInput;

  return {
    id,
    name: spec.name ?? (method + " " + parsed.pathname),
    description: spec.description ?? ("HTTP " + method + " request to " + parsed.origin + parsed.pathname),
    safetyLevel: httpSafety(method),
    inputSchema,
    binding: {
      type: "http",
      method: method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      urlTemplate,
      ...(Object.keys(safeHeaders).length ? { headers: safeHeaders } : {}),
      ...(bodyTemplate !== undefined ? { bodyTemplate: bodyTemplate as never } : {}),
    },
    evidence: [{
      layer: "L0-PROTOCOL",
      source: spec.sourceLocator,
      locator: method + " " + parsed.origin + parsed.pathname,
      confidence: 0.9,
      verifiedAt: new Date().toISOString(),
    }],
  };
}

function tokenizeShell(command: string): string[] {
  const normalized = command.replace(/\\\r?\n/g, " ");
  const tokens: string[] = [];
  let cur = "";
  let inToken = false;
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (/\s/.test(ch)) {
      if (inToken) { tokens.push(cur); cur = ""; inToken = false; }
      i++; continue;
    }
    if (ch === "'" || (ch === "$" && normalized[i + 1] === "'")) {
      const ansi = ch === "$";
      i += ansi ? 2 : 1;
      inToken = true;
      while (i < normalized.length && normalized[i] !== "'") {
        if (ansi && normalized[i] === "\\" && i + 1 < normalized.length) {
          const next = normalized[++i];
          cur += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next;
        } else cur += normalized[i];
        i++;
      }
      i++; continue;
    }
    if (ch === "\"") {
      i++;
      inToken = true;
      while (i < normalized.length && normalized[i] !== "\"") {
        if (normalized[i] === "\\" && i + 1 < normalized.length) cur += normalized[++i];
        else cur += normalized[i];
        i++;
      }
      i++; continue;
    }
    if (ch === "\\" && i + 1 < normalized.length) { cur += normalized[++i]; inToken = true; i++; continue; }
    cur += ch; inToken = true; i++;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

/** Compile one or more real `curl` commands (e.g. from DevTools "Copy as cURL") into a validated ConnectIR package. */
export function ingestCurl(curlSource: string, options: { id?: string; name?: string } = {}): ConnectPackage {
  const trimmed = curlSource.trim();
  if (!trimmed) throw new Error("Empty cURL input");
  // Split multiple curl invocations while preserving line-continued single commands.
  const flattened = trimmed.replace(/\\\r?\n/g, " ");
  const segments = flattened.split(/(?:^|\n|\s*(?:&&|;)\s*)(?=\s*curl\b)/i).map(s => s.trim()).filter(Boolean);
  const capabilities: Capability[] = [];
  const usedIds = new Set<string>();
  let hostLabel = "curl-api";

  for (const seg of segments.slice(0, 64)) {
    const tokens = tokenizeShell(seg);
    const startIdx = tokens.findIndex(t => t === "curl" || t.endsWith("/curl"));
    if (startIdx < 0) continue;
    let method: string | undefined;
    let url: string | undefined;
    const headers: Record<string, string> = {};
    const dataParts: string[] = [];
    let forceGet = false;

    for (let i = startIdx + 1; i < tokens.length; i++) {
      const tok = tokens[i];
      const next = () => tokens[++i] ?? "";
      if (tok === "-X" || tok === "--request") method = next().toUpperCase();
      else if (tok === "-H" || tok === "--header") {
        const hdr = next();
        const sep = hdr.indexOf(":");
        if (sep > 0) headers[hdr.slice(0, sep).trim()] = hdr.slice(sep + 1).trim();
      } else if (tok === "-d" || tok === "--data" || tok === "--data-raw" || tok === "--data-binary" || tok === "--data-urlencode") {
        dataParts.push(next());
      } else if (tok === "--json") {
        headers["Content-Type"] = "application/json";
        dataParts.push(next());
      } else if (tok === "-G" || tok === "--get") {
        forceGet = true;
      } else if (tok === "--url") {
        url = next();
      } else if (tok === "-u" || tok === "--user" || tok === "-A" || tok === "--user-agent" || tok === "-b" || tok === "--cookie" || tok === "-o" || tok === "--output") {
        next(); // Skip credential/cookie/output arguments safely.
      } else if (!tok.startsWith("-") && /^https?:\/\//i.test(tok)) {
        url = tok;
      }
    }
    if (!url) continue;
    const parsedUrl = new URL(url);
    if (hostLabel === "curl-api") hostLabel = parsedUrl.hostname.replace(/^www\./, "");
    const rawData = dataParts.join("&");
    const effectiveMethod = forceGet ? "GET" : (method ?? (rawData ? "POST" : "GET"));
    let jsonBody: unknown;
    let rawBody: string | undefined;
    if (rawData && !forceGet) {
      try { jsonBody = JSON.parse(rawData); }
      catch { rawBody = rawData; }
    }
    const cap = buildHttpCapability({
      method: effectiveMethod,
      rawUrl: url,
      headers,
      jsonBody,
      rawBody,
      sourceLocator: "curl-import",
    });
    let id = cap.id;
    for (let suffix = 2; usedIds.has(id); suffix++) id = cap.id + "-" + suffix;
    usedIds.add(id);
    capabilities.push({ ...cap, id });
  }

  if (!capabilities.length) throw new Error("No valid HTTP curl command found in input");
  const pkgId = capabilityId((options.id ?? hostLabel).toLowerCase());
  return validateConnectPackage({
    irVersion: "1.0",
    id: pkgId,
    name: options.name ?? hostLabel,
    version: "1.0.0",
    description: "HTTP ConnectIR package compiled from cURL commands (" + capabilities.length + " endpoint(s)).",
    sourceType: "openapi",
    sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities,
  });
}

/** Compile a browser/Charles/Proxyman `.har` HTTP Archive into a deduplicated, secret-stripped ConnectIR package. */
export function ingestHar(raw: string | object, options: { id?: string; name?: string; maxOperations?: number } = {}): ConnectPackage {
  const doc = (typeof raw === "string" ? JSON.parse(raw) : raw) as { log?: { entries?: unknown[] } };
  const entries = doc?.log?.entries;
  if (!Array.isArray(entries)) throw new Error("Invalid HAR archive: expected log.entries[]");
  const maxOps = options.maxOperations ?? 80;
  type HarObservation = {
    method: string;
    rawUrl: string;
    headers: Record<string, string>;
    jsonBody?: Record<string, unknown>;
    rawBody?: string;
  };
  const routeGroups = new Map<string, HarObservation[]>();
  let hostLabel = "har-api";

  for (const item of entries) {
    const req = (item as { request?: { method?: string; url?: string; headers?: { name?: string; value?: string }[]; postData?: { text?: string; mimeType?: string } } })?.request;
    if (!req?.url || !req.method || !/^https?:\/\//i.test(req.url)) continue;
    let parsed: URL;
    try { parsed = new URL(req.url); } catch { continue; }
    if (staticAssetExt.test(parsed.pathname)) continue;
    const method = req.method.toUpperCase();
    if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) continue;
    if (hostLabel === "har-api") hostLabel = parsed.hostname.replace(/^www\./, "");

    const { template } = normalizePathAndParams(parsed.pathname);
    const key = method + " " + parsed.origin + template;
    if (!routeGroups.has(key) && routeGroups.size >= maxOps) continue;

    const headers: Record<string, string> = {};
    for (const h of req.headers ?? []) {
      if (h.name && h.value && !sensitiveHeader.test(h.name) && !h.name.startsWith(":")) {
        if (/^(?:content-type|accept)$/i.test(h.name)) headers[h.name] = h.value;
      }
    }
    let jsonBody: Record<string, unknown> | undefined;
    let rawBody: string | undefined;
    if (req.postData?.text) {
      try {
        const parsedBody = JSON.parse(req.postData.text);
        if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
          jsonBody = parsedBody as Record<string, unknown>;
        } else {
          rawBody = req.postData.text;
        }
      } catch { rawBody = req.postData.text; }
    }
    const list = routeGroups.get(key) ?? [];
    if (list.length < 16) list.push({ method, rawUrl: req.url, headers, jsonBody, rawBody });
    routeGroups.set(key, list);
  }

  const dedup = new Map<string, Capability>();
  for (const [key, group] of routeGroups) {
    const first = group[0];
    let mergedBody: Record<string, unknown> | undefined;
    const optionalBodyKeys = new Set<string>();
    const jsonSamples = group.map(g => g.jsonBody).filter((b): b is Record<string, unknown> => Boolean(b));
    if (jsonSamples.length > 0) {
      mergedBody = {};
      for (const sample of jsonSamples) {
        for (const [bk, bv] of Object.entries(sample)) {
          if (!(bk in mergedBody)) mergedBody[bk] = bv;
        }
      }
      if (jsonSamples.length > 1) {
        for (const bk of Object.keys(mergedBody)) {
          if (!jsonSamples.every(s => Object.hasOwn(s, bk) && s[bk] !== undefined)) {
            optionalBodyKeys.add(bk);
          }
        }
      }
    }
    dedup.set(key, buildHttpCapability({
      method: first.method,
      rawUrl: first.rawUrl,
      headers: first.headers,
      jsonBody: mergedBody,
      optionalBodyKeys,
      rawBody: mergedBody ? undefined : first.rawBody,
      sourceLocator: "har-import",
    }));
  }

  const capabilities: Capability[] = [];
  const usedIds = new Set<string>();
  for (const cap of dedup.values()) {
    let id = cap.id;
    for (let suffix = 2; usedIds.has(id); suffix++) id = cap.id + "-" + suffix;
    usedIds.add(id);
    capabilities.push({ ...cap, id });
  }
  if (!capabilities.length) throw new Error("No API HTTP requests found in HAR archive");
  const pkgId = capabilityId((options.id ?? hostLabel).toLowerCase());
  return validateConnectPackage({
    irVersion: "1.0",
    id: pkgId,
    name: options.name ?? (hostLabel + " (HAR)"),
    version: "1.0.0",
    description: "HTTP ConnectIR package compiled from HAR archive (" + capabilities.length + " unique API route(s), cookies/auth stripped).",
    sourceType: "openapi",
    sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities,
  });
}

/** Compile a Postman Collection v2.0 / v2.1 JSON into a validated ConnectIR package. */
export function ingestPostman(raw: string | object, options: { id?: string; name?: string } = {}): ConnectPackage {
  const doc = (typeof raw === "string" ? JSON.parse(raw) : raw) as {
    info?: { name?: string; description?: string; schema?: string };
    variable?: { key?: string; value?: string }[];
    item?: unknown[];
  };
  if (!doc?.info || !Array.isArray(doc.item)) throw new Error("Invalid Postman Collection: expected info and item[]");
  const vars = new Map<string, string>();
  for (const v of doc.variable ?? []) if (v.key && v.value) vars.set(v.key, v.value);
  const expandVars = (text: string) => text.replace(/\{\{([^}]+)\}\}/g, (_, k) => vars.get(k.trim()) ?? "https://api.example.com");

  const capabilities: Capability[] = [];
  const usedIds = new Set<string>();
  const walk = (items: unknown[], folder: string[]) => {
    for (const rawItem of items) {
      if (capabilities.length >= 120 || !rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as {
        name?: string;
        item?: unknown[];
        request?: {
          method?: string;
          description?: string;
          header?: { key?: string; value?: string; disabled?: boolean }[];
          url?: string | { raw?: string; protocol?: string; host?: string[] | string; path?: string[] | string; query?: { key?: string; value?: string; disabled?: boolean }[] };
          body?: { mode?: string; raw?: string };
        };
      };
      if (Array.isArray(item.item)) {
        walk(item.item, item.name ? [...folder, item.name] : folder);
        continue;
      }
      const req = item.request;
      if (!req) continue;
      let rawUrl = "";
      if (typeof req.url === "string") rawUrl = expandVars(req.url);
      else if (req.url?.raw) rawUrl = expandVars(req.url.raw);
      else if (req.url) {
        const host = Array.isArray(req.url.host) ? req.url.host.join(".") : (req.url.host ?? "api.example.com");
        const path = Array.isArray(req.url.path) ? req.url.path.join("/") : (req.url.path ?? "");
        rawUrl = expandVars((req.url.protocol ?? "https") + "://" + host + "/" + path);
      }
      if (!/^https?:\/\//i.test(rawUrl)) continue;
      const method = (req.method ?? "GET").toUpperCase();
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) continue;
      const headers: Record<string, string> = {};
      for (const h of req.header ?? []) {
        if (!h.disabled && h.key && h.value && !sensitiveHeader.test(h.key)) headers[h.key] = h.value;
      }
      const queryParams: Record<string, string> = {};
      if (typeof req.url === "object" && Array.isArray(req.url?.query)) {
        for (const q of req.url.query) if (!q.disabled && q.key) queryParams[q.key] = q.value ?? "";
      }
      let jsonBody: unknown;
      let rawBody: string | undefined;
      if (req.body?.mode === "raw" && req.body.raw) {
        try { jsonBody = JSON.parse(req.body.raw); }
        catch { rawBody = req.body.raw; }
      }
      const label = [...folder, item.name].filter(Boolean).join(" / ") || undefined;
      const cap = buildHttpCapability({
        idHint: item.name ?? label,
        name: label,
        description: typeof req.description === "string" ? req.description : undefined,
        method, rawUrl, headers, queryParams, jsonBody, rawBody, sourceLocator: "postman-collection",
      });
      let id = cap.id;
      for (let suffix = 2; usedIds.has(id); suffix++) id = cap.id + "-" + suffix;
      usedIds.add(id);
      capabilities.push({ ...cap, id });
    }
  };
  walk(doc.item, []);
  if (!capabilities.length) throw new Error("No executable HTTP requests found in Postman Collection");
  const name = options.name ?? doc.info.name ?? "Postman Collection";
  return validateConnectPackage({
    irVersion: "1.0",
    id: capabilityId((options.id ?? name).toLowerCase()),
    name,
    version: "1.0.0",
    description: doc.info.description ?? ("HTTP ConnectIR package compiled from Postman Collection (" + capabilities.length + " request(s))."),
    sourceType: "openapi",
    sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities,
  });
}

/** Compile a local Shell (.sh), Python (.py), Node (.mjs/.js), or AppleScript (.applescript/.jxa) script into ConnectIR. */
export async function ingestScriptFile(scriptPath: string, options: { id?: string; name?: string } = {}): Promise<ConnectPackage> {
  const fullPath = resolve(scriptPath);
  const ext = extname(fullPath).toLowerCase();
  const content = await readFile(fullPath, "utf8");
  const base = basename(fullPath, ext);
  const properties: Record<string, JsonSchema> = Object.create(null);
  const required: string[] = [];
  const flagArgs: string[] = [];

  // 1. Parse explicit `# @param name [string|integer|boolean] description`, `// @param ...`, or `REM @param ...` annotations
  for (const match of content.matchAll(/^[ \t]*(?:#|\/\/|--|::|REM\b)[ \t]*@param[ \t]+([A-Za-z_][A-Za-z0-9_-]*)(?:[ \t]+\[(string|integer|number|boolean)\])?(?:[ \t]+(.*))?$/gim)) {
    const [, rawName, rawType, desc] = match;
    const key = rawName.replace(/-/g, "_");
    if (!isSafePathKey(key) || Object.hasOwn(properties, key)) continue;
    const type = (rawType ?? "string") as "string" | "integer" | "number" | "boolean";
    properties[key] = { type, ...(desc?.trim() ? { description: desc.trim() } : {}) };
    required.push(key);
    flagArgs.push((ext === ".ps1" ? "-" : "--") + rawName, "{{" + key + "}}");
  }

  // 2. Auto-detect Python argparse `--flag` arguments
  if (ext === ".py") {
    for (const match of content.matchAll(/\.add_argument\([^)]*['"]--([A-Za-z][A-Za-z0-9_-]*)['"][^)]*\)/g)) {
      const flag = match[1];
      const key = flag.replace(/-/g, "_");
      if (!isSafePathKey(key) || Object.hasOwn(properties, key)) continue;
      const snippet = match[0];
      const isBool = /action\s*=\s*['"]store_(?:true|false)['"]/.test(snippet);
      const isInt = /type\s*=\s*int\b/.test(snippet);
      properties[key] = { type: isBool ? "boolean" : isInt ? "integer" : "string" };
      if (/required\s*=\s*True/.test(snippet)) required.push(key);
      flagArgs.push(isBool ? "{{?" + key + ":--" + flag + "}}" : "{{?" + key + ":--" + flag + "={{" + key + "}}}}");
    }
  }

  // 3. Auto-detect PowerShell `param([string]$Name, [int]$Count, [switch]$Force)` parameters
  if (ext === ".ps1") {
    const paramBlock = /\bparam\s*\(([\s\S]*?)\)/i.exec(content)?.[1];
    if (paramBlock) {
      for (const match of paramBlock.matchAll(/(?:\[([A-Za-z0-9_.]+)\]\s*)?\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
        const rawType = (match[1] ?? "string").toLowerCase();
        const paramName = match[2];
        if (!isSafePathKey(paramName) || Object.hasOwn(properties, paramName)) continue;
        const isSwitch = rawType === "switch" || rawType === "bool" || rawType === "boolean";
        const isInt = rawType === "int" || rawType === "int32" || rawType === "int64" || rawType === "long";
        const isNum = rawType === "double" || rawType === "float" || rawType === "decimal";
        properties[paramName] = { type: isSwitch ? "boolean" : isInt ? "integer" : isNum ? "number" : "string" };
        if (isSwitch) {
          flagArgs.push("{{?" + paramName + ":-" + paramName + "}}");
        } else {
          required.push(paramName);
          flagArgs.push("-" + paramName, "{{" + paramName + "}}");
        }
      }
    }
  }

  let binary: string;
  let prefixArgs: string[];
  if (ext === ".py") { binary = process.platform === "win32" ? "python" : "python3"; prefixArgs = [fullPath]; }
  else if (ext === ".mjs" || ext === ".js") { binary = process.execPath; prefixArgs = [fullPath]; }
  else if (ext === ".sh" || ext === ".bash" || ext === ".zsh") {
    binary = ext === ".sh" && process.platform !== "win32" ? "/bin/sh" : ext.slice(1);
    prefixArgs = [fullPath];
  }
  else if (ext === ".ps1") {
    binary = process.platform === "win32" ? "powershell.exe" : "pwsh";
    prefixArgs = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", fullPath];
  } else if (ext === ".bat" || ext === ".cmd") {
    binary = process.execPath;
    prefixArgs = [
      "--input-type=commonjs",
      "-e",
      "const{spawnSync}=require('node:child_process');const r=spawnSync(process.argv[1],process.argv.slice(2),{stdio:'inherit',shell:process.platform==='win32',windowsHide:true});process.exit(r.status??1);",
      "--",
      fullPath,
    ];
  } else if (ext === ".applescript" || ext === ".scpt") { binary = "/usr/bin/osascript"; prefixArgs = [fullPath]; }
  else if (ext === ".jxa") { binary = "/usr/bin/osascript"; prefixArgs = ["-l", "JavaScript", fullPath]; }
  else throw new Error("Unsupported script extension: " + ext);

  const hasParams = Object.keys(properties).length > 0;
  const inputSchema: JsonSchema = hasParams
    ? { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false }
    : { type: "object", properties: { args: { type: "array", items: { type: "string" }, description: "Optional CLI arguments" } }, additionalProperties: false };

  const argsTemplate = [...prefixArgs.map(escapeTemplateLiteral), ...(hasParams ? flagArgs : ["{{...args}}"])];
  const cap: Capability = {
    id: "run-" + capabilityId(base.toLowerCase()),
    name: "Run " + basename(fullPath),
    description: "Execute local script " + basename(fullPath) + " natively.",
    safetyLevel: "mutating",
    inputSchema,
    binding: { type: "exec", binary, argsTemplate },
    evidence: [{
      layer: "L1-SYSTEM", source: fullPath, locator: "script:" + ext.slice(1),
      confidence: 0.95, verifiedAt: new Date().toISOString(),
    }],
  };

  const name = options.name ?? base;
  return validateConnectPackage({
    irVersion: "1.0",
    id: capabilityId((options.id ?? name).toLowerCase()),
    name,
    version: "1.0.0",
    description: "ConnectIR package compiled from local script " + basename(fullPath),
    sourceType: "custom",
    sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities: [cap],
  });
}

/** Fast structural JS pretty-printer / deminifier for inspecting minified Electron .asar bundles without external tools. */
export function formatMinifiedJs(source: string, maxBytes = 2 * 1024 * 1024): string {
  if (Buffer.byteLength(source, "utf8") > maxBytes) {
    throw new Error("Input JS exceeds formatter limit (" + maxBytes + " bytes)");
  }
  const out: string[] = [];
  let indent = 0;
  let i = 0;
  let parenDepth = 0;
  const pad = () => "  ".repeat(Math.min(indent, 24));

  while (i < source.length) {
    const ch = source[i];
    // Preserve strings and template literals verbatim
    if (ch === "'" || ch === "\"" || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === "\\") { j += 2; continue; }
        if (source[j] === quote) { j++; break; }
        j++;
      }
      out.push(source.slice(i, j));
      i = j; continue;
    }
    // Preserve line/block comments verbatim
    if (ch === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      const slice = end < 0 ? source.slice(i) : source.slice(i, end + 1);
      out.push(slice);
      i += slice.length; continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const slice = end < 0 ? source.slice(i) : source.slice(i, end + 2);
      out.push(slice);
      i += slice.length; continue;
    }
    if (ch === "(") { parenDepth++; out.push(ch); i++; continue; }
    if (ch === ")") { parenDepth = Math.max(0, parenDepth - 1); out.push(ch); i++; continue; }
    if (ch === "{") {
      indent++;
      out.push(" {\n", pad());
      i++;
      while (i < source.length && (source[i] === " " || source[i] === "\t" || source[i] === "\n" || source[i] === "\r")) i++;
      continue;
    }
    if (ch === "}") {
      indent = Math.max(0, indent - 1);
      out.push("\n", pad(), "}");
      i++;
      if (source[i] !== ";" && source[i] !== "," && source[i] !== ")" && source[i] !== "." && source[i] !== undefined) {
        out.push("\n", pad());
      }
      continue;
    }
    if (ch === ";" && parenDepth === 0) {
      out.push(";\n", pad());
      i++;
      while (i < source.length && (source[i] === " " || source[i] === "\t" || source[i] === "\n" || source[i] === "\r")) i++;
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("").replace(/\n[ \t]+\n/g, "\n").trim() + "\n";
}
