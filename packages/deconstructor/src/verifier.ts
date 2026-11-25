import { DriverDispatcher } from "@everything-connect/drivers";
import { errorMessage, isSafePathKey, resolvePipelinePackages, validateCapabilityInput, validateCapabilityOutput, validateConnectPackage,
  type Capability, type ConnectPackage, type Inputs, type JsonSchema, type SafetyLevel } from "@everything-connect/ir";
import { synthesizeRegexSamples } from "./regex-synth.js";

const maxChoices = 64;
const maxCollection = 128;
type Rule = Record<string, unknown>;
const object = (value: unknown): value is Rule => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value: unknown, key: string) => object(value) || Array.isArray(value) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0;
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;

const formatSamples: Record<string, string> = {
  date: "2026-01-01", time: "12:00:00Z", "date-time": "2026-01-01T12:00:00Z", duration: "P1D",
  email: "sample@example.com", "idn-email": "sample@example.com", hostname: "example.com",
  "idn-hostname": "example.com", ipv4: "192.0.2.1", ipv6: "2001:db8::1",
  uri: "https://example.com/sample", url: "https://example.com/sample", "uri-reference": "sample",
  iri: "https://example.com/sample", "iri-reference": "sample", "uri-template": "https://example.com/{item}",
  uuid: "00000000-0000-4000-8000-000000000001", regex: "sample", "json-pointer": "/sample",
  "relative-json-pointer": "0/sample", byte: "c2FtcGxl",
};

