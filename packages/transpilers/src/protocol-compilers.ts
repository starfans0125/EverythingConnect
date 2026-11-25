import { access, readdir, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import {
  capabilityId, emptyInput, isSafePathKey, parseStructuredDocument, validateConnectPackage,
  type Capability, type ConnectPackage, type Evidence, type JsonSchema, type SafetyLevel,
} from "@everything-connect/ir";
import { ingestCli, ingestMcp } from "./ingest.js";
import { ingestOpenApi } from "./openapi.js";
import { ingestScriptFile } from "./converters.js";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

function compilerEvidence(source: string, locator: string, notes?: string): Evidence {
  return { layer: "L0-PROTOCOL", source, locator, confidence: 0.96, verifiedAt: new Date().toISOString(), notes };
}

function inferOperationSafety(name: string, defaultMutating: SafetyLevel = "mutating"): SafetyLevel {
  const lower = name.toLowerCase();
  const camel = name ? name[0].toLowerCase() + name.slice(1) : "";
  if (/^(?:get|list|search|find|query|fetch|read|count|check|verify|inspect|describe|ping|health|status|lookup|watch)\b/.test(lower) ||
      /^(?:get|list|search|find|query|fetch|read|count|check|verify|inspect|describe|ping|health|status|lookup)[A-Z_-]/.test(camel)) {
    return "read-only";
  }
  if (/(?:delete|remove|destroy|drop|purge|wipe|revoke|kill|terminate|clear|reset)/i.test(lower)) {
    return "destructive";
  }
  return defaultMutating;
}

// ============================================================================
// 1. GraphQL Compiler (SDL `.graphql`/`.gql` + Introspection JSON)
// ============================================================================

interface GqlFieldDef {
  name: string;
  description?: string;
  args: { name: string; typeName: string; required: boolean; isList: boolean; defaultValue?: unknown }[];
  returnType: string;
}

function gqlScalarToSchema(typeName: string, enums: ReadonlyMap<string, string[]>, inputs: ReadonlyMap<string, JsonSchema>, depth = 0): JsonSchema {
  if (depth > 6) return {};
  switch (typeName) {
    case "Int": return { type: "integer" };
    case "Float": return { type: "number" };
    case "Boolean": return { type: "boolean" };
    case "String":
    case "ID": return { type: "string" };
    default: {
      if (enums.has(typeName)) return { type: "string", enum: enums.get(typeName)! };
      if (inputs.has(typeName)) return structuredClone(inputs.get(typeName)!);
      return { type: "object", additionalProperties: true };
    }
  }
}

function parseGqlTypeRef(raw: string): { baseName: string; required: boolean; isList: boolean; rawGql: string } {
  const trimmed = raw.trim();
  const required = trimmed.endsWith("!");
  const core = required ? trimmed.slice(0, -1).trim() : trimmed;
  const isList = core.startsWith("[") && core.endsWith("]");
  const inner = isList ? core.slice(1, -1).replace(/!$/, "").trim() : core;
  return { baseName: inner, required, isList, rawGql: trimmed };
}

function stripGqlComments(sdl: string): string {
  // Remove # line comments outside triple-quoted or single-line strings
  return sdl.replace(/"""[\s\S]*?"""/g, " ").replace(/#[^\r\n]*/g, "");
}

function extractBalancedBlock(source: string, openBraceIdx: number): { body: string; endIdx: number } | undefined {
  let depth = 0;
  for (let i = openBraceIdx; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return { body: source.slice(openBraceIdx + 1, i), endIdx: i + 1 };
    }
  }
  return undefined;
}

export interface GraphqlIngestOptions {
  endpoint?: string;
  id?: string;
  name?: string;
  headers?: Record<string, string>;
}

export function looksLikeGraphqlIntrospection(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as { __schema?: unknown; data?: { __schema?: unknown } };
  const schema = obj.__schema ?? obj.data?.__schema;
  return Boolean(schema && typeof schema === "object" && Array.isArray((schema as { types?: unknown }).types));
}

export function ingestGraphql(sourceOrObject: string | object, options: GraphqlIngestOptions = {}): ConnectPackage {
  const endpoint = options.endpoint ?? "http://127.0.0.1:4000/graphql";
  const parsedEndpoint = new URL(endpoint);
  if (!["http:", "https:"].includes(parsedEndpoint.protocol)) throw new Error("GraphQL endpoint must be HTTP(S)");

  const enums = new Map<string, string[]>();
  const inputTypes = new Map<string, JsonSchema>();
  const objectScalarLeaves = new Map<string, string[]>();
  const queries: (GqlFieldDef & { rawArgs: Map<string, string> })[] = [];
  const mutations: (GqlFieldDef & { rawArgs: Map<string, string> })[] = [];

  let asJson: unknown;
  if (typeof sourceOrObject === "object") {
    asJson = sourceOrObject;
  } else if (sourceOrObject.trim().startsWith("{")) {
    try { asJson = JSON.parse(sourceOrObject); } catch { /* Parse as SDL below */ }
  }

  if (asJson && looksLikeGraphqlIntrospection(asJson)) {
    const root = asJson as { __schema?: Record<string, unknown>; data?: { __schema?: Record<string, unknown> } };
    const schema = (root.__schema ?? root.data?.__schema) as {
      queryType?: { name?: string };
      mutationType?: { name?: string };
      types?: Array<{
        kind?: string;
        name?: string;
        description?: string;
        enumValues?: Array<{ name: string }>;
        inputFields?: Array<{ name: string; type: unknown }>;
        fields?: Array<{ name: string; description?: string; args?: Array<{ name: string; type: unknown }>; type: unknown }>;
      }>;
    };
    const unwrapIntrospectionType = (t: unknown): { baseName: string; required: boolean; isList: boolean; rawGql: string } => {
      const walk = (node: unknown): { baseName: string; isList: boolean; gql: string } => {
        if (!node || typeof node !== "object") return { baseName: "String", isList: false, gql: "String" };
        const n = node as { kind?: string; name?: string; ofType?: unknown };
        if (n.kind === "NON_NULL") {
          const inner = walk(n.ofType);
          return { ...inner, gql: inner.gql + "!" };
        }
        if (n.kind === "LIST") {
          const inner = walk(n.ofType);
          return { baseName: inner.baseName, isList: true, gql: `[${inner.gql}]` };
        }
        const name = n.name ?? "String";
        return { baseName: name, isList: false, gql: name };
      };
      const res = walk(t);
      return { baseName: res.baseName, required: res.gql.endsWith("!"), isList: res.isList, rawGql: res.gql };
    };

    const types = schema.types ?? [];
    for (const t of types) {
      if (!t.name || t.name.startsWith("__")) continue;
      if (t.kind === "ENUM" && t.enumValues?.length) {
        enums.set(t.name, t.enumValues.map(e => e.name));
      }
    }
    for (const t of types) {
      if (!t.name || t.name.startsWith("__")) continue;
      if (t.kind === "INPUT_OBJECT" && t.inputFields) {
        const props: Record<string, JsonSchema> = {};
        const req: string[] = [];
        for (const f of t.inputFields) {
          if (!isSafePathKey(f.name)) continue;
          const info = unwrapIntrospectionType(f.type);
          const itemSchema = gqlScalarToSchema(info.baseName, enums, inputTypes, 1);
          props[f.name] = info.isList ? { type: "array", items: itemSchema } : itemSchema;
          if (info.required) req.push(f.name);
        }
        inputTypes.set(t.name, { type: "object", properties: props, ...(req.length ? { required: req } : {}), additionalProperties: false });
      } else if (t.kind === "OBJECT" && t.fields && t.name !== schema.queryType?.name && t.name !== schema.mutationType?.name) {
        const scalars = t.fields
          .filter(f => {
            const info = unwrapIntrospectionType(f.type);
            return ["String", "ID", "Int", "Float", "Boolean"].includes(info.baseName) || enums.has(info.baseName);
          })
          .map(f => f.name)
          .slice(0, 12);
        if (scalars.length) objectScalarLeaves.set(t.name, scalars);
      }
    }
    const collectRoot = (typeName: string | undefined, dest: typeof queries) => {
      if (!typeName) return;
      const found = types.find(t => t.name === typeName);
      for (const f of found?.fields ?? []) {
        if (f.name.startsWith("__")) continue;
        const rawArgs = new Map<string, string>();
        const args = (f.args ?? []).map(a => {
          const info = unwrapIntrospectionType(a.type);
          rawArgs.set(a.name, info.rawGql);
          return { name: a.name, typeName: info.baseName, required: info.required, isList: info.isList };
        });
        const ret = unwrapIntrospectionType(f.type);
        dest.push({ name: f.name, description: f.description, args, returnType: ret.baseName, rawArgs });
      }
    };
    collectRoot(schema.queryType?.name ?? "Query", queries);
    collectRoot(schema.mutationType?.name ?? "Mutation", mutations);
  } else {
    const sdl = stripGqlComments(String(sourceOrObject));
    const headerRegex = /\b(extend\s+)?(type|input|enum)\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/g;
    const rawBlocks: { kind: string; name: string; body: string }[] = [];
    let m: RegExpExecArray | null;
    while ((m = headerRegex.exec(sdl)) !== null) {
      const openIdx = m.index + m[0].length - 1;
      const extracted = extractBalancedBlock(sdl, openIdx);
      if (!extracted) break;
      rawBlocks.push({ kind: m[2], name: m[3], body: extracted.body });
      headerRegex.lastIndex = extracted.endIdx;
    }

    for (const blk of rawBlocks) {
      if (blk.kind === "enum") {
        const vals = blk.body.split(/[\s,]+/).map(v => v.trim()).filter(v => /^[A-Za-z_][A-Za-z0-9_]*$/.test(v) && !["true", "false", "null"].includes(v));
        if (vals.length) enums.set(blk.name, vals);
      }
    }
    for (const blk of rawBlocks) {
      if (blk.kind === "input") {
        const props: Record<string, JsonSchema> = {};
        const req: string[] = [];
        for (const fm of blk.body.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^\n,=]+)/g)) {
          const fname = fm[1];
          if (!isSafePathKey(fname)) continue;
          const info = parseGqlTypeRef(fm[2]);
          const base = gqlScalarToSchema(info.baseName, enums, inputTypes, 1);
          props[fname] = info.isList ? { type: "array", items: base } : base;
          if (info.required) req.push(fname);
        }
        inputTypes.set(blk.name, { type: "object", properties: props, ...(req.length ? { required: req } : {}), additionalProperties: false });
      } else if (blk.kind === "type" && blk.name !== "Query" && blk.name !== "Mutation" && blk.name !== "Subscription") {
        const leaves: string[] = [];
        for (const fm of blk.body.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*:\s*([[\]A-Za-z0-9_!]+)/g)) {
          const info = parseGqlTypeRef(fm[2]);
          if (["String", "ID", "Int", "Float", "Boolean"].includes(info.baseName) || enums.has(info.baseName)) {
            leaves.push(fm[1]);
          }
        }
        if (leaves.length) objectScalarLeaves.set(blk.name, leaves.slice(0, 12));
      }
    }
    for (const blk of rawBlocks) {
      if (blk.kind !== "type" || (blk.name !== "Query" && blk.name !== "Mutation")) continue;
      const dest = blk.name === "Query" ? queries : mutations;
      const fieldRegex = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?\s*:\s*([[\]A-Za-z0-9_!]+)/g;
      for (const fm of blk.body.matchAll(fieldRegex)) {
        const fname = fm[1];
        const argSource = fm[2] ?? "";
        const retInfo = parseGqlTypeRef(fm[3]);
        const rawArgs = new Map<string, string>();
        const args: GqlFieldDef["args"] = [];
        for (const am of argSource.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([[\]A-Za-z0-9_!]+)/g)) {
          const aname = am[1];
          const tinfo = parseGqlTypeRef(am[2]);
          rawArgs.set(aname, tinfo.rawGql);
          args.push({ name: aname, typeName: tinfo.baseName, required: tinfo.required, isList: tinfo.isList });
        }
        dest.push({ name: fname, args, returnType: retInfo.baseName, rawArgs });
      }
    }
  }

  const capabilities: Capability[] = [];
  const usedIds = new Set<string>();
  const emitField = (kind: "query" | "mutation", field: GqlFieldDef & { rawArgs: Map<string, string> }) => {
    const props: Record<string, JsonSchema> = {};
    const required: string[] = [];
    const variablesTemplate: Record<string, JsonValue> = {};
    const varDecls: string[] = [];
    const callArgs: string[] = [];

    for (const arg of field.args) {
      if (!isSafePathKey(arg.name)) continue;
      const base = gqlScalarToSchema(arg.typeName, enums, inputTypes);
      props[arg.name] = arg.isList ? { type: "array", items: base } : base;
      const rawGql = field.rawArgs.get(arg.name) ?? (arg.typeName + (arg.required ? "!" : ""));
      varDecls.push(`$${arg.name}: ${rawGql}`);
      callArgs.push(`${arg.name}: $${arg.name}`);
      if (arg.required) {
        required.push(arg.name);
        variablesTemplate[arg.name] = { $ec: arg.name };
      } else {
        variablesTemplate["?" + arg.name] = { $ec: arg.name };
      }
    }

    const leaves = objectScalarLeaves.get(field.returnType);
    const isScalarRet = ["String", "ID", "Int", "Float", "Boolean"].includes(field.returnType) || enums.has(field.returnType);
    const selection = isScalarRet ? "" : ` { ${(leaves?.length ? leaves : ["__typename"]).join(" ")} }`;
    const opTitle = field.name[0].toUpperCase() + field.name.slice(1);
    const gqlDoc = `${kind} ${opTitle}${varDecls.length ? `(${varDecls.join(", ")})` : ""} { ${field.name}${callArgs.length ? `(${callArgs.join(", ")})` : ""}${selection} }`;

    const baseId = capabilityId(`${kind}-${field.name}`.toLowerCase());
    let id = baseId;
    for (let s = 2; usedIds.has(id); s++) id = `${baseId}-${s}`;
    usedIds.add(id);

    const safetyLevel: SafetyLevel = kind === "query" ? "read-only" : inferOperationSafety(field.name, "mutating");
    capabilities.push({
      id,
      name: `GraphQL ${kind}: ${field.name}`,
      description: field.description || `Execute GraphQL ${kind} '${field.name}' against ${parsedEndpoint.origin}${parsedEndpoint.pathname}.`,
      safetyLevel,
      inputSchema: Object.keys(props).length
        ? { type: "object", properties: props, ...(required.length ? { required } : {}), additionalProperties: false }
        : emptyInput,
      responseProjection: {
        resultPointer: `/data/${field.name}`,
        errorPointer: "/errors/0/message",
      },
      binding: {
        type: "http",
        method: "POST",
        urlTemplate: parsedEndpoint.href,
        headers: { "content-type": "application/json", ...(options.headers ?? {}) },
        bodyTemplate: {
          operationName: opTitle,
          query: gqlDoc,
          ...(Object.keys(variablesTemplate).length ? { variables: variablesTemplate } : {}),
        },
      },
      evidence: [compilerEvidence(parsedEndpoint.href, `graphql:${kind}:${field.name}`)],
    });
  };

  for (const q of queries) emitField("query", q);
  for (const m of mutations) emitField("mutation", m);

  if (!capabilities.length) throw new Error("No GraphQL Query or Mutation operations found in schema");
  const pkgName = options.name ?? parsedEndpoint.hostname ?? "GraphQL API";
  return validateConnectPackage({
    irVersion: "2.0",
    id: capabilityId((options.id ?? pkgName).toLowerCase()),
    name: pkgName,
    version: "1.0.0",
    description: `ConnectIR v2.0 package compiled from GraphQL schema (${capabilities.length} operation(s)).`,
    sourceType: "graphql",
    sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities,
  });
}

