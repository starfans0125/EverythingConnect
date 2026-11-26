import { z } from "zod";
import { Ajv as Ajv7, type AnySchema, type ValidateFunction } from "ajv";
import Ajv2020Import from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import { parseStructuredDocument, stringifyStructuredDocument } from "./document.js";
import {
  canonicalJson, evaluateTemplateExpr, interpolateTemplateString, jsonPointerSchema, renderStructuredValue,
  resolveInputPath, sha256Hex, validateJsonStructure,
} from "./syntax.js";

export { parseStructuredDocument } from "./document.js";
export * from "./syntax.js";
export * from "./migrate.js";

export const SafetyLevelSchema = z.enum(["read-only", "mutating", "destructive"]);
export const EvidenceLayerSchema = z.enum([
  "L0-PROTOCOL", "L1-SYSTEM", "L2-ELECTRON", "L3-UI-AX", "L4-BINARY",
]);
const text = z.string().min(1);
const strings = z.record(z.string(), z.string());
const identifier = text.regex(/^[A-Za-z0-9_.-]+$/);
const forbiddenPathKeys = new Set(["__proto__", "constructor", "prototype"]);
export function isSafePathKey(key: string): boolean {
  return key.length > 0 && !forbiddenPathKeys.has(key);
}

export function assertSafeJsonKeys(value: unknown): void {
  if (value !== undefined) validateJsonStructure(value);
}

export const EvidenceSchema = z.strictObject({
  layer: EvidenceLayerSchema, source: text, locator: text,
  confidence: z.number().min(0).max(1), verifiedAt: z.iso.datetime({ offset: true }).optional(),
  notes: z.string().optional(),
});

export const ResponseProjectionSchema = z.strictObject({
  resultPointer: jsonPointerSchema.optional(),
  errorPointer: jsonPointerSchema.optional(),
  unwrapSingle: z.boolean().optional(),
});
export type ResponseProjection = z.infer<typeof ResponseProjectionSchema>;

