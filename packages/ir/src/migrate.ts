import { parseStructuredDocument } from "./document.js";
import { validateConnectPackage, type Capability, type ConnectPackage } from "./index.js";
import { canonicalJson, GRAMMAR_VERSION, sha256Hex, validateJsonStructure } from "./syntax.js";

export interface CompiledConnectPackage {
  readonly irVersion: "2.0";
  readonly grammarVersion: typeof GRAMMAR_VERSION;
  readonly migratedFrom: "1.0" | "2.0";
  readonly configFingerprint: string;
  readonly capabilityFingerprints: Record<string, string>;
  readonly package: ConnectPackage;
}

/**
 * Losslessly upgrade a ConnectIR v1.0 or v2.0 package into canonical ConnectIR v2.0 form.
 * Preserves all existing capability bindings, schemas, safety levels, and protocol exposures.
 */
export function migrateConnectPackage(raw: unknown): { migratedFrom: "1.0" | "2.0"; package: ConnectPackage } {
  const parsed = typeof raw === "string" ? parseStructuredDocument(raw) : raw;
  validateJsonStructure(parsed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("ConnectIR package must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  const migratedFrom: "1.0" | "2.0" = obj.irVersion === "2.0" ? "2.0" : "1.0";
  const exposed = obj.exposedProtocols && typeof obj.exposedProtocols === "object" && !Array.isArray(obj.exposedProtocols)
    ? obj.exposedProtocols as Record<string, unknown>
    : {};
  const lifted = {
    ...obj,
    irVersion: "2.0" as const,
    exposedProtocols: {
      cli: Boolean(exposed.cli),
      mcp: Boolean(exposed.mcp),
      acp: Boolean(exposed.acp),
      openapi: exposed.openapi === undefined ? false : Boolean(exposed.openapi),
    },
  };
  const validated = validateConnectPackage(lifted);
  return { migratedFrom, package: validated };
}

function collectReferencedInputKeys(cap: Capability): string[] {
  const b = cap.binding;
  const refs = new Set<string>();
  const scanString = (str: string) => {
    const unescaped = str.replaceAll("\\{{", "").replaceAll("\\}}", "");
    for (const m of unescaped.matchAll(/\{\{\?\s*([A-Za-z0-9_.-]+)(?::[^{}]*)?\}\}/g)) refs.add(m[1]);
    for (const m of unescaped.matchAll(/\{\{\.\.\.([A-Za-z0-9_.-]+)\}\}/g)) {
      if (m[1] !== "flags" && m[1] !== "operands" && m[1] !== "sdef") refs.add(m[1]);
    }
    for (const m of unescaped.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)) {
      refs.add(m[1]);
    }
  };
  const scanValue = (val: unknown): void => {
    if (typeof val === "string") { scanString(val); return; }
    if (Array.isArray(val)) { val.forEach(scanValue); return; }
    if (val && typeof val === "object") {
      const rec = val as Record<string, unknown>;
      if (typeof rec.$ec === "string" && !Object.hasOwn(rec, "default")) refs.add(rec.$ec);
      if (typeof rec.$ecOptional === "string") refs.add(rec.$ecOptional);
      if (typeof rec.$ecSpread === "string") refs.add(rec.$ecSpread);
      for (const child of Object.values(rec)) scanValue(child);
    }
  };

  switch (b.type) {
    case "exec":
      b.argsTemplate.forEach(scanString);
      if (b.stdinParam) refs.add(b.stdinParam);
      break;
    case "http":
      scanString(b.urlTemplate);
      if (b.headers) Object.values(b.headers).forEach(scanString);
      if (b.bodyTemplate !== undefined) scanValue(b.bodyTemplate);
      break;
    case "ws":
      scanString(b.url);
      scanValue(b.messageTemplate);
      break;
    case "cdp":
      scanString(b.expressionTemplate);
      break;
    case "os-ax":
      scanString(b.selectorPath);
      if (b.valueParam) refs.add(b.valueParam);
      if (b.queryParam) refs.add(b.queryParam);
      if (b.timeoutParam) refs.add(b.timeoutParam);
      break;
    case "sqlite":
      for (const p of b.params ?? []) refs.add(p);
      break;
    case "plist":
      if (b.valueParam) refs.add(b.valueParam);
      break;
  }
  return [...refs].map(r => r.startsWith("input.") ? r.slice(6) : r);
}

/**
 * Offline ConnectIR compiler:
 * Validates grammar limits, upgrades v1.0 -> v2.0, checks parameter binding consistency,
 * and produces a deterministic SHA-256 configuration fingerprint without starting any target process.
 */
export function compileConnectPackage(raw: unknown): CompiledConnectPackage {
  const { migratedFrom, package: pkg } = migrateConnectPackage(raw);
  const capabilityFingerprints: Record<string, string> = {};

  for (const cap of pkg.capabilities) {
    // Check that explicit reserved tempDirUrlParam does not collide with declared input properties
    if (cap.binding.type === "exec" && cap.binding.tempDirUrlParam) {
      const props = cap.inputSchema.properties;
      if (props && typeof props === "object" && Object.hasOwn(props, cap.binding.tempDirUrlParam)) {
        throw new Error(`Capability '${cap.id}' declares reserved tempDirUrlParam '${cap.binding.tempDirUrlParam}' in inputSchema`);
      }
    }
    // Validate referenced top-level parameters when inputSchema strictly forbids additionalProperties
    if (cap.inputSchema.additionalProperties === false && cap.inputSchema.properties &&
        typeof cap.inputSchema.properties === "object" && !Array.isArray(cap.inputSchema.properties)) {
      const declared = new Set(Object.keys(cap.inputSchema.properties));
      if (cap.binding.type === "exec" && cap.binding.tempDirUrlParam) declared.add(cap.binding.tempDirUrlParam);
      for (const ref of collectReferencedInputKeys(cap)) {
        const rootKey = ref.split(".")[0];
        if (rootKey && !declared.has(ref) && !declared.has(rootKey)) {
          throw new Error(`Capability '${cap.id}' binding references undeclared parameter '${ref}'`);
        }
      }
    }
    capabilityFingerprints[cap.id] = sha256Hex(canonicalJson(cap));
  }

  const configFingerprint = sha256Hex(canonicalJson(pkg));
  return {
    irVersion: "2.0",
    grammarVersion: GRAMMAR_VERSION,
    migratedFrom,
    configFingerprint,
    capabilityFingerprints,
    package: pkg,
  };
}