// ============================================================================
// 2. Protobuf (.proto) Service & Message Compiler
// ============================================================================

export interface ProtobufIngestOptions {
  baseUrl?: string;
  id?: string;
  name?: string;
}

function protoScalarSchema(protoType: string, enums: ReadonlyMap<string, string[]>, messages: ReadonlyMap<string, JsonSchema>, depth = 0): JsonSchema {
  if (depth > 6) return {};
  switch (protoType) {
    case "int32": case "sint32": case "uint32": case "fixed32": case "sfixed32":
      return { type: "integer" };
    // ProtoJSON encodes 64-bit integers as decimal strings to avoid IEEE-754 precision loss.
    case "int64": case "sint64": case "uint64": case "fixed64": case "sfixed64":
      return { type: "string", pattern: "^-?[0-9]+$", description: `64-bit ${protoType} decimal string` };
    case "double": case "float":
      return { type: "number" };
    case "bool":
      return { type: "boolean" };
    case "string": case "bytes":
      return { type: "string" };
    default: {
      const shortName = protoType.split(".").at(-1) ?? protoType;
      if (enums.has(shortName)) return { type: "string", enum: enums.get(shortName)! };
      if (messages.has(shortName)) return structuredClone(messages.get(shortName)!);
      return { type: "object", additionalProperties: true };
    }
  }
}