const httpHeaderName = text.max(128).regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);
export const HttpJobPollingSchema = z.strictObject({
  statusUrlTemplate: text.max(2048).optional(),
  statusUrlHeader: httpHeaderName.optional(),
  /** Optional recipe for reconstructing the same accepted monitor after a restart. */
  resumeUrlTemplate: text.max(2048).optional(),
  method: z.enum(["GET", "POST"]).optional(),
  handlePointer: jsonPointerSchema.optional(),
  handleHeader: httpHeaderName.optional(),
  statePointer: jsonPointerSchema,
  terminalStates: z.array(text.max(128)).min(1).max(16),
  failureStates: z.array(text.max(128)).max(16).optional(),
  resultPointer: jsonPointerSchema.optional(),
  errorPointer: jsonPointerSchema.optional(),
  pollIntervalMs: z.number().int().min(20).max(30_000).optional(),
  maxPolls: z.number().int().min(1).max(600).optional(),
}).superRefine((job, ctx) => {
  if ((job.statusUrlTemplate === undefined) === (job.statusUrlHeader === undefined)) {
    ctx.addIssue({ code: "custom", message: "Choose exactly one of statusUrlTemplate and statusUrlHeader" });
  }
  if (job.resumeUrlTemplate) {
    const authority = /^https?:\/\/[^/?#]+/i.exec(job.resumeUrlTemplate)?.[0];
    if (!authority || authority.includes("{{") || authority.includes("@")) {
      ctx.addIssue({ code: "custom", path: ["resumeUrlTemplate"], message: "The observation recipe requires a fixed HTTP origin" });
    }
  }
  if (job.handleHeader !== undefined && job.handlePointer !== undefined) {
    ctx.addIssue({ code: "custom", message: "Choose one source for the async job handle" });
  }
  if (job.handleHeader && (job.handleHeader.toLowerCase() === job.statusUrlHeader?.toLowerCase() ||
      /^(?:set-cookie|cookie|(?:proxy-)?authorization|www-authenticate|proxy-authenticate|location)$/i.test(job.handleHeader))) {
    ctx.addIssue({ code: "custom", path: ["handleHeader"], message: "Use a separate job ID header suitable for storage in a receipt" });
  }
});
export type HttpJobPolling = z.infer<typeof HttpJobPollingSchema>;

export const PipelineConditionSchema = z.strictObject({
  path: text.max(512),
  exists: z.boolean().optional(),
  equals: z.json().optional(),
  notEquals: z.json().optional(),
  gt: z.number().finite().optional(),
  lt: z.number().finite().optional(),
  in: z.array(z.json()).max(100).optional(),
  contains: z.string().max(512).optional(),
  matchesRegex: z.string().min(1).max(256).optional(),
}).superRefine((cond, ctx) => {
  if (cond.path.split(".").some(part => !isSafePathKey(part))) {
    ctx.addIssue({ code: "custom", path: ["path"], message: "Unsafe pipeline condition path" });
  }
  if (cond.matchesRegex !== undefined) {
    try { new RegExp(cond.matchesRegex); }
    catch { ctx.addIssue({ code: "custom", path: ["matchesRegex"], message: "Invalid regular expression in pipeline condition" }); }
  }
  if (cond.exists === undefined && cond.equals === undefined && cond.notEquals === undefined &&
      cond.gt === undefined && cond.lt === undefined && cond.in === undefined &&
      cond.contains === undefined && cond.matchesRegex === undefined) {
    ctx.addIssue({ code: "custom", path: [], message: "Pipeline step condition requires at least one operator" });
  }
});
export type PipelineCondition = z.infer<typeof PipelineConditionSchema>;

export const PipelineRetrySchema = z.strictObject({
  maxAttempts: z.number().int().min(1).max(5),
  backoffMs: z.number().int().min(0).max(10_000).optional(),
});
export type PipelineRetry = z.infer<typeof PipelineRetrySchema>;

export const DriverBindingSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("exec"), binary: text, argsTemplate: z.array(z.string()),
    cwd: text.optional(), env: strings.optional(), stdinParam: text.optional(),
    jsonOutputPrefix: text.optional(), tempDirUrlParam: identifier.optional() }),
  z.strictObject({ type: z.literal("http"), method: text, urlTemplate: text,
    headers: strings.optional(), bodyTemplate: z.json().optional(),
    followRedirects: z.enum(["none", "same-origin", "https"]).optional(),
    job: HttpJobPollingSchema.optional() }),
  z.strictObject({ type: z.literal("ws"), url: text, messageTemplate: z.json(),
    matchPointer: jsonPointerSchema.optional(), matchEquals: z.json().optional() }),
  z.strictObject({ type: z.literal("cdp"), targetPort: z.number().int().min(1).max(65535).optional(),
    targetUrlPattern: text.max(512).optional(), targetTitlePattern: text.max(512).optional(),
    expressionTemplate: text, awaitPromise: z.boolean().optional() }),
  z.strictObject({ type: z.literal("applescript"), scriptTemplate: text,
    language: z.enum(["applescript", "jxa"]) }),
  z.strictObject({ type: z.literal("os-ax"), bundleId: text, selectorPath: text,
    action: text, valueParam: text.optional(), staticValue: text.optional(),
    queryParam: text.optional(), timeoutParam: text.optional(), langParam: text.optional() }),
  z.strictObject({ type: z.literal("mcp-client"), transport: z.enum(["stdio", "http"]),
    endpoint: text, args: z.array(z.string()).optional(), env: strings.optional(), toolName: text }),
  z.strictObject({ type: z.literal("acp-client"), command: text, args: z.array(z.string()).optional(),
    cwd: text.optional(), mode: z.enum(["slash-command", "prompt"]), commandName: text.optional() }),
  z.strictObject({ type: z.literal("jsonl"), command: text, args: z.array(z.string()).optional(),
    cwd: text.optional(), env: strings.optional(), requestTemplate: z.json(), closeStdinAfterRequest: z.boolean().optional(),
    settledPointer: jsonPointerSchema, settledEquals: z.json().optional(),
    textPointer: jsonPointerSchema.optional(), resultPointer: jsonPointerSchema.optional(),
    errorPointer: jsonPointerSchema.optional() }),
  z.strictObject({ type: z.literal("pty"), command: text, args: z.array(z.string()).optional(),
    cwd: text.optional(), env: strings.optional(), inputTemplate: text,
    readyMarker: text.max(256).optional(), doneMarker: text.max(256) }),
  z.strictObject({ type: z.literal("script"), entryFile: text, exportFunction: text.optional() }),
  z.strictObject({ type: z.literal("sqlite"), dbPath: text, sql: text.max(65_536),
    params: z.array(text).max(999).optional(), mode: z.enum(["read-only", "read-write"]).default("read-only").optional() }),
  z.strictObject({ type: z.literal("plist"), plistPath: text,
    operation: z.enum(["read", "get", "set", "delete"]).optional(), keyPath: text.max(1024).optional(),
    valueParam: identifier.optional(), valueType: z.enum(["string", "integer", "number", "boolean", "json"]).optional(),
    mode: z.enum(["read-only", "read-write"]).optional() }),
  z.strictObject({ type: z.literal("l4-hook"), pluginId: text, symbolOrOffset: text,
    signature: z.record(z.string(), z.json()).optional() }),
  z.strictObject({ type: z.literal("pipeline"), parallel: z.boolean().optional(), steps: z.array(z.strictObject({
    id: identifier, packageId: identifier.optional(), capabilityId: identifier, argsTemplate: z.record(z.string(), z.json()).optional(),
    dependsOn: z.array(identifier).max(32).optional(),
    when: PipelineConditionSchema.optional(),
    onError: z.enum(["abort", "skip", "fallback"]).optional(),
    fallbackValue: z.json().optional(),
    retry: PipelineRetrySchema.optional(),
  })).min(1).max(32), outputTemplate: z.json().optional() }),
]);

const safetyRank = { "read-only": 0, mutating: 1, destructive: 2 } as const;

