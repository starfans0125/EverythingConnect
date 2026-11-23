import { capabilityId, JsonSchemaObjectSchema, parseStructuredDocument,
  type Capability, type ConnectPackage, type JsonSchema } from "@everything-connect/ir";
import type { HttpParameter } from "@everything-connect/drivers";
import { labeledPackage, protocolEvidence } from "./ingest.js";

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);
function obj(value: unknown, label: string): Obj {
  if (!isObj(value)) throw new Error("Expected OpenAPI " + label + " to be an object");
  return value;
}
const string = (value: unknown) => typeof value === "string" ? value : undefined;
const array = (value: unknown) => Array.isArray(value) ? value as unknown[] : [];
const verbSet = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
const mediaPreference = ["application/json", "application/x-www-form-urlencoded", "text/plain"];
const draft2020 = "https://json-schema.org/draft/2020-12/schema";

function pointer(document: Obj, ref: string): unknown {
  if (!ref.startsWith("#/")) throw new Error("Only local OpenAPI JSON Pointer references are supported: " + ref);
  let current: unknown = document;
  for (const segment of decodeURIComponent(ref.slice(2)).split("/")) {
    const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, key)) throw new Error("Unresolved OpenAPI reference: " + ref);
    current = (current as Obj)[key];
  }
  return current;
}
function dereference(document: Obj, value: unknown, name: string, chain = new Set<string>()): Obj {
  const item = obj(value, name);
  const ref = string(item.$ref);
  if (!ref) return item;
  if (chain.has(ref) || chain.size >= 64) throw new Error("Circular OpenAPI " + name + " reference");
  chain.add(ref);
  const { $ref: _ref, ...siblings } = item;
  return { ...dereference(document, pointer(document, ref), name, chain), ...siblings };
}

function schemaBundle(document: Obj, is30: boolean) {
  const defs = Object.create(null) as Record<string, unknown>;
  const ids = new Map<string, string>();
  const mapFields = ["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"];
  const scalarFields = ["additionalProperties", "unevaluatedProperties", "additionalItems", "unevaluatedItems", "contains",
    "items", "propertyNames", "not", "if", "then", "else", "contentSchema"];
  function rewrite(value: unknown, depth = 0): unknown {
    if (typeof value === "boolean") return value;
    if (depth > 100) throw new Error("OpenAPI schema exceeds nesting limit");
    const schema = obj(value, "Schema Object");
    const result: Obj = { ...schema };
    delete result.$schema;
    delete result.$id;
    const ref = string(schema.$ref);
    if (ref) {
      let id = ids.get(ref);
      if (!id) {
        if (ids.size >= 1000) throw new Error("OpenAPI schema reference limit reached");
        id = "ecRef" + ids.size;
        ids.set(ref, id);
        defs[id] = rewrite(pointer(document, ref), depth + 1);
      }
      result.$ref = "#/$defs/" + id;
    }
    for (const field of mapFields) if (isObj(schema[field])) {
      result[field] = Object.fromEntries(Object.entries(schema[field]).map(([key, item]) => [key, rewrite(item, depth + 1)]));
    }
    for (const field of scalarFields) if (typeof schema[field] === "boolean" || isObj(schema[field])) {
      result[field] = rewrite(schema[field], depth + 1);
    }
    for (const field of ["oneOf", "anyOf", "allOf", "prefixItems"]) if (Array.isArray(schema[field])) {
      result[field] = array(schema[field]).map(item => rewrite(item, depth + 1));
    }
    if (is30) {
      if (schema.nullable === true && typeof schema.type === "string") result.type = [schema.type, "null"];
      delete result.nullable;
      for (const [bound, exclusive] of [["minimum", "exclusiveMinimum"], ["maximum", "exclusiveMaximum"]]) {
        if (typeof schema[exclusive] === "boolean") {
          if (schema[exclusive] && typeof schema[bound] === "number") {
            result[exclusive] = schema[bound];
            delete result[bound];
          } else delete result[exclusive];
        }
      }
    }
    return result;
  }
  return {
    rewrite,
    finish(schema: Obj): JsonSchema {
      const local = isObj(schema.$defs) ? schema.$defs : {};
      for (const key of Object.keys(local)) if (Object.hasOwn(defs, key)) throw new Error("OpenAPI $defs conflicts with an embedded reference");
      return JsonSchemaObjectSchema.parse({ ...schema, $schema: draft2020,
        ...(Object.keys(defs).length ? { $defs: { ...local, ...defs } } : {}) });
    },
  };
}