export function ingestProtobuf(protoSource: string, options: ProtobufIngestOptions = {}): ConnectPackage {
  const cleaned = protoSource.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\r\n]*/g, "");
  const pkgMatch = /\bpackage\s+([A-Za-z0-9_.]+)\s*;/.exec(cleaned);
  const protoPkg = pkgMatch?.[1] ?? "";
  const baseUrl = (options.baseUrl ?? "http://127.0.0.1:8080").replace(/\/+$/, "");

  const enums = new Map<string, string[]>();
  const rawMessages = new Map<string, string>();
  const services: { name: string; rpcs: { name: string; req: string; res: string }[] }[] = [];

  const blockHeader = /\b(enum|message|service)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = blockHeader.exec(cleaned)) !== null) {
    const openIdx = match.index + match[0].length - 1;
    const block = extractBalancedBlock(cleaned, openIdx);
    if (!block) break;
    const [, kind, name] = match;
    if (kind === "enum") {
      const values = [...block.body.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*-?\d+/g)].map(m => m[1]);
      if (values.length) enums.set(name, values);
    } else if (kind === "message") {
      rawMessages.set(name, block.body);
    } else if (kind === "service") {
      const rpcs: { name: string; req: string; res: string }[] = [];
      for (const rm of block.body.matchAll(/\brpc\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*(?:stream\s+)?([A-Za-z0-9_.]+)\s*\)\s*returns\s*\(\s*(?:stream\s+)?([A-Za-z0-9_.]+)\s*\)/g)) {
        rpcs.push({ name: rm[1], req: rm[2].split(".").at(-1)!, res: rm[3].split(".").at(-1)! });
      }
      if (rpcs.length) services.push({ name, rpcs });
    }
    blockHeader.lastIndex = block.endIdx;
  }

  const messages = new Map<string, JsonSchema>();
  const compileMessage = (name: string, stack = new Set<string>()): JsonSchema => {
    if (messages.has(name)) return messages.get(name)!;
    if (stack.has(name) || !rawMessages.has(name)) return { type: "object", additionalProperties: true };
    stack.add(name);
    const body = rawMessages.get(name)!;
    const properties: Record<string, JsonSchema> = {};
    // Parse map<K, V> fields
    for (const mm of body.matchAll(/\bmap\s*<\s*[A-Za-z0-9_]+\s*,\s*([A-Za-z0-9_.]+)\s*>\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\d+/g)) {
      const valType = mm[1].split(".").at(-1)!;
      const fname = mm[2];
      if (!isSafePathKey(fname)) continue;
      if (rawMessages.has(valType)) compileMessage(valType, new Set(stack));
      properties[fname] = { type: "object", additionalProperties: protoScalarSchema(valType, enums, messages, stack.size) };
    }
    // Parse standard / repeated / optional / required fields
    for (const fm of body.matchAll(/(?:^|[;\n])\s*(repeated|optional|required)?\s*([A-Za-z0-9_.]+)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\d+/g)) {
      const [, modifier, rawType, fname] = fm;
      if (rawType === "map" || rawType === "reserved" || rawType === "option" || !isSafePathKey(fname)) continue;
      const shortType = rawType.split(".").at(-1)!;
      if (rawMessages.has(shortType)) compileMessage(shortType, new Set(stack));
      const itemSchema = protoScalarSchema(shortType, enums, messages, stack.size);
      properties[fname] = modifier === "repeated" ? { type: "array", items: itemSchema } : itemSchema;
    }
    const schema: JsonSchema = { type: "object", properties, additionalProperties: false };
    messages.set(name, schema);
    return schema;
  };
  for (const mName of rawMessages.keys()) compileMessage(mName);

  const capabilities: Capability[] = [];
  const usedIds = new Set<string>();
  for (const svc of services) {
    const fullService = protoPkg ? `${protoPkg}.${svc.name}` : svc.name;
    for (const rpc of svc.rpcs) {
      const reqSchema = messages.get(rpc.req) ?? emptyInput;
      const resSchema = messages.get(rpc.res);
      const reqProps = reqSchema.properties && typeof reqSchema.properties === "object"
        ? Object.keys(reqSchema.properties) : [];
      const bodyTemplate: Record<string, JsonValue> = {};
      for (const propKey of reqProps) {
        bodyTemplate["?" + propKey] = { $ec: propKey };
      }
      const baseId = capabilityId((services.length > 1 ? `${svc.name}-${rpc.name}` : rpc.name).toLowerCase());
      let id = baseId;
      for (let s = 2; usedIds.has(id); s++) id = `${baseId}-${s}`;
      usedIds.add(id);

      capabilities.push({
        id,
        name: `${svc.name}.${rpc.name}`,
        description: `Connect-RPC / gRPC-JSON call to ${fullService}/${rpc.name}.`,
        safetyLevel: inferOperationSafety(rpc.name, "mutating"),
        inputSchema: reqSchema,
        ...(resSchema ? { outputSchema: resSchema } : {}),
        binding: {
          type: "http",
          method: "POST",
          urlTemplate: `${baseUrl}/${fullService}/${rpc.name}`,
          headers: { "content-type": "application/json", "connect-protocol-version": "1" },
          bodyTemplate,
        },
        evidence: [compilerEvidence(fullService, `proto:${svc.name}/${rpc.name}`)],
      });
    }
  }

  if (!capabilities.length) throw new Error("No gRPC/Protobuf service RPC definitions found in .proto file");
  const defaultTitle = services[0]?.name ?? (protoPkg || "Protobuf Service");
  return validateConnectPackage({
    irVersion: "2.0",
    id: capabilityId((options.id ?? defaultTitle).toLowerCase()),
    name: options.name ?? defaultTitle,
    version: "1.0.0",
    description: `ConnectIR v2.0 package compiled from Protobuf service definitions (${capabilities.length} RPC(s)).`,
    sourceType: "protobuf",
    sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities,
  });
}