export const JsonSchemaObjectSchema = z.record(z.string(), z.json());
export const CapabilitySchema = z.strictObject({
  id: identifier, name: text, description: z.string(), safetyLevel: SafetyLevelSchema,
  inputSchema: JsonSchemaObjectSchema, outputSchema: JsonSchemaObjectSchema.optional(),
  responseProjection: ResponseProjectionSchema.optional(),
  cacheTtlMs: z.number().int().min(0).max(3_600_000).optional(),
  examples: z.array(z.record(z.string(), z.json())).max(8).optional(),
  binding: DriverBindingSchema, evidence: z.array(EvidenceSchema),
}).superRefine((cap, ctx) => {
  if (cap.cacheTtlMs !== undefined && cap.cacheTtlMs > 0 && cap.safetyLevel !== "read-only") {
    ctx.addIssue({ code: "custom", path: ["cacheTtlMs"],
      message: "Response TTL caching (cacheTtlMs) is restricted to read-only capabilities" });
  }
  if (cap.safetyLevel === "read-only" && cap.binding.type === "sqlite" && cap.binding.mode === "read-write") {
    ctx.addIssue({ code: "custom", path: ["binding", "mode"],
      message: "Read-only capabilities cannot open SQLite in read-write mode" });
  }
  const binding = cap.binding;
  if (binding.type === "plist") {
    const issue = (key: string, message: string) => ctx.addIssue({ code: "custom", path: ["binding", key], message });
    const writes = binding.operation === "set" || binding.operation === "delete";
    if (cap.safetyLevel === "read-only" && (binding.mode === "read-write" || writes)) {
      issue("mode", "Read-only capabilities cannot use a write-enabled plist binding");
    }
    if (binding.keyPath !== undefined && binding.keyPath.split(".").some(part => !isSafePathKey(part))) {
      issue("keyPath", "Unsafe plist key path");
    }
    if ((writes || binding.operation === "get") && binding.keyPath === undefined) issue("keyPath", "A plist key path is required");
    if (writes && binding.mode !== "read-write") issue("mode", "Writing a plist requires read-write mode");
    if (binding.operation === "set" && !binding.valueParam) issue("valueParam", "Setting a plist value requires valueParam");
  }
});

export const SourceTypeSchema = z.enum([
  "cli", "mcp", "acp", "deconstructed-app", "openapi", "graphql", "protobuf", "asyncapi", "archive", "project", "vm", "custom",
]);

export const ConnectPackageSchema = z.strictObject({
  irVersion: z.enum(["1.0", "2.0"]), id: identifier, name: text, version: text, description: z.string(),
  sourceType: SourceTypeSchema,
  targetApp: z.strictObject({ appPath: text.optional(), bundleId: text.optional(),
    executablePath: text.optional() }).optional(),
  sessionStrategy: z.enum(["stateless", "daemon-pooled"]),
  pinned: z.boolean().optional(),
  metadata: z.record(z.string(), z.json()).optional(),
  exposedProtocols: z.strictObject({ cli: z.boolean(), mcp: z.boolean(), acp: z.boolean(), openapi: z.boolean().optional() }),
  capabilities: z.array(CapabilitySchema),
}).superRefine((pkg, ctx) => {
  const seen = new Set<string>();
  const byId = new Map(pkg.capabilities.map(cap => [cap.id, cap]));
  const edges = new Map<string, { target: string; path: (number | string)[] }[]>();
  for (const [index, cap] of pkg.capabilities.entries()) {
    if (seen.has(cap.id)) ctx.addIssue({
      code: "custom", path: ["capabilities", index, "id"], message: "Duplicate capability ID",
    });
    seen.add(cap.id);
    if (cap.binding.type === "acp-client" && cap.binding.mode === "slash-command" &&
      !cap.binding.commandName?.match(/^[A-Za-z0-9_.-]+$/)) {
      ctx.addIssue({ code: "custom", path: ["capabilities", index, "binding", "commandName"],
        message: "A valid slash command name is required" });
    }
    if (cap.binding.type !== "pipeline") continue;
    const stepIds = new Set<string>();
    const targets: NonNullable<ReturnType<typeof edges.get>> = [];
    edges.set(cap.id, targets);
    for (const [offset, step] of cap.binding.steps.entries()) {
      const path = ["capabilities", index, "binding", "steps", offset];
      if (stepIds.has(step.id)) ctx.addIssue({ code: "custom", path: [...path, "id"], message: "Duplicate pipeline step ID" });
      if (step.id.split(".").some(key => !key || forbiddenPathKeys.has(key))) {
        ctx.addIssue({ code: "custom", path: [...path, "id"], message: "Unsafe pipeline step ID" });
      }
      if (step.onError === "fallback" && step.fallbackValue === undefined) {
        ctx.addIssue({ code: "custom", path: [...path, "fallbackValue"], message: "onError='fallback' requires fallbackValue" });
      }
      if (step.dependsOn) {
        for (const dep of step.dependsOn) {
          if (!stepIds.has(dep)) {
            ctx.addIssue({ code: "custom", path: [...path, "dependsOn"],
              message: "Pipeline step '" + step.id + "' dependsOn unknown or forward step '" + dep + "'" });
          }
        }
      }
      stepIds.add(step.id);
      if (step.packageId !== undefined && step.packageId !== pkg.id) continue;
      const target = byId.get(step.capabilityId);
      const targetPath = [...path, "capabilityId"];
      if (!target || target.id === cap.id) {
        ctx.addIssue({ code: "custom", path: targetPath,
          message: target ? "A pipeline cannot reference itself" : "Unknown pipeline capability: " + step.capabilityId });
        continue;
      }
      if (safetyRank[target.safetyLevel] > safetyRank[cap.safetyLevel]) ctx.addIssue({
        code: "custom", path: targetPath, message: "Pipeline safety level must be at least " + target.safetyLevel + " to invoke " + target.id,
      });
      if (step.retry && step.retry.maxAttempts > 1 && target.safetyLevel !== "read-only") {
        ctx.addIssue({
          code: "custom", path: [...path, "retry"],
          message: "Automatic step retry is restricted to read-only capabilities to prevent duplicate external mutations",
        });
      }
      if (target.binding.type === "pipeline") targets.push({ target: target.id, path: targetPath });
    }
  }
  const visiting = new Set<string>(), done = new Set<string>();
  for (const id of edges.keys()) {
    if (done.has(id)) continue;
    const stack = [{ id, next: 0 }];
    visiting.add(id);
    while (stack.length) {
      const entry = stack.at(-1)!;
      const edge = edges.get(entry.id)?.[entry.next++];
      if (!edge) {
        visiting.delete(entry.id); done.add(entry.id); stack.pop();
      } else if (visiting.has(edge.target)) {
        ctx.addIssue({ code: "custom", path: edge.path, message: "Pipeline cycle: " +
          [...stack.slice(stack.findIndex(frame => frame.id === edge.target)).map(frame => frame.id), edge.target].join(" -> ") });
      } else if (!done.has(edge.target)) {
        visiting.add(edge.target); stack.push({ id: edge.target, next: 0 });
      }
    }
  }
});

