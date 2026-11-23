import { z } from "zod";
import { Ajv as Ajv7, type AnySchema, type ValidateFunction } from "ajv";
import Ajv2020Import from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import { parseStructuredDocument, stringifyStructuredDocument } from "./document.js";
export { parseStructuredDocument } from "./document.js";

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
  const pending = [value];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const current = pending.pop();
    if (current === null || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    for (const key of Object.keys(current)) {
      if (forbiddenPathKeys.has(key)) throw new Error("Unsafe JSON key: " + key);
      pending.push(Object.getOwnPropertyDescriptor(current, key)?.value);
    }
  }
}
export const EvidenceSchema = z.strictObject({
  layer: EvidenceLayerSchema, source: text, locator: text,
  confidence: z.number().min(0).max(1), verifiedAt: z.iso.datetime({ offset: true }).optional(),
  notes: z.string().optional(),
});

export const PipelineConditionSchema = z.strictObject({
  path: text.max(512),
  exists: z.boolean().optional(), equals: z.json().optional(), notEquals: z.json().optional(),
  gt: z.number().finite().optional(), lt: z.number().finite().optional(), in: z.array(z.json()).max(100).optional(),
}).superRefine((cond, ctx) => {
  if (cond.path.split(".").some(part => !isSafePathKey(part))) {
    ctx.addIssue({ code: "custom", path: ["path"], message: "Unsafe pipeline condition path" });
  }
  if (cond.exists === undefined && cond.equals === undefined && cond.notEquals === undefined &&
      cond.gt === undefined && cond.lt === undefined && cond.in === undefined) {
    ctx.addIssue({ code: "custom", path: [], message: "Pipeline step condition requires at least one operator" });
  }
});
export type PipelineCondition = z.infer<typeof PipelineConditionSchema>;

export const DriverBindingSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("exec"), binary: text, argsTemplate: z.array(z.string()),
    cwd: text.optional(), env: strings.optional(), stdinParam: text.optional(),
    jsonOutputPrefix: text.optional(), tempDirUrlParam: identifier.optional() }),
  z.strictObject({ type: z.literal("http"), method: text, urlTemplate: text,
    headers: strings.optional(), bodyTemplate: z.json().optional() }),
  z.strictObject({ type: z.literal("ws"), url: text, messageTemplate: z.json() }),
  z.strictObject({ type: z.literal("cdp"), targetPort: z.number().int().min(1).max(65535).optional(),
    expressionTemplate: text, awaitPromise: z.boolean().optional() }),
  z.strictObject({ type: z.literal("applescript"), scriptTemplate: text,
    language: z.enum(["applescript", "jxa"]) }),
  z.strictObject({ type: z.literal("os-ax"), bundleId: text, selectorPath: text,
    action: text, valueParam: text.optional() }),
  z.strictObject({ type: z.literal("mcp-client"), transport: z.enum(["stdio", "http"]),
    endpoint: text, args: z.array(z.string()).optional(), env: strings.optional(), toolName: text }),
  z.strictObject({ type: z.literal("acp-client"), command: text, args: z.array(z.string()).optional(),
    cwd: text.optional(), mode: z.enum(["slash-command", "prompt"]), commandName: text.optional() }),
  z.strictObject({ type: z.literal("script"), entryFile: text, exportFunction: text.optional() }),
  z.strictObject({ type: z.literal("sqlite"), dbPath: text, sql: text.max(65_536),
    params: z.array(text).max(999).optional(), mode: z.enum(["read-only", "read-write"]).default("read-only").optional() }),
  z.strictObject({ type: z.literal("plist"), plistPath: text,
    operation: z.enum(["read", "get", "set", "delete"]).optional(), keyPath: text.max(1024).optional(),
    valueParam: identifier.optional(), valueType: z.enum(["string", "integer", "number", "boolean", "json"]).optional(),
    mode: z.enum(["read-only", "read-write"]).optional() }),
  z.strictObject({ type: z.literal("l4-hook"), pluginId: text, symbolOrOffset: text,
    signature: z.record(z.string(), z.json()).optional() }),
  z.strictObject({ type: z.literal("pipeline"), steps: z.array(z.strictObject({
    id: identifier, packageId: identifier.optional(), capabilityId: identifier, argsTemplate: z.record(z.string(), z.json()).optional(),
    when: PipelineConditionSchema.optional(),
  })).min(1).max(16), outputTemplate: z.json().optional() }),
]);

const safetyRank = { "read-only": 0, mutating: 1, destructive: 2 } as const;