// ============================================================================
// 3. AsyncAPI (2.x / 3.x) & OpenRPC (JSON-RPC 2.0) Compiler
// ============================================================================

export function looksLikeAsyncOrRpcSpec(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return typeof obj.asyncapi === "string" || typeof obj.openrpc === "string";
}

export function ingestAsyncProtocol(rawOrText: string | object, options: { id?: string; name?: string; endpoint?: string } = {}): ConnectPackage {
  const doc = (typeof rawOrText === "string" ? parseStructuredDocument(rawOrText) : rawOrText) as Record<string, unknown>;
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("Expected an AsyncAPI or OpenRPC JSON/YAML object");
  }

  // Branch A: OpenRPC (JSON-RPC 2.0)
  if (typeof doc.openrpc === "string") {
    const info = (doc.info && typeof doc.info === "object" ? doc.info : {}) as Record<string, unknown>;
    const servers = Array.isArray(doc.servers) ? doc.servers as Array<{ url?: string }> : [];
    const endpoint = options.endpoint ?? servers[0]?.url ?? "http://127.0.0.1:8545";
    const isWs = /^wss?:\/\//i.test(endpoint);
    const methods = Array.isArray(doc.methods) ? doc.methods as Array<{
      name?: string; summary?: string; description?: string; paramStructure?: string;
      params?: Array<{ name?: string; required?: boolean; schema?: JsonSchema }>;
    }> : [];

    const capabilities: Capability[] = [];
    const usedIds = new Set<string>();
    for (const m of methods) {
      if (!m?.name) continue;
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      const rpcParamsObj: Record<string, JsonValue> = {};
      const rpcParamsArr: JsonValue[] = [];
      const byPosition = m.paramStructure === "by-position";

      for (const p of m.params ?? []) {
        if (!p?.name || !isSafePathKey(p.name)) continue;
        properties[p.name] = p.schema && typeof p.schema === "object" ? p.schema : {};
        if (p.required) {
          required.push(p.name);
          rpcParamsObj[p.name] = { $ec: p.name };
          rpcParamsArr.push({ $ec: p.name });
        } else {
          rpcParamsObj["?" + p.name] = { $ec: p.name };
          rpcParamsArr.push({ $ecOptional: p.name });
        }
      }

      const payload = {
        jsonrpc: "2.0",
        id: 1,
        method: m.name,
        params: byPosition ? rpcParamsArr : rpcParamsObj,
      };
      const baseId = capabilityId(m.name.toLowerCase());
      let id = baseId;
      for (let s = 2; usedIds.has(id); s++) id = `${baseId}-${s}`;
      usedIds.add(id);

      capabilities.push({
        id,
        name: m.summary ?? m.name,
        description: m.description ?? m.summary ?? `JSON-RPC 2.0 method '${m.name}'`,
        safetyLevel: inferOperationSafety(m.name, "mutating"),
        inputSchema: Object.keys(properties).length
          ? { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false }
          : emptyInput,
        responseProjection: { resultPointer: "/result", errorPointer: "/error/message" },
        binding: isWs
          ? { type: "ws", url: endpoint, messageTemplate: payload, matchPointer: "/id", matchEquals: 1 }
          : { type: "http", method: "POST", urlTemplate: endpoint, headers: { "content-type": "application/json" }, bodyTemplate: payload },
        evidence: [compilerEvidence(endpoint, `openrpc:${m.name}`)],
      });
    }
    if (!capabilities.length) throw new Error("No methods found in OpenRPC specification");
    const title = options.name ?? (typeof info.title === "string" ? info.title : "OpenRPC Service");
    return validateConnectPackage({
      irVersion: "2.0",
      id: capabilityId((options.id ?? title).toLowerCase()),
      name: title,
      version: typeof info.version === "string" ? info.version : "1.0.0",
      description: `ConnectIR v2.0 package compiled from OpenRPC specification (${capabilities.length} method(s)).`,
      sourceType: "asyncapi",
      sessionStrategy: isWs ? "daemon-pooled" : "stateless",
      exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
      capabilities,
    });
  }

  // Branch B: AsyncAPI 2.x / 3.x WebSocket Channels
  const info = (doc.info && typeof doc.info === "object" ? doc.info : {}) as Record<string, unknown>;
  let wsBase = options.endpoint;
  if (!wsBase && doc.servers && typeof doc.servers === "object" && !Array.isArray(doc.servers)) {
    const firstSrv = Object.values(doc.servers as Record<string, { url?: string; host?: string; pathname?: string; protocol?: string }>)[0];
    if (firstSrv?.url) {
      wsBase = /^wss?:\/\//i.test(firstSrv.url) ? firstSrv.url : `ws://${firstSrv.url.replace(/^[a-z]+:\/\//i, "")}`;
    } else if (firstSrv?.host) {
      const proto = firstSrv.protocol === "wss" ? "wss" : "ws";
      wsBase = `${proto}://${firstSrv.host}${firstSrv.pathname ?? ""}`;
    }
  }
  wsBase = (wsBase ?? "ws://127.0.0.1:8080").replace(/\/+$/, "");

  const channels = doc.channels && typeof doc.channels === "object" && !Array.isArray(doc.channels)
    ? doc.channels as Record<string, Record<string, unknown>> : {};
  const capabilities: Capability[] = [];
  const usedIds = new Set<string>();

  for (const [channelKey, chObj] of Object.entries(channels)) {
    if (!chObj || typeof chObj !== "object") continue;
    const address = typeof chObj.address === "string" ? chObj.address : channelKey;
    const pathPart = address.startsWith("/") ? address : "/" + address;
    const msgContainer = (chObj.publish ?? chObj.subscribe ?? chObj.messages) as Record<string, unknown> | undefined;
    let payloadSchema: JsonSchema = { type: "object", properties: { message: { type: "string" } }, required: ["message"], additionalProperties: true };
    if (msgContainer && typeof msgContainer === "object") {
      const maybeMsg = (msgContainer.message ?? Object.values(msgContainer)[0]) as Record<string, unknown> | undefined;
      if (maybeMsg?.payload && typeof maybeMsg.payload === "object" && !Array.isArray(maybeMsg.payload)) {
        const rawPayload = maybeMsg.payload as JsonSchema;
        if (rawPayload.type === "object" && rawPayload.properties && typeof rawPayload.properties === "object") {
          payloadSchema = { ...rawPayload, additionalProperties: false };
        }
      }
    }
    const propKeys = payloadSchema.properties && typeof payloadSchema.properties === "object"
      ? Object.keys(payloadSchema.properties) : ["message"];
    const reqSet = new Set(Array.isArray(payloadSchema.required) ? payloadSchema.required as string[] : []);
    const msgTemplate: Record<string, JsonValue> = {};
    for (const k of propKeys) {
      msgTemplate[reqSet.has(k) ? k : "?" + k] = { $ec: k };
    }
    const baseId = capabilityId(("ws-" + channelKey).toLowerCase());
    let id = baseId;
    for (let s = 2; usedIds.has(id); s++) id = `${baseId}-${s}`;
    usedIds.add(id);

    capabilities.push({
      id,
      name: `WS ${address}`,
      description: typeof chObj.description === "string" ? chObj.description : `Exchange WebSocket message on channel ${address}`,
      safetyLevel: "mutating",
      inputSchema: payloadSchema,
      binding: {
        type: "ws",
        url: /^wss?:\/\//i.test(address) ? address : wsBase + pathPart,
        messageTemplate: msgTemplate,
      },
      evidence: [compilerEvidence(wsBase + pathPart, `asyncapi:${channelKey}`)],
    });
  }

  if (!capabilities.length) throw new Error("No channels found in AsyncAPI document");
  const title = options.name ?? (typeof info.title === "string" ? info.title : "AsyncAPI Service");
  return validateConnectPackage({
    irVersion: "2.0",
    id: capabilityId((options.id ?? title).toLowerCase()),
    name: title,
    version: typeof info.version === "string" ? info.version : "1.0.0",
    description: `ConnectIR v2.0 WebSocket package compiled from AsyncAPI (${capabilities.length} channel(s)).`,
    sourceType: "asyncapi",
    sessionStrategy: "daemon-pooled",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities,
  });
}