export type SafetyLevel = z.infer<typeof SafetyLevelSchema>;
export type EvidenceLayer = z.infer<typeof EvidenceLayerSchema>;
export type Evidence = z.infer<typeof EvidenceSchema>;
export type DriverBinding = z.infer<typeof DriverBindingSchema>;
export type Binding<T extends DriverBinding["type"]> = Extract<DriverBinding, { type: T }>;
export type Capability = z.infer<typeof CapabilitySchema>;
export type SourceType = z.infer<typeof SourceTypeSchema>;
export type ConnectPackage = z.infer<typeof ConnectPackageSchema>;
export type ConnectIR = ConnectPackage;
export type JsonSchema = z.infer<typeof JsonSchemaObjectSchema>;
export type Inputs = Record<string, unknown>;
export const emptyInput: JsonSchema = { type: "object", properties: {}, additionalProperties: false };

type PipelineLocation = { packageId: string; capabilityId: string };
const pipelineKey = ({ packageId, capabilityId }: PipelineLocation) => packageId + ":" + capabilityId;

function walkPipelineGraph(roots: Iterable<PipelineLocation>, resolvePackage: (id: string) => ConnectPackage | undefined) {
  const packages = new Map<string, ConnectPackage>();
  const capabilities = new Map<string, Map<string, Capability>>();
  function get(location: PipelineLocation): Capability {
    const { packageId, capabilityId } = location;
    let byId = capabilities.get(packageId);
    if (!byId) {
      const pkg = resolvePackage(packageId);
      if (!pkg) throw new Error("Missing pipeline package: " + packageId + " (target " + pipelineKey(location) + ")");
      if (pkg.id !== packageId) throw new Error("Pipeline resolver returned package " + pkg.id + " for " + packageId);
      packages.set(packageId, pkg);
      capabilities.set(packageId, byId = new Map(pkg.capabilities.map(cap => [cap.id, cap])));
    }
    const cap = byId.get(capabilityId);
    if (!cap) throw new Error("Unknown pipeline capability: " + pipelineKey(location));
    return cap;
  }

  function frame(location: PipelineLocation, cap: Capability) {
    return { key: pipelineKey(location), packageId: location.packageId, cap, next: 0 };
  }
  const visiting = new Set<string>(), done = new Set<string>();
  for (const root of roots) {
    const key = pipelineKey(root);
    if (done.has(key)) continue;
    const stack = [frame(root, get(root))];
    visiting.add(key);
    while (stack.length) {
      const entry = stack.at(-1)!;
      const binding = entry.cap.binding;
      const step = binding.type === "pipeline" ? binding.steps[entry.next++] : undefined;
      if (!step) {
        visiting.delete(entry.key); done.add(entry.key); stack.pop();
        continue;
      }
      const location = { packageId: step.packageId ?? entry.packageId, capabilityId: step.capabilityId };
      const targetKey = pipelineKey(location);
      const target = get(location);
      if (safetyRank[target.safetyLevel] > safetyRank[entry.cap.safetyLevel]) {
        throw new Error("Pipeline safety level of " + entry.key + " must be at least " + target.safetyLevel + " to invoke " + targetKey);
      }
      if (step.retry && step.retry.maxAttempts > 1 && target.safetyLevel !== "read-only") {
        throw new Error("Automatic step retry is restricted to read-only capabilities: " + targetKey);
      }
      if (visiting.has(targetKey)) {
        const cycle = stack.slice(stack.findIndex(item => item.key === targetKey)).map(item => item.key);
        throw new Error("Pipeline cycle: " + [...cycle, targetKey].join(" -> "));
      }
      if (!done.has(targetKey)) { visiting.add(targetKey); stack.push(frame(location, target)); }
    }
  }
  return packages;
}