export function synthesizeCapabilityInput(schema: JsonSchema): { ok: true; input: Inputs } | { ok: false; reason: string } {
  let budget = 20_000;
  function pointer(ref: string): unknown {
    if (ref === "#") return schema;
    if (!ref.startsWith("#/")) return undefined;
    const parts = decodeURIComponent(ref.slice(2)).split("/").map(key => key.replace(/~1/g, "/").replace(/~0/g, "~"));
    return parts.every(isSafePathKey) ? parts.reduce<unknown>(own, schema) : undefined;
  }

  // Expand alternatives while retaining each branch's sibling constraints.
  function variants(rules: unknown[], depth: number, stack = new Set<Rule>()): Rule[][] {
    if (--budget <= 0 || depth > 24) return [];
    let result: Rule[][] = [[]];
    for (const rule of rules) {
      if (rule === false) return [];
      if (!object(rule)) continue;
      if (stack.has(rule)) return [];
      const nextStack = new Set(stack).add(rule);
      const product = (choices: Rule[][]) => {
        const next: Rule[][] = [];
        outer: for (const left of result) for (const right of choices) {
          next.push([...left, ...right]);
          if (next.length >= maxChoices) break outer;
        }
        result = next;
      };
      product([[rule]]);
      if (typeof rule.$ref === "string") {
        const target = pointer(rule.$ref);
        if (target === undefined) return [];
        product(variants([target], depth + 1, nextStack));
      }
      if (Array.isArray(rule.allOf)) product(variants(rule.allOf, depth + 1, nextStack));
      for (const keyword of ["oneOf", "anyOf"]) if (Array.isArray(rule[keyword])) {
        const branches = [];
        for (const branch of rule[keyword].slice(0, maxChoices)) {
          branches.push(...variants([branch], depth + 1, nextStack));
          if (branches.length >= maxChoices) break;
        }
        product(branches.slice(0, maxChoices));
      }
      if (!result.length) break;
    }
    return result;
  }

  function* samples(rules: unknown[], depth: number, objectRoot = false): Generator<unknown> {
    if (--budget <= 0 || depth > 16) return;
    for (const group of variants(rules, 0)) {
      if (--budget <= 0) return;
      const explicit = group.flatMap(rule => [
        ...(Object.hasOwn(rule, "const") ? [rule.const] : []), ...list(rule.enum).slice(0, maxChoices),
        ...(Object.hasOwn(rule, "default") ? [rule.default] : []),
      ]);
      yield* explicit.filter(value => !objectRoot || object(value));
      if (group.some(rule => Object.hasOwn(rule, "const") || Array.isArray(rule.enum))) continue;
      const declared = group.map(rule => typeof rule.type === "string" ? [rule.type] : list(rule.type)).filter(types => types.length);
      const properties = group.flatMap(rule => object(rule.properties) ? Object.keys(rule.properties) : []);
      const required = [...new Set(group.flatMap(rule => list(rule.required).filter((key): key is string => typeof key === "string")))];
      const types = objectRoot ? ["object"] : ["object", "array", "string", "integer", "number", "boolean", "null"];
      const bound = (key: string, combine: (...values: number[]) => number, fallback: number) =>
        combine(fallback, ...group.flatMap(rule => number(rule[key]) ?? []));
      for (const type of types) {
        if (declared.some(set => !set.includes(type) && !(type === "integer" && set.includes("number")))) continue;
        if (type === "object") {
          const keys = [...new Set([...required, ...properties])].filter(isSafePathKey);
          const min = bound("minProperties", Math.max, 0), max = bound("maxProperties", Math.min, maxCollection);
          if (required.some(key => !isSafePathKey(key)) || required.length > max || min > max) continue;
          if (keys.length < min && !group.some(rule => rule.additionalProperties === false)) {
            for (let i = 1; keys.length < min; i++) if (!keys.includes("sample" + i)) keys.push("sample" + i);
          }
          const requiredCount = Math.max(min, required.length);
          const preferred = new Set([...keys.slice(0, requiredCount), ...properties.filter(key =>
            isSafePathKey(key) && group.some(rule => {
              const property = own(rule.properties, key);
              return object(property) && Object.hasOwn(property, "default");
            }))]);
          const selections = [[...preferred].slice(0, max), keys.slice(0, requiredCount), keys.slice(0, max)];
          for (const selection of selections) {
            if (!selection.length) { yield {}; continue; }
            const choices = selection.map(key => [...take(samples(group.map(rule => own(rule.properties, key) ??
              (Object.hasOwn(rule, "additionalProperties") ? rule.additionalProperties : true)), depth + 1), 16)]);
            if (choices.some(values => !values.length)) continue;
            for (const values of combinations(choices)) yield Object.fromEntries(selection.map((key, i) => [key, values[i]]));
          }
        } else if (type === "array") {
          const tuples = group.map(rule => list(rule.prefixItems ?? rule.items));
          const min = bound("minItems", Math.max, 0), max = bound("maxItems", Math.min, maxCollection);
          const preferred = Math.max(min, ...tuples.map(tuple => tuple.length), group.some(rule => rule.contains !== undefined) ? 1 : 0);
          for (const size of new Set([preferred, min, Math.max(min, 1)])) {
            if (size > max) continue;
            const choices = Array.from({ length: size }, (_, index) => [...take(samples(group.flatMap((rule, i) => [
              tuples[i][index] ?? (Array.isArray(rule.items) ? rule.additionalItems : rule.items) ?? true,
              ...(index === 0 && rule.contains !== undefined ? [rule.contains] : []),
            ]), depth + 1), 16)]);
            if (choices.every(values => values.length)) yield* combinations(choices);
          }
        } else if (type === "string") {
          const min = bound("minLength", Math.max, 0), max = bound("maxLength", Math.min, 4096);
          if (min > max) continue;
          const patterns = group.flatMap(rule => typeof rule.pattern === "string" ? [rule.pattern] : []);
          for (const pat of patterns) {
            for (const witness of synthesizeRegexSamples(pat, min, max)) yield witness;
          }
          const formats = group.flatMap(rule => typeof rule.format === "string" && Object.hasOwn(formatSamples, rule.format)
            ? [formatSamples[rule.format]] : []);
          yield* formats;
          for (const value of ["sample", "value", "a", "A", "1", "0", ""]) {
            const text = (value || (min ? "a" : "")).padEnd(min, value || "a").slice(0, max);
            yield text;
          }
        } else if (type === "number" || type === "integer") {
          const low = bound("minimum", Math.max, -Infinity), high = bound("maximum", Math.min, Infinity);
          const exclusiveLow = bound("exclusiveMinimum", Math.max, -Infinity);
          const exclusiveHigh = bound("exclusiveMaximum", Math.min, Infinity);
          let min = Math.max(low, exclusiveLow), max = Math.min(high, exclusiveHigh);
          if (type === "integer") {
            min = Number.isFinite(min) ? Math.ceil(min) + Number(min === exclusiveLow && Number.isInteger(min)) : -Infinity;
            max = Number.isFinite(max) ? Math.floor(max) - Number(max === exclusiveHigh && Number.isInteger(max)) : Infinity;
          }
          if (min > max) continue;
          const center = Math.max(min, Math.min(max, 0));
          const values = [center, min, max, min + 1, max - 1, min / 2 + max / 2, 0, 1, -1];
          for (const rule of group) {
            const unit = number(rule.multipleOf);
            if (unit && unit > 0) values.push(Math.ceil(center / unit) * unit, Math.floor(center / unit) * unit, unit);
          }
          for (const value of values) if (Number.isFinite(value)) yield type === "integer" ? Math.round(value) : value;
        } else if (type === "boolean") { yield true; yield false; }
        else if (type === "null") yield null;
      }
    }
  }

  try {
    let reason = "Could not synthesize a bounded sample for the input schema";
    for (const candidate of take(samples([schema], 0, true), 256)) {
      try { return { ok: true, input: validateCapabilityInput({ inputSchema: schema }, candidate) }; }
      catch (error) { reason = errorMessage(error); }
    }
    return { ok: false, reason };
  } catch (error) { return { ok: false, reason: errorMessage(error) }; }
}

function* take<T>(values: Iterable<T>, limit: number): Generator<T> {
  let size = 0;
  for (const value of values) {
    yield value;
    if (++size >= limit) return;
  }
}