// ============================================================================
// 4. MCP Configuration File (`.mcp.json` / `claude_desktop_config.json`) Importer
// ============================================================================

export function looksLikeMcpConfig(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  const map = obj.mcpServers ?? obj.servers;
  return Boolean(map && typeof map === "object" && !Array.isArray(map) && Object.keys(map).length > 0);
}

export async function ingestMcpConfig(
  rawOrText: string | object,
  options: { id?: string; name?: string; cwd?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ConnectPackage> {
  const doc = (typeof rawOrText === "string" ? parseStructuredDocument(rawOrText) : rawOrText) as Record<string, unknown>;
  const map = (doc.mcpServers ?? doc.servers) as Record<string, Record<string, unknown>> | undefined;
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    throw new Error("Expected mcpServers object in MCP configuration");
  }

  const allCapabilities: Capability[] = [];
  const usedIds = new Set<string>();
  const serverNames = Object.keys(map);

  for (const [serverKey, entry] of Object.entries(map).slice(0, 16)) {
    if (!entry || typeof entry !== "object" || entry.disabled === true) continue;
    const url = typeof entry.url === "string" ? entry.url : typeof entry.serverUrl === "string" ? entry.serverUrl : undefined;
    const cmd = typeof entry.command === "string" ? entry.command : undefined;
    const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : undefined;
    const env = entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
      ? Object.fromEntries(Object.entries(entry.env).filter(([, v]) => typeof v === "string")) as Record<string, string>
      : undefined;

    let subPkg: ConnectPackage | undefined;
    if (url) {
      subPkg = await ingestMcp({ transport: "http", endpoint: url, cwd: options.cwd, timeoutMs: options.timeoutMs, signal: options.signal });
    } else if (cmd) {
      subPkg = await ingestMcp({ transport: "stdio", endpoint: cmd, args, env, cwd: options.cwd, timeoutMs: options.timeoutMs, signal: options.signal });
    }
    if (!subPkg) continue;

    for (const cap of subPkg.capabilities) {
      const baseId = serverNames.length > 1 ? capabilityId(`${serverKey}-${cap.id}`.toLowerCase()) : cap.id;
      let id = baseId;
      for (let s = 2; usedIds.has(id); s++) id = `${baseId}-${s}`;
      usedIds.add(id);
      allCapabilities.push({ ...cap, id });
    }
  }

  if (!allCapabilities.length) throw new Error("No reachable MCP servers or tools found in MCP configuration");
  const title = options.name ?? (serverNames.length === 1 ? serverNames[0] : "MCP Workspace Bundle");
  return validateConnectPackage({
    irVersion: "2.0",
    id: capabilityId((options.id ?? title).toLowerCase()),
    name: title,
    version: "1.0.0",
    description: `ConnectIR v2.0 package imported from MCP configuration (${allCapabilities.length} tool(s)).`,
    sourceType: "mcp",
    sessionStrategy: "daemon-pooled",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities: allCapabilities,
  });
}

// ============================================================================
// 5. Source & Project Directory Compiler (Node / Python / Makefile / Specs)
// ============================================================================

export async function isNonElectronProjectDirectory(dirPath: string): Promise<boolean> {
  const full = resolve(dirPath);
  // If directory contains Electron preload/main markers in root or package.json depends on electron, keep Electron probe available.
  const pkgPath = join(full, "package.json");
  const pkgStat = await stat(pkgPath).catch(() => undefined);
  if (pkgStat?.isFile()) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as Record<string, unknown>;
      const deps = { ...(pkg.dependencies as object), ...(pkg.devDependencies as object) } as Record<string, unknown>;
      if ("electron" in deps) return false;
      if (pkg.bin || pkg.scripts) return true;
    } catch { /* Ignore */ }
  }
  for (const marker of ["pyproject.toml", "Makefile", "makefile", "Justfile", "justfile", "schema.graphql", "openapi.json", "openapi.yaml", "openapi.yml"]) {
    if ((await stat(join(full, marker)).catch(() => undefined))?.isFile()) return true;
  }
  const entries = await readdir(full).catch(() => []);
  return entries.some(name => /\.(?:proto|graphql|gql)$/i.test(name));
}