export function validatePackageCatalog(packages: readonly ConnectPackage[]): void {
  const byId = new Map<string, ConnectPackage>();
  for (const pkg of packages) {
    if (byId.has(pkg.id)) throw new Error("Duplicate package ID in pipeline catalog: " + pkg.id);
    byId.set(pkg.id, ConnectPackageSchema.parse(pkg));
  }
  function* roots() {
    for (const pkg of byId.values()) for (const cap of pkg.capabilities) {
      if (cap.binding.type === "pipeline") yield { packageId: pkg.id, capabilityId: cap.id };
    }
  }
  walkPipelineGraph(roots(), id => byId.get(id));
}

/** Resolve and validate only the external dependencies reachable from an invocation. */
export function resolvePipelinePackages(pkg: ConnectPackage, capabilityId: string,
  resolvePackage?: (id: string) => ConnectPackage | undefined): ReadonlyMap<string, ConnectPackage> {
  const root = ConnectPackageSchema.parse(pkg);
  return walkPipelineGraph([{ packageId: root.id, capabilityId }], id => {
    if (id === root.id) return root;
    const target = resolvePackage?.(id);
    return target && ConnectPackageSchema.parse(target);
  });
}

/** Fingerprint a capability and its reachable definitions from an already validated invocation graph. */
export function fingerprintResolvedCapability(capability: Capability, pkg?: ConnectPackage,
  resolvePackage?: (id: string) => ConnectPackage | undefined): string {
  let definition: unknown = capability;
  if (pkg && capability.binding.type === "pipeline") {
    const pending = [{ packageId: pkg.id, capabilityId: capability.id }];
    const seen = new Set<string>();
    const entries = [];
    while (pending.length) {
      const { packageId, capabilityId } = pending.pop()!;
      const key = packageId + ":" + capabilityId;
      if (seen.has(key)) continue;
      seen.add(key);
      const owner = packageId === pkg.id ? pkg : resolvePackage?.(packageId);
      const target = owner?.capabilities.find(cap => cap.id === capabilityId);
      if (!owner || !target) throw new Error("Missing resolved pipeline capability: " + key);
      entries.push({ packageId, sessionStrategy: owner.sessionStrategy, capability: target });
      if (target.binding.type === "pipeline") for (const step of target.binding.steps) {
        pending.push({ packageId: step.packageId ?? packageId, capabilityId: step.capabilityId });
      }
    }
    definition = entries;
  }
  // Keep the original encoding: existing approval fingerprints and keyed receipts use these bytes.
  return sha256Hex(JSON.stringify(definition, (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value));
}

const options = { strict: false, allErrors: true, ownProperties: true, addUsedSchema: false };
const ajv7 = new Ajv7(options);
const Ajv2020 = Ajv2020Import as unknown as typeof import("ajv/dist/2020.js").Ajv2020;
const ajv2020 = new Ajv2020(options);
const addFormats = addFormatsImport as unknown as typeof import("ajv-formats").default;
addFormats(ajv7);
addFormats(ajv2020);
const validators = new WeakMap<JsonSchema, ValidateFunction>();
const validatorHashCache = new Map<string, ValidateFunction>();
const MAX_SCHEMA_HASH_CACHE = 512;
let schemaL1Hits = 0;
let schemaL2Hits = 0;
let schemaCompiles = 0;

export interface SchemaCacheStats {
  l1Hits: number;
  l2Hits: number;
  compiles: number;
  size: number;
}

export function getSchemaCacheStats(): SchemaCacheStats {
  return { l1Hits: schemaL1Hits, l2Hits: schemaL2Hits, compiles: schemaCompiles, size: validatorHashCache.size };
}

export function resetSchemaCacheStats(): void {
  schemaL1Hits = 0;
  schemaL2Hits = 0;
  schemaCompiles = 0;
  validatorHashCache.clear();
}

function validator(schema: JsonSchema): ValidateFunction {
  const cached = validators.get(schema);
  if (cached) {
    schemaL1Hits++;
    return cached;
  }
  const dialect = schema.$schema;
  const isDraft7 = dialect === undefined || (typeof dialect === "string" && /draft-07/.test(dialect));
  let hashKey: string | undefined;
  try {
    hashKey = (isDraft7 ? "7:" : "2020:") + sha256Hex(canonicalJson(schema));
    const byHash = validatorHashCache.get(hashKey);
    if (byHash) {
      schemaL2Hits++;
      // Refresh LRU insertion order and bind to WeakMap for zero-hash L1 hits on the same object
      validatorHashCache.delete(hashKey);
      validatorHashCache.set(hashKey, byHash);
      validators.set(schema, byHash);
      return byHash;
    }
  } catch { /* Fall through to direct Ajv compilation so malformed schema errors match Ajv diagnostics. */ }
  const engine = isDraft7 ? ajv7 : ajv2020;
  const compiled = engine.compile(schema as AnySchema);
  if ("$async" in compiled && compiled.$async) throw new Error("Asynchronous JSON Schema validators are not supported");
  schemaCompiles++;
  validators.set(schema, compiled);
  if (hashKey) {
    if (validatorHashCache.size >= MAX_SCHEMA_HASH_CACHE) {
      const oldest = validatorHashCache.keys().next().value;
      if (oldest !== undefined) validatorHashCache.delete(oldest);
    }
    validatorHashCache.set(hashKey, compiled);
  }
  return compiled;
}

export function validateConnectPackage(value: unknown): ConnectPackage {
  assertSafeJsonKeys(value);
  const pkg = ConnectPackageSchema.parse(value);
  for (const cap of pkg.capabilities) {
    try {
      validator(cap.inputSchema);
      if (cap.outputSchema) validator(cap.outputSchema);
    } catch (error) {
      throw new Error("Invalid JSON Schema for capability " + cap.id + ": " + errorMessage(error));
    }
  }
  return pkg;
}

export function parseConnectPackage(source: string): ConnectPackage {
  return validateConnectPackage(parseStructuredDocument(source));
}

export function serializeConnectPackage(pkg: ConnectPackage, format: "yaml" | "json" = "json"): string {
  return stringifyStructuredDocument(validateConnectPackage(pkg), format);
}

export function validateCapabilityInput(capability: Pick<Capability, "inputSchema">, input: unknown): Inputs {
  assertSafeJsonKeys(input);
  const value = JsonSchemaObjectSchema.parse(input);
  const validate = validator(capability.inputSchema);
  if (!validate(value)) {
    throw new Error("Invalid capability input: " + validate.errors?.map(e =>
      (e.instancePath || "/") + " " + e.message + (e.keyword === "additionalProperties" ? " (" + e.params.additionalProperty + ")" : "")
    ).join("; "));
  }
  return value;
}

export function validateCapabilityOutput(capability: Pick<Capability, "outputSchema">, output: unknown): void {
  if (!capability.outputSchema) return;
  assertSafeJsonKeys(output);
  const validate = validator(capability.outputSchema);
  if (!validate(output)) throw new Error("Invalid capability output: " + validate.errors?.map(e =>
    (e.instancePath || "/") + " " + e.message).join("; "));
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const token = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;
const wholeToken = /^\{\{\s*([A-Za-z0-9_.-]+(?:\s*\?\?\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s{}]+))?)\s*\}\}$/;
const optionalArgToken = /^\{\{\?\s*([A-Za-z0-9_.-]+)\s*\}\}$/;
const conditionalFlagSwitchToken = /^\{\{\?\s*([A-Za-z0-9_.-]+)\s*:\s*(--[A-Za-z0-9][A-Za-z0-9_.-]*|-[A-Za-z0-9][A-Za-z0-9_.-]*)\s*\}\}$/;
const conditionalFlagValueToken = /^\{\{\?\s*([A-Za-z0-9_.-]+)\s*:\s*(--[A-Za-z0-9][A-Za-z0-9_.-]*|-[A-Za-z0-9][A-Za-z0-9_.-]*)([=:])\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}\s*\}\}$/;
const spreadArgToken = /^\{\{\.\.\.([A-Za-z0-9_.-]+)\}\}$/;