function serverBase(spec: Obj, path: Obj, operation: Obj, override?: string): URL {
  let base = override;
  if (base === undefined) {
    const server = [operation, path, spec].map(value => array(value.servers)[0]).find(value => value !== undefined);
    if (server === undefined) throw new Error("OpenAPI has no absolute server URL; provide baseUrl");
    const entry = obj(server, "Server Object");
    base = string(entry.url)?.replace(/\{([^{}]+)\}/g, (_, key: string) => {
      const vars = obj(entry.variables, "server variables");
      const value = string(obj(Object.hasOwn(vars, key) ? vars[key] : undefined, "server variable " + key).default);
      if (value === undefined) throw new Error("OpenAPI server variable has no default: " + key);
      return value;
    });
  }
  if (!base || !/^https?:\/\//i.test(base)) throw new Error("OpenAPI server URL must be absolute HTTP(S); provide baseUrl for relative servers");
  const url = new URL(base);
  if (url.search || url.hash || url.username || url.password) throw new Error("OpenAPI server URL cannot contain a query, fragment, or credentials");
  return url;
}
function media(content: Obj): string | undefined {
  return mediaPreference.find(type => type in content) ?? Object.keys(content).find(type => /\+json$/.test(type));
}
function schemaOutput(document: Obj, responses: unknown, is30: boolean): JsonSchema | undefined {
  if (!isObj(responses)) return;
  const keys = Object.keys(responses).filter(k => /^2(?:\d\d|XX)$/.test(k)).sort();
  if (!keys.length && responses.default) keys.push("default");
  for (const key of keys) {
    const response = dereference(document, responses[key], "Response");
    if (!isObj(response.content)) continue;
    const type = media(response.content);
    if (!type) continue;
    const schema = obj(response.content[type], "Media Type").schema;
    if (schema !== undefined) {
      const bundle = schemaBundle(document, is30);
      const rewritten = bundle.rewrite(schema);
      return bundle.finish(isObj(rewritten) ? rewritten : rewritten === false ? { not: {} } : {});
    }
  }
}

export function ingestOpenApi(specOrObject: string | object, baseUrl?: string): ConnectPackage {
  const document = obj(typeof specOrObject === "string" ? parseStructuredDocument(specOrObject) : specOrObject, "document");
  const version = string(document.openapi);
  if (!version?.match(/^3\.\d+\.\d+(?:[-+].*)?$/)) throw new Error("Expected an OpenAPI 3.x document");
  const is30 = version.startsWith("3.0.");
  const info = obj(document.info, "info");
  const title = string(info.title) || "OpenAPI";
  const paths = obj(document.paths ?? {}, "paths");
  const capabilities: Capability[] = [];
  for (const [route, routeEntry] of Object.entries(paths)) {
    if (route.startsWith("x-")) continue;
    if (!route.startsWith("/") || /[\\?#]/.test(route) || route.split("/").some(segment => segment === "." || segment === "..")) {
      throw new Error("Invalid OpenAPI path: " + route);
    }
    const path = dereference(document, routeEntry, "Path Item");
    for (const [verb, operationEntry] of Object.entries(path)) {
      if (!verbSet.has(verb)) continue;
      const operation = obj(operationEntry, "Operation");
      const opName = string(operation.operationId) ?? verb + " " + route;
      const base = serverBase(document, path, operation, baseUrl);
      const properties = Object.create(null) as Obj;
      const required = new Set<string>();
      const mapping = [];
      const pathKeys = new Map<string, string>();
      const used = new Set<string>();
      const unique = (preferred: string) => {
        let key = capabilityId(preferred);
        const first = key;
        for (let i = 2; used.has(key); i++) key = first + "-" + i;
        used.add(key);
        return key;
      };
      const bundle = schemaBundle(document, is30);
      const parameters = new Map<string, Obj>();
      for (const ref of [...array(path.parameters), ...array(operation.parameters)]) {
        const param = dereference(document, ref, "Parameter");
        const name = string(param.name), location = string(param.in) as HttpParameter["in"] | undefined;
        if (!name || !location || !["query", "path", "header", "cookie"].includes(location)) throw new Error("Invalid OpenAPI parameter in " + opName);
        parameters.set(location + ":" + (location === "header" ? name.toLowerCase() : name), param);
      }
      for (const param of parameters.values()) {
        const name = param.name as string, location = param.in as HttpParameter["in"];
        const key = unique(name);
        const styles = { path: ["simple", "label", "matrix"], query: ["form", "spaceDelimited", "pipeDelimited", "deepObject"],
          header: ["simple"], cookie: ["form"] };
        const style = string(param.style);
        if (param.content !== undefined || (style && !styles[location].includes(style))) {
          throw new Error("Unsupported OpenAPI parameter encoding for " + opName + ": " + name);
        }
        const rule = bundle.rewrite(param.schema ?? { type: "string" });
        properties[key] = isObj(rule) && typeof param.description === "string" ? { description: param.description, ...rule } : rule;
        if (location === "path" || param.required === true) required.add(key);
        if (location === "path") pathKeys.set(name, key);
        mapping.push({ key, name, in: location, ...(style ? { style } : {}),
          ...(typeof param.explode === "boolean" ? { explode: param.explode } : {}) });
      }
      const replaced = route.replace(/\{([^{}]+)\}/g, (_, name: string) => {
        let key = pathKeys.get(name);
        if (!key) {
          key = unique(name);
          pathKeys.set(name, key);
          properties[key] = { type: "string" };
          required.add(key);
          mapping.push({ key, name, in: "path" });
        }
        return "{{" + key + "}}";
      });
      for (const name of pathKeys.keys()) if (!route.includes("{" + name + "}")) throw new Error("Unused OpenAPI path parameter: " + name);
      let body: { key: string; mediaType: string } | undefined;
      if (operation.requestBody !== undefined) {
        const request = dereference(document, operation.requestBody, "Request Body");
        const content = obj(request.content, "request content");
        const type = media(content);
        if (!type) throw new Error("No supported request body media type for " + opName);
        const entry = obj(content[type], "Media Type");
        if (entry.encoding !== undefined && type === "application/x-www-form-urlencoded") {
          throw new Error("Custom form field encodings are not supported: " + opName);
        }
        body = { key: unique("body"), mediaType: type };
        properties[body.key] = bundle.rewrite(entry.schema ?? (type === "text/plain" ? { type: "string" } : {}));
        if (request.required === true) required.add(body.key);
      }
      const security = array(operation.security ?? document.security);
      const bearerSchemes = isObj(document.components) && isObj(document.components.securitySchemes)
        ? document.components.securitySchemes : undefined;
      const securityName = security.length === 1 && isObj(security[0]) && Object.keys(security[0]).length === 1
        ? Object.keys(security[0])[0] : undefined;
      const scheme = securityName && bearerSchemes && Object.hasOwn(bearerSchemes, securityName) ? bearerSchemes[securityName] : undefined;
      let headers: Record<string, string> | undefined;
      if (isObj(scheme) && scheme.type === "http" && string(scheme.scheme)?.toLowerCase() === "bearer" &&
          !mapping.some(param => param.in === "header" && param.name.toLowerCase() === "authorization")) {
        const key = unique("bearerToken");
        properties[key] = { type: "string", pattern: "^[A-Za-z0-9._~+/-]+=*$", writeOnly: true };
        required.add(key);
        headers = { Authorization: "Bearer {{" + key + "}}" };
      }
      const safety = operation["x-ec-safety-level"];
      const safetyLevel = safety === "read-only" || safety === "mutating" || safety === "destructive" ? safety :
        ["get", "head", "options", "trace"].includes(verb) ? "read-only" : verb === "delete" ? "destructive" : "mutating";
      capabilities.push({
        id: capabilityId(string(operation.operationId) ?? verb + "-" + route), name: string(operation.summary) ?? opName,
        description: string(operation.description) ?? verb.toUpperCase() + " " + route, safetyLevel,
        inputSchema: bundle.finish({ type: "object", properties, required: [...required], additionalProperties: false,
          "x-ec-http": { parameters: mapping, ...(body ? { body } : {}) } }),
        outputSchema: schemaOutput(document, operation.responses, is30),
        binding: { type: "http", method: verb.toUpperCase(), urlTemplate: base.href.replace(/\/+$/, "") + replaced,
          ...(headers ? { headers } : {}) },
        evidence: [protocolEvidence(title, "paths:" + route + ":" + verb,
          "Declared OpenAPI operation; server was not contacted during ingestion")],
      });
    }
  }
  return labeledPackage("openapi", { version: string(info.version), description: string(info.description) }, title, capabilities);
}