export const JsonSchemaObjectSchema = z.record(z.string(), z.json());
export const CapabilitySchema = z.strictObject({
  id: identifier, name: text, description: z.string(), safetyLevel: SafetyLevelSchema,
  inputSchema: JsonSchemaObjectSchema, outputSchema: JsonSchemaObjectSchema.optional(),
  binding: DriverBindingSchema, evidence: z.array(EvidenceSchema),
}).superRefine((cap, ctx) => {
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
export const ConnectPackageSchema = z.strictObject({
  irVersion: z.literal("1.0"), id: identifier, name: text, version: text, description: z.string(),
  sourceType: z.enum(["cli", "mcp", "acp", "deconstructed-app", "openapi", "custom"]),
  targetApp: z.strictObject({ appPath: text.optional(), bundleId: text.optional(),
    executablePath: text.optional() }).optional(),
  sessionStrategy: z.enum(["stateless", "daemon-pooled"]),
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
      // Checking every edge also enforces the safety ordering along every path.
      if (safetyRank[target.safetyLevel] > safetyRank[entry.cap.safetyLevel]) {
        throw new Error("Pipeline safety level of " + entry.key + " must be at least " + target.safetyLevel + " to invoke " + targetKey);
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

const options = { strict: false, allErrors: true, ownProperties: true, addUsedSchema: false };
const ajv7 = new Ajv7(options);
const Ajv2020 = Ajv2020Import as unknown as typeof import("ajv/dist/2020.js").Ajv2020;
const ajv2020 = new Ajv2020(options);
const addFormats = addFormatsImport as unknown as typeof import("ajv-formats").default;
addFormats(ajv7);
addFormats(ajv2020);
const validators = new WeakMap<JsonSchema, ValidateFunction>();

function validator(schema: JsonSchema): ValidateFunction {
  const cached = validators.get(schema);
  if (cached) return cached;
  const dialect = schema.$schema;
  const engine = dialect === undefined || (typeof dialect === "string" && /draft-07/.test(dialect))
    ? ajv7 : ajv2020;
  const compiled = engine.compile(schema as AnySchema);
  if ("$async" in compiled && compiled.$async) throw new Error("Asynchronous JSON Schema validators are not supported");
  validators.set(schema, compiled);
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
const wholeToken = /^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}$/;
const optionalArgToken = /^\{\{\?([A-Za-z0-9_.-]+)\}\}$/;
export function inputValue(input: Inputs, key: string): unknown {
  if (forbiddenPathKeys.has(key)) throw new Error("Unsafe template parameter: " + key);
  const value = Object.getOwnPropertyDescriptor(input, key)?.value;
  if (value === undefined) throw new Error("Missing template parameter: " + key);
  return value;
}
export function scalarText(value: unknown): string {
  if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
    return String(value);
  }
  throw new Error("Expected a string, number, or boolean template value");
}

export function interpolateString(template: string, params: Inputs,
  encode: (value: unknown, key: string) => string = scalarText): string {
  return template.replace(token, (_, key: string) => encode(inputValue(params, key), key));
}

export function interpolateValue(template: unknown, params: Inputs): unknown {
  if (typeof template === "string") {
    const match = wholeToken.exec(template);
    return match ? inputValue(params, match[1]) : interpolateString(template, params);
  }
  if (Array.isArray(template)) return template.map(x => interpolateValue(x, params));
  if (template !== null && typeof template === "object") {
    return Object.fromEntries(Object.entries(template).map(([key, value]) => [key, interpolateValue(value, params)]));
  }
  return template;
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
    // Prefer the longest known step ID, since IDs can contain dots.
    for (let i = path.length - 1; i > 1; i--) {
      if (path[i] !== "output") continue;
      const id = path.slice(1, i).join(".");
      if (!Object.hasOwn(stepOutputs, id)) continue;
      return preview ? preview.stepOutput(reference) : path.slice(i + 1).reduce<unknown>(own, own(stepOutputs, id));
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
      const match = wholeToken.exec(value);
      return match ? lookup(match[1]) : value.replace(token, (_, key: string) => scalarText(lookup(key)));
    }
    if (Array.isArray(value)) return value.map(render);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => {
      if (forbiddenPathKeys.has(key)) throw new Error("Unsafe pipeline template key: " + key);
      return [key, render(child)];
    }));
    return value;
  };
  return render(template);
}

export function resolvePipelineStepArgs(template: Binding<"pipeline">["steps"][number]["argsTemplate"],
  input: Inputs, stepOutputs: Readonly<Inputs>, preview?: PipelinePreview): Inputs {
  return resolvePipelineValue(template ?? {}, input, stepOutputs, preview) as Inputs;
}

function jsonEquals(a: unknown, b: unknown): boolean {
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
  return ((condition.exists === undefined || condition.exists === (value !== undefined)) &&
    (condition.equals === undefined || jsonEquals(value, condition.equals)) &&
    (condition.notEquals === undefined || !jsonEquals(value, condition.notEquals)) &&
    (condition.gt === undefined || (finite && value > condition.gt)) &&
    (condition.lt === undefined || (finite && value < condition.lt)) &&
    (condition.in === undefined || condition.in.some(item => jsonEquals(value, item)))) ? "matched" : "skipped";
}

const flagPattern = /^(?:--[A-Za-z0-9][A-Za-z0-9_.-]*|-[A-Za-z0-9])$/;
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
    const optional = optionalArgToken.exec(template);
    if (optional) {
      if (!Object.hasOwn(params, optional[1])) continue;
      const value = scalarText(inputValue(params, optional[1]));
      if (!operandsOnly && value.startsWith("-")) throw new Error("Dash-prefixed positional values require a literal -- delimiter");
      args.push(value);
      continue;
    }
    if (template === "{{...operands}}") {
      const values: string[] = [];
      let gap = false;
      for (const key of operands ?? []) {
        if (!Object.hasOwn(params, key)) { gap = true; continue; }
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