export function inputValue(input: Inputs, key: string): unknown {
  return evaluateTemplateExpr(input, key);
}

export function scalarText(value: unknown): string {
  if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
    return String(value);
  }
  throw new Error("Expected a string, number, or boolean template value");
}

export function interpolateString(template: string, params: Inputs,
  encode: (value: unknown, key: string) => string = scalarText): string {
  return interpolateTemplateString(template, params, encode);
}

export function interpolateValue(template: unknown, params: Inputs): unknown {
  return renderStructuredValue(template, params, scalarText);
}

export interface PipelinePreview {
  stepOutput(reference: string): string;
  isPlaceholder(value: unknown): boolean;
}

const own = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;

function lookupPipelinePath(reference: string, input: Inputs, stepOutputs: Readonly<Inputs>, preview?: PipelinePreview): unknown {
  const path = reference.split(".");
  if (path.some(key => !isSafePathKey(key))) throw new Error("Unsafe pipeline template path: " + reference);
  if (path[0] === "steps" && path.length > 1) {
    // 1) Prefer explicit `steps.<id>.output...` so step IDs containing dots remain unambiguous.
    for (let i = path.length - 1; i > 1; i--) {
      if (path[i] !== "output") continue;
      const id = path.slice(1, i).join(".");
      if (!Object.hasOwn(stepOutputs, id)) continue;
      return preview ? preview.stepOutput(reference) : path.slice(i + 1).reduce<unknown>(own, own(stepOutputs, id));
    }
    // 2) ConnectIR v2.0 shorthand: `steps.<id>` or `steps.<id>.<field>...`
    for (let i = path.length; i >= 2; i--) {
      const id = path.slice(1, i).join(".");
      if (!Object.hasOwn(stepOutputs, id)) continue;
      return preview ? preview.stepOutput(reference) : path.slice(i).reduce<unknown>(own, own(stepOutputs, id));
    }
    return undefined;
  }
  const keys = path[0] === "input" && path.length > 1 ? path.slice(1) : path;
  const exact = own(input, keys.join("."));
  return exact === undefined ? keys.reduce<unknown>((current, key) =>
    preview?.isPlaceholder(current) ? current : own(current, key), input) : exact;
}