export async function ingestProjectDirectory(
  dirPath: string,
  options: { id?: string; name?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ConnectPackage> {
  const root = resolve(dirPath);
  const capabilities: Capability[] = [];
  const usedIds = new Set<string>();
  const addCaps = (caps: readonly Capability[], prefix?: string) => {
    for (const cap of caps) {
      const baseId = capabilityId((prefix ? `${prefix}-${cap.id}` : cap.id).toLowerCase());
      let id = baseId;
      for (let s = 2; usedIds.has(id); s++) id = `${baseId}-${s}`;
      usedIds.add(id);
      capabilities.push({ ...cap, id });
    }
  };

  let projectName = basename(root);

  // 1. Check API / Protocol Specs in project root
  for (const specName of ["openapi.json", "openapi.yaml", "openapi.yml", "swagger.json", "swagger.yaml"]) {
    const p = join(root, specName);
    if ((await stat(p).catch(() => undefined))?.isFile()) {
      try {
        const specPkg = ingestOpenApi(await readFile(p, "utf8"), "http://127.0.0.1:8080");
        addCaps(specPkg.capabilities);
      } catch { /* Continue */ }
    }
  }
  const rootEntries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of rootEntries) {
    if (!entry.isFile()) continue;
    const full = join(root, entry.name);
    const ext = extname(entry.name).toLowerCase();
    if (ext === ".graphql" || ext === ".gql") {
      try { addCaps(ingestGraphql(await readFile(full, "utf8")).capabilities); } catch { /* Continue */ }
    } else if (ext === ".proto") {
      try { addCaps(ingestProtobuf(await readFile(full, "utf8")).capabilities); } catch { /* Continue */ }
    }
  }

  // 2. Check Node `package.json` (`bin` executables + curated `scripts`)
  const pkgJsonPath = join(root, "package.json");
  if ((await stat(pkgJsonPath).catch(() => undefined))?.isFile()) {
    try {
      const pkg = JSON.parse(await readFile(pkgJsonPath, "utf8")) as {
        name?: string; bin?: string | Record<string, string>; scripts?: Record<string, string>;
      };
      if (typeof pkg.name === "string" && pkg.name.trim()) projectName = pkg.name.replace(/^@[^/]+\//, "");
      const bins: [string, string][] = typeof pkg.bin === "string"
        ? [[projectName, pkg.bin]]
        : pkg.bin && typeof pkg.bin === "object" ? Object.entries(pkg.bin) : [];
      for (const [binName, relBin] of bins.slice(0, 8)) {
        const binFull = resolve(root, relBin);
        if (!binFull.startsWith(root)) continue;
        const isExec = await access(binFull, constants.X_OK).then(() => true, () => false);
        if (isExec) {
          try {
            const cliPkg = await ingestCli(binFull, { cwd: root, signal: options.signal, timeoutMs: 4000, maxSubcommands: 16, inferSafety: true });
            addCaps(cliPkg.capabilities, bins.length > 1 ? binName : undefined);
            continue;
          } catch { /* Fall back to script wrapper */ }
        }
        if (/\.(?:mjs|js|cjs)$/i.test(binFull) && (await stat(binFull).catch(() => undefined))?.isFile()) {
          const scriptPkg = await ingestScriptFile(binFull, { id: binName });
          addCaps(scriptPkg.capabilities);
        }
      }
      if (pkg.scripts && typeof pkg.scripts === "object") {
        for (const scriptName of Object.keys(pkg.scripts).slice(0, 20)) {
          if (!/^[A-Za-z0-9_.:-]+$/.test(scriptName)) continue;
          addCaps([{
            id: `npm-${capabilityId(scriptName)}`,
            name: `npm run ${scriptName}`,
            description: `Run package.json script '${scriptName}' in ${basename(root)}.`,
            safetyLevel: inferOperationSafety(scriptName, "mutating"),
            inputSchema: emptyInput,
            binding: { type: "exec", binary: "npm", argsTemplate: ["--prefix", root, "run", scriptName], cwd: root },
            evidence: [compilerEvidence(pkgJsonPath, `package.json:scripts.${scriptName}`)],
          }]);
        }
      }
    } catch { /* Ignore malformed package.json */ }
  }

  // 3. Check Python `pyproject.toml` (`[project.scripts]`) & top-level Python CLI scripts
  const pyProjectPath = join(root, "pyproject.toml");
  if ((await stat(pyProjectPath).catch(() => undefined))?.isFile()) {
    const toml = await readFile(pyProjectPath, "utf8");
    const nameMatch = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(toml);
    if (nameMatch?.[1]) projectName = nameMatch[1];
    const scriptsSection = /\[project\.scripts\]([\s\S]*?)(?:\n\[|$)/.exec(toml)?.[1] ?? "";
    for (const sm of scriptsSection.matchAll(/^\s*([A-Za-z0-9_-]+)\s*=\s*["']([A-Za-z0-9_.:]+)["']/gm)) {
      const [, cmdName, entrySpec] = sm;
      const moduleName = entrySpec.split(":")[0];
      if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(moduleName)) continue;
      addCaps([{
        id: `py-${capabilityId(cmdName)}`,
        name: `Python entrypoint: ${cmdName}`,
        description: `Invoke pyproject.toml script '${cmdName}' (${entrySpec}).`,
        safetyLevel: inferOperationSafety(cmdName, "mutating"),
        inputSchema: {
          type: "object",
          properties: { args: { type: "array", items: { type: "string" }, description: "CLI arguments" } },
          additionalProperties: false,
        },
        binding: { type: "exec", binary: "python3", argsTemplate: ["-m", moduleName, "{{...args}}"], cwd: root },
        evidence: [compilerEvidence(pyProjectPath, `pyproject.toml:project.scripts.${cmdName}`)],
      }]);
    }
  }
  for (const entry of rootEntries.slice(0, 16)) {
    if (entry.isFile() && /\.(?:py|sh)$/i.test(entry.name) && !entry.name.startsWith("test_") && entry.name !== "__init__.py") {
      try {
        const sp = await ingestScriptFile(join(root, entry.name));
        addCaps(sp.capabilities);
      } catch { /* Ignore */ }
    }
  }

  // 4. Check Makefile
  for (const mk of ["Makefile", "makefile"]) {
    const mkPath = join(root, mk);
    if ((await stat(mkPath).catch(() => undefined))?.isFile()) {
      const mkText = await readFile(mkPath, "utf8");
      const seenTargets = new Set<string>();
      for (const tm of mkText.matchAll(/^([A-Za-z0-9][A-Za-z0-9_.-]{0,48})\s*:(?![=])/gm)) {
        const target = tm[1];
        if (target === ".PHONY" || seenTargets.has(target)) continue;
        seenTargets.add(target);
        addCaps([{
          id: `make-${capabilityId(target)}`,
          name: `make ${target}`,
          description: `Run Makefile target '${target}' in ${basename(root)}.`,
          safetyLevel: inferOperationSafety(target, "mutating"),
          inputSchema: emptyInput,
          binding: { type: "exec", binary: "/usr/bin/make", argsTemplate: ["-C", root, target], cwd: root },
          evidence: [compilerEvidence(mkPath, `Makefile:${target}`)],
        }]);
        if (seenTargets.size >= 24) break;
      }
      break;
    }
  }

  if (!capabilities.length) throw new Error(`No runnable CLI binaries, scripts, API specs, or build targets discovered in ${root}`);
  return validateConnectPackage({
    irVersion: "2.0",
    id: capabilityId((options.id ?? projectName).toLowerCase()),
    name: options.name ?? projectName,
    version: "1.0.0",
    description: `ConnectIR v2.0 project package synthesized from ${basename(root)} (${capabilities.length} capability(s)).`,
    sourceType: "project",
    sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities,
  });
}