function* combinations(choices: unknown[][]): Generator<unknown[]> {
  const first = choices.map(values => values[0]);
  yield first;
  let remaining = maxChoices - 1;
  // Vary each position before taking a bounded cross product.
  for (let i = 0; i < choices.length && remaining > 0; i++) {
    for (const value of choices[i].slice(1)) {
      yield first.map((original, index) => i === index ? value : original);
      if (--remaining <= 0) return;
    }
  }
  const indexes = choices.map(() => 0);
  while (remaining > 0 && indexes.length) {
    let i = indexes.length - 1;
    while (i >= 0 && ++indexes[i] >= choices[i].length) indexes[i--] = 0;
    if (i < 0) return;
    if (indexes.filter(Boolean).length < 2) continue;
    yield indexes.map((index, position) => choices[position][index]);
    remaining--;
  }
}

export interface PackageVerificationOptions {
  cwd?: string; axProbeBinaryPath?: string; packages?: readonly ConnectPackage[]; liveReadOnly?: boolean; signal?: AbortSignal;
}
export interface CapabilityVerification {
  capabilityId: string; safetyLevel: SafetyLevel; status: "verified" | "skipped" | "failed";
  stage: "synthesis" | "dry-run" | "live-read-only"; sampleInput?: Inputs; preview?: unknown; error?: string;
}
export interface PackageVerificationReport {
  packageId: string; verifiedAt: string; mode: "dry-run" | "live-read-only"; status: "passed" | "partial" | "failed";
  summary: Record<CapabilityVerification["status"], number>; capabilities: CapabilityVerification[];
}

function liveBlockReason(pkg: ConnectPackage, cap: Capability, resolvePackage: (id: string) => ConnectPackage | undefined): string | undefined {
  const packages = resolvePipelinePackages(pkg, cap.id, resolvePackage);
  const pending = [{ pkg, cap }], seen = new Set<Capability>();
  for (let index = 0; index < pending.length; index++) {
    const item = pending[index], { binding, safetyLevel } = item.cap;
    if (seen.has(item.cap)) continue;
    seen.add(item.cap);
    if (safetyLevel !== "read-only") return "Live verification only executes read-only capabilities";
    if (binding.type === "os-ax" && binding.action !== "AXReadValue") return "Live verification only permits AXReadValue";
    if (binding.type === "script" || binding.type === "applescript") return "Live verification does not run custom scripts";
    if (binding.type === "pipeline") for (const step of binding.steps) {
      const target = packages.get(step.packageId ?? item.pkg.id)!;
      pending.push({ pkg: target, cap: target.capabilities.find(cap => cap.id === step.capabilityId)! });
    }
  }
}

/** Live mode is opt-in for trusted packages. The default never contacts a target. */
export async function verifyPackageContracts(value: ConnectPackage, options: PackageVerificationOptions = {}): Promise<PackageVerificationReport> {
  options.signal?.throwIfAborted();
  const pkg = validateConnectPackage(value);
  const catalog = new Map((options.packages ?? []).map(pkg => [pkg.id, pkg]));
  catalog.set(pkg.id, pkg);
  const resolvePackage = (id: string) => catalog.get(id);
  const dispatcher = new DriverDispatcher();
  const capabilities: CapabilityVerification[] = [];
  const summary = { verified: 0, skipped: 0, failed: 0 };
  const mode = options.liveReadOnly ? "live-read-only" : "dry-run";
  async function verify(cap: Capability): Promise<CapabilityVerification> {
    const entry = { capabilityId: cap.id, safetyLevel: cap.safetyLevel };
    const sample = synthesizeCapabilityInput(cap.inputSchema);
    if (!sample.ok) return { ...entry, status: "skipped", stage: "synthesis", error: sample.reason };
    const context = { cwd: options.cwd, axProbeBinaryPath: options.axProbeBinaryPath, signal: options.signal, resolvePackage };
    const preview = await dispatcher.executeCapability(pkg, cap.id, sample.input, { ...context, dryRun: true });
    options.signal?.throwIfAborted();
    const tested = { ...entry, sampleInput: sample.input, preview: preview.output };
    if (!preview.ok) return { ...tested, status: "failed", stage: "dry-run", error: preview.error };
    if (!options.liveReadOnly) return { ...tested, status: "verified", stage: "dry-run" };
    try {
      const blocked = liveBlockReason(pkg, cap, resolvePackage);
      if (blocked) return { ...tested, status: "skipped", stage: "live-read-only", error: blocked };
      const result = await dispatcher.executeCapability(pkg, cap.id, sample.input, context);
      options.signal?.throwIfAborted();
      if (!result.ok) throw new Error(result.error ?? "Capability failed");
      const output = cap.binding.type === "mcp-client" && cap.outputSchema?.type === "object"
        ? own(result.output, "structuredContent") : result.output;
      validateCapabilityOutput(cap, output);
      return { ...tested, status: "verified", stage: "live-read-only" };
    } catch (error) {
      options.signal?.throwIfAborted();
      return { ...tested, status: "failed", stage: "live-read-only", error: errorMessage(error) };
    }
  }
  try {
    for (const cap of pkg.capabilities) {
      options.signal?.throwIfAborted();
      const result = await verify(cap);
      summary[result.status]++;
      capabilities.push(result);
    }
  } finally { await dispatcher.close(); }
  return { packageId: pkg.id, verifiedAt: new Date().toISOString(), mode, summary, capabilities,
    status: summary.failed ? "failed" : summary.skipped ? "partial" : "passed" };
}