export function resolvePipelineValue(template: unknown, input: Inputs, stepOutputs: Readonly<Inputs>, preview?: PipelinePreview): unknown {
  const lookup = (reference: string): unknown => {
    const value = lookupPipelinePath(reference, input, stepOutputs, preview);
    if (value === undefined) throw new Error("Missing pipeline template parameter: " + reference);
    assertSafeJsonKeys(value);
    return value;
  };
  const render = (value: unknown): unknown => {
    if (typeof value === "string") {
      const opt = optionalArgToken.exec(value);
      if (opt) {
        const val = lookupPipelinePath(opt[1], input, stepOutputs, preview);
        if (val !== undefined) assertSafeJsonKeys(val);
        return val;
      }
      const match = wholeToken.exec(value);
      if (match && !match[1].includes("??")) return lookup(match[1]);
      if (match && match[1].includes("??")) {
        const [ref, fb] = match[1].split("??").map(s => s.trim());
        const val = lookupPipelinePath(ref, input, stepOutputs, preview);
        return val !== undefined ? val : evaluateTemplateExpr({}, `missing ?? ${fb}`);
      }
      return value.replace(token, (_, key: string) => scalarText(lookup(key)));
    }
    if (Array.isArray(value)) return value.map(render).filter(item => item !== undefined);
    if (value !== null && typeof value === "object") {
      const rec = value as Record<string, unknown>;
      if (typeof rec.$ec === "string" && Object.keys(rec).every(k => k === "$ec" || k === "default")) {
        const val = lookupPipelinePath(rec.$ec, input, stepOutputs, preview);
        if (val !== undefined) { assertSafeJsonKeys(val); return val; }
        if (Object.hasOwn(rec, "default")) return rec.default;
        throw new Error("Missing pipeline template parameter: " + rec.$ec);
      }
      if (typeof rec.$ecOptional === "string" && Object.keys(rec).length === 1) {
        const val = lookupPipelinePath(rec.$ecOptional, input, stepOutputs, preview);
        if (val !== undefined) assertSafeJsonKeys(val);
        return val;
      }
      const out: Record<string, unknown> = {};
      for (const [rawKey, child] of Object.entries(rec)) {
        const isOpt = rawKey.startsWith("?") && rawKey.length > 1;
        const cleanKey = isOpt ? rawKey.slice(1) : rawKey;
        if (forbiddenPathKeys.has(cleanKey)) throw new Error("Unsafe pipeline template key: " + cleanKey);
        if (isOpt && typeof child === "string" && wholeToken.test(child)) {
          const ref = wholeToken.exec(child)![1].split("??")[0].trim();
          const val = lookupPipelinePath(ref, input, stepOutputs, preview);
          if (val === undefined) continue;
          assertSafeJsonKeys(val);
          out[cleanKey] = val;
          continue;
        }
        const rendered = render(child);
        if (rendered !== undefined) out[cleanKey] = rendered;
      }
      return out;
    }
    return value;
  };
  return render(template);
}

export function resolvePipelineStepArgs(template: Binding<"pipeline">["steps"][number]["argsTemplate"],
  input: Inputs, stepOutputs: Readonly<Inputs>, preview?: PipelinePreview): Inputs {
  return resolvePipelineValue(template ?? {}, input, stepOutputs, preview) as Inputs;
}

export function jsonEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key =>
    !forbiddenPathKeys.has(key) && Object.hasOwn(b, key) && jsonEquals(own(a, key), own(b, key)));
}

export function evaluatePipelineCondition(condition: PipelineCondition, input: Inputs, stepOutputs: Readonly<Inputs>,
  preview?: PipelinePreview): "matched" | "skipped" | "deferred" {
  let deferred = false;
  const value = lookupPipelinePath(condition.path, input, stepOutputs, preview && {
    isPlaceholder: v => preview.isPlaceholder(v),
    stepOutput: reference => { deferred = true; return preview.stepOutput(reference); },
  });
  if (deferred || preview?.isPlaceholder(value)) return "deferred";
  const finite = typeof value === "number" && Number.isFinite(value);
  const strVal = typeof value === "string" ? value : undefined;
  const containsOk = condition.contains === undefined ||
    (strVal !== undefined ? strVal.includes(condition.contains) : Array.isArray(value) && value.some(item => jsonEquals(item, condition.contains)));
  const regexOk = condition.matchesRegex === undefined ||
    (strVal !== undefined && new RegExp(condition.matchesRegex).test(strVal));
  return ((condition.exists === undefined || condition.exists === (value !== undefined)) &&
    (condition.equals === undefined || jsonEquals(value, condition.equals)) &&
    (condition.notEquals === undefined || !jsonEquals(value, condition.notEquals)) &&
    (condition.gt === undefined || (finite && value > condition.gt)) &&
    (condition.lt === undefined || (finite && value < condition.lt)) &&
    (condition.in === undefined || condition.in.some(item => jsonEquals(value, item))) &&
    containsOk && regexOk) ? "matched" : "skipped";
}

const flagPattern = /^(?:--[A-Za-z0-9][A-Za-z0-9_.-]*|-[A-Za-z0-9][A-Za-z0-9_.-]*)$/;
function pushFlagValue(args: string[], flag: string, value: unknown): void {
  const str = typeof value === "object" && value !== null ? JSON.stringify(value) : scalarText(value);
  if (str.startsWith("-")) {
    if (!flag.startsWith("--")) throw new Error("Dash-prefixed values require a long flag: " + flag);
    args.push(flag + "=" + str);
  } else args.push(flag, str);
}

export function interpolateArgs(templates: readonly string[], params: Inputs, schema?: JsonSchema): string[] {
  const args: string[] = [];
  let operandsOnly = false;
  const properties = schema?.properties as Record<string, { "x-ec-flag"?: string; "x-ec-boolean-value"?: boolean }> | undefined;
  const operands = schema?.["x-ec-operands"] as string[] | undefined;
  for (const [index, template] of templates.entries()) {
    const condSwitch = conditionalFlagSwitchToken.exec(template);
    if (condSwitch) {
      if (operandsOnly) throw new Error("Conditional flags cannot appear after --");
      const [, key, flag] = condSwitch;
      const resolved = resolveInputPath(params, key);
      if (!resolved.found || resolved.value === null || resolved.value === false || resolved.value === "") continue;
      if (resolved.value === true) args.push(flag);
      else for (const item of Array.isArray(resolved.value) ? resolved.value : [resolved.value]) pushFlagValue(args, flag, item);
      continue;
    }
    const condVal = conditionalFlagValueToken.exec(template);
    if (condVal) {
      if (operandsOnly) throw new Error("Conditional flags cannot appear after --");
      const [, guardKey, flag, sep, valKey] = condVal;
      const guardRes = resolveInputPath(params, guardKey);
      if (!guardRes.found || guardRes.value === null || guardRes.value === false) continue;
      const valRes = resolveInputPath(params, valKey);
      if (!valRes.found || valRes.value === null) continue;
      for (const item of Array.isArray(valRes.value) ? valRes.value : [valRes.value]) {
        if (sep === "=" && flag.startsWith("--")) args.push(flag + "=" + scalarText(item));
        else pushFlagValue(args, flag, item);
      }
      continue;
    }
    const optional = optionalArgToken.exec(template);
    if (optional) {
      const resolved = resolveInputPath(params, optional[1]);
      if (!resolved.found || resolved.value === null) continue;
      const value = scalarText(resolved.value);
      if (!operandsOnly && value.startsWith("-")) throw new Error("Dash-prefixed positional values require a literal -- delimiter");
      args.push(value);
      continue;
    }
    if (template === "{{...operands}}") {
      const values: string[] = [];
      let gap = false;
      for (const key of operands ?? []) {
        if (!Object.hasOwn(params, key) || params[key] === undefined) { gap = true; continue; }
        if (gap) throw new Error("Cannot provide positional operand " + key + " after an omitted operand");
        const value = params[key];
        for (const item of Array.isArray(value) ? value : [value]) values.push(scalarText(item));
      }
      if (!operandsOnly && values.some(value => value.startsWith("-"))) args.push("--");
      args.push(...values);
      continue;
    }
    if (template === "{{...flags}}") {
      if (operandsOnly) throw new Error("Automatic flags cannot appear after --");
      for (const [key, value] of Object.entries(params)) {
        if (value == null || operands?.includes(key)) continue;
        const option = properties && Object.hasOwn(properties, key) ? properties[key] : undefined;
        const flag = option?.["x-ec-flag"] ?? "--" + key;
        if (!flagPattern.test(flag)) throw new Error("Invalid flag name: " + flag);
        if (typeof value === "boolean" && !option?.["x-ec-boolean-value"]) {
          if (value) args.push(flag);
        } else for (const item of Array.isArray(value) ? value : [value]) pushFlagValue(args, flag, item);
      }
      continue;
    }
    const spreadMatch = spreadArgToken.exec(template);
    if (spreadMatch) {
      const resolved = resolveInputPath(params, spreadMatch[1]);
      if (!resolved.found || resolved.value === null) continue;
      const list = Array.isArray(resolved.value) ? resolved.value : [resolved.value];
      for (const item of list) {
        const str = scalarText(item);
        if (index === 0 && !operandsOnly && str.startsWith("-")) {
          throw new Error("Dash-prefixed positional values require a literal -- delimiter");
        }
        args.push(str);
      }
      continue;
    }
    const match = wholeToken.exec(template);
    if (match) {
      const value = inputValue(params, match[1]);
      const last = args.at(-1);
      if (!operandsOnly && last && flagPattern.test(last) && templates[index - 1] === last) {
        args.pop();
        for (const item of Array.isArray(value) ? value : [value]) pushFlagValue(args, last, item);
      } else for (const item of Array.isArray(value) ? value : [value]) {
        const str = scalarText(item);
        if (!operandsOnly && str.startsWith("-")) throw new Error("Dash-prefixed positional values require a literal -- delimiter");
        args.push(str);
      }
      continue;
    }
    const str = interpolateString(template, params);
    if (!operandsOnly && str !== template && str.startsWith("-") &&
      !/^(?:--[A-Za-z0-9][A-Za-z0-9_.-]*|-env:[A-Za-z0-9_.-]+)=/.test(template)) {
      throw new Error("Template parameters cannot alter option names");
    }
    if (template === "--") operandsOnly = true;
    args.push(str);
  }
  if (args.some(arg => arg.includes("\0"))) throw new Error("Arguments cannot contain NUL bytes");
  return args;
}

export function capabilityId(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "") || "target";
}
