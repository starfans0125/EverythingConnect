import { createHash } from "node:crypto";
import { z } from "zod";

export const GRAMMAR_VERSION = 2;
export const SYNTAX_LIMITS = { depth: 64, nodes: 100_000, bytes: 8_000_000 } as const;

export interface SyntaxLimits {
  readonly depth: number;
  readonly nodes: number;
  readonly bytes: number;
}

const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
const pointerPattern = /^(?:\/(?:[^~]|~[01])*)*$(?![\s\S])/;

export function isSafeKey(key: string): boolean {
  return key.length > 0 && !forbiddenKeys.has(key);
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Validate structural JSON invariants before schema compilation or template rendering.
 * Rejects cycles, getters, non-plain prototypes, symbol keys, sparse arrays, NaN/Infinity, and unsafe integers.
 */
export function validateJsonStructure(value: unknown, limits: SyntaxLimits = SYNTAX_LIMITS): void {
  checkStructure(value, limits, new Set());
}

/** Parse plain JSON and apply the same ConnectIR depth, byte, key and numeric rules. */
export function parseJsonValue(text: string, limits: SyntaxLimits = SYNTAX_LIMITS): unknown {
  const value: unknown = JSON.parse(text);
  checkStructure(value, limits);
  return value;
}

function checkStructure(value: unknown, limits: SyntaxLimits, ancestors?: Set<object>): void {
  let nodes = 0;
  let bytes = 0;
  const addBytes = (text: string) => { bytes += Buffer.byteLength(text, "utf8"); };

  function visitChild(key: string, child: unknown, isArray: boolean, depth: number) {
    if (!isArray && forbiddenKeys.has(key)) throw new Error("Unsafe JSON key: " + key);
    addBytes(key);
    visit(child, depth + 1);
  }

  function visitObject(item: object, depth: number) {
    const isArr = Array.isArray(item);
    if (isArr && item.length > limits.nodes) throw new Error("JSON array exceeds grammar node limit");
    bytes += 2;
    if (!ancestors) {
      // JSON.parse without a reviver creates only own data properties and acyclic arrays/objects.
      for (const key of Object.keys(item)) visitChild(key, (item as Record<string, unknown>)[key], isArr, depth);
      return;
    }
    if (ancestors.has(item)) throw new Error("Cyclic JSON structure is not supported");
    if (!isArr) {
      const proto = Object.getPrototypeOf(item);
      if (proto !== Object.prototype && proto !== null) throw new Error("Expected plain JSON objects, not class instances");
    }
    if (Object.getOwnPropertySymbols(item).length) throw new Error("JSON objects must not contain symbol keys");
    const descriptors = Object.getOwnPropertyDescriptors(item);
    if (isArr && Object.keys(descriptors).length !== item.length + 1) throw new Error("Sparse arrays or custom array properties are not valid JSON");
    ancestors.add(item);
    for (const [key, desc] of Object.entries(descriptors)) {
      if (isArr && key === "length") continue;
      if (!desc.enumerable || !("value" in desc) || (isArr && !/^(?:0|[1-9][0-9]*)$/.test(key))) {
        throw new Error("JSON must contain only enumerable data properties");
      }
      if (!isArr && desc.value === undefined) continue;
      visitChild(key, desc.value, isArr, depth);
    }
    ancestors.delete(item);
  }

  function visit(item: unknown, depth: number): void {
    if (++nodes > limits.nodes || depth > limits.depth) {
      throw new Error("JSON exceeds ConnectIR grammar depth or node limit");
    }
    if (item === null || typeof item === "boolean") {
      bytes += 5;
    } else if (typeof item === "string") {
      addBytes(item);
    } else if (typeof item === "number") {
      if (!Number.isFinite(item)) throw new Error("Non-finite JSON number is not supported");
      if (Number.isInteger(item) && !Number.isSafeInteger(item)) {
        throw new Error("Unsafe JSON integer; encode 64-bit identifiers and large integers as strings");
      }
      bytes += 24;
    } else if (typeof item === "object") {
      visitObject(item, depth);
    } else {
      throw new Error("Unsupported non-JSON value type: " + typeof item);
    }
    if (bytes > limits.bytes) {
      throw new Error("JSON exceeds ConnectIR grammar byte limit");
    }
  }

  visit(value, 0);
}

/** Parse and validate an RFC 6901 JSON Pointer (`""` for root, or `"/segment/..."`). */
export function pointerKeys(pointer: string): string[] {
  if (pointer.length > 4096 || !pointerPattern.test(pointer)) {
    throw new Error("Invalid RFC 6901 JSON Pointer: " + pointer);
  }
  if (pointer === "") return [];
  const segments = pointer.slice(1).split("/").map(seg => seg.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (segments.some(seg => forbiddenKeys.has(seg))) {
    throw new Error("Unsafe JSON Pointer segment in: " + pointer);
  }
  return segments;
}

export const jsonPointerSchema = z.string().max(4096).refine(value => {
  try { pointerKeys(value); return true; } catch { return false; }
}, "Expected a valid RFC 6901 JSON Pointer ('' or '/segment/...')");

/** Select a nested value using an RFC 6901 JSON Pointer without traversing prototypes. */
export function selectPointer(root: unknown, pointer: string): unknown {
  let current: unknown = root;
  for (const seg of pointerKeys(pointer)) {
    if (current === null || current === undefined || typeof current !== "object") return undefined;
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(seg)) return undefined;
      const idx = Number(seg);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    } else {
      if (!Object.hasOwn(current, seg)) return undefined;
      current = Object.getOwnPropertyDescriptor(current, seg)?.value;
    }
  }
  return current;
}

/** Recursively sort object keys for key-order-independent deterministic hashing. */
export function canonicalize<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => canonicalize(item)) as unknown as T;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, canonicalize(v)]);
    return Object.fromEntries(entries) as T;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  validateJsonStructure(value);
  return JSON.stringify(canonicalize(value));
}

export interface ParsedTemplateExpr {
  path: string;
  hasFallback: boolean;
  fallback?: unknown;
}

function parseFallbackLiteral(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "null") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && (!Number.isInteger(num) || Number.isSafeInteger(num))) return num;
  }
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    if (trimmed.startsWith("\"")) {
      try { return JSON.parse(trimmed); } catch { /* fall through */ }
    }
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseTemplateExpr(rawExpr: string): ParsedTemplateExpr {
  const idx = rawExpr.indexOf("??");
  if (idx < 0) return { path: rawExpr.trim(), hasFallback: false };
  const path = rawExpr.slice(0, idx).trim();
  const fallback = parseFallbackLiteral(rawExpr.slice(idx + 2));
  return { path, hasFallback: true, fallback };
}

/**
 * Resolve an input path supporting:
 * 1) Exact own property (e.g. `params["x-api-key"]` or `params["user.id"]`)
 * 2) Optional `input.` prefix (`input.query` -> `params.query`)
 * 3) Safe dot-path traversal (`user.profile.id` or `items.0.id`)
 */
export function resolveInputPath(params: Record<string, unknown>, rawPath: string): { found: boolean; value: unknown } {
  const trimmed = rawPath.trim();
  if (!trimmed || forbiddenKeys.has(trimmed)) throw new Error("Unsafe template parameter: " + rawPath);

  if (Object.hasOwn(params, trimmed)) {
    const direct = Object.getOwnPropertyDescriptor(params, trimmed)?.value;
    return { found: direct !== undefined, value: direct };
  }

  const normalized = trimmed.startsWith("input.") && trimmed.length > 6 ? trimmed.slice(6) : trimmed;
  if (Object.hasOwn(params, normalized)) {
    const direct = Object.getOwnPropertyDescriptor(params, normalized)?.value;
    return { found: direct !== undefined, value: direct };
  }

  const parts = normalized.split(".");
  if (parts.some(part => !part || forbiddenKeys.has(part))) {
    throw new Error("Unsafe template parameter: " + rawPath);
  }
  let current: unknown = params;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== "object") {
      return { found: false, value: undefined };
    }
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(part)) return { found: false, value: undefined };
      const index = Number(part);
      if (index < 0 || index >= current.length) return { found: false, value: undefined };
      current = current[index];
    } else {
      if (!Object.hasOwn(current, part)) return { found: false, value: undefined };
      current = Object.getOwnPropertyDescriptor(current, part)?.value;
    }
  }
  return { found: current !== undefined, value: current };
}

const templateExprToken = /\\(\{\{|\}\})|\{\{\s*([A-Za-z0-9_.-]+(?:\s*\?\?\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s{}]+))?)\s*\}\}/g;
const wholeExprToken = /^\{\{\s*([A-Za-z0-9_.-]+(?:\s*\?\?\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s{}]+))?)\s*\}\}$/;
const wholeOptionalToken = /^\{\{\?\s*([A-Za-z0-9_.-]+)\s*\}\}$/;

export function evaluateTemplateExpr(params: Record<string, unknown>, rawExpr: string): unknown {
  const parsed = parseTemplateExpr(rawExpr);
  const resolved = resolveInputPath(params, parsed.path);
  if (resolved.found) return resolved.value;
  if (parsed.hasFallback) return parsed.fallback;
  throw new Error("Missing template parameter: " + parsed.path);
}

export function interpolateTemplateString(
  template: string,
  params: Record<string, unknown>,
  encode: (value: unknown, key: string) => string,
): string {
  return renderTemplateString(template, key => resolveInputPath(params, key).value, encode);
}

/** Embed an already known literal in a ConnectIR string template. */
export function escapeTemplateLiteral(value: string): string {
  return value.replaceAll("{{", "\\{{").replaceAll("}}", "\\}}");
}

export function renderTemplateString(template: string, lookup: (key: string) => unknown,
  encode: (value: unknown, key: string) => string): string {
  return template.replace(templateExprToken, (_, literal: string | undefined, expr: string) => {
    if (literal) return literal;
    const parsed = parseTemplateExpr(expr);
    const value = lookup(parsed.path);
    if (value !== undefined) return encode(value, parsed.path);
    if (parsed.hasFallback) return encode(parsed.fallback, parsed.path);
    throw new Error("Missing template parameter: " + parsed.path);
  });
}

function isEcDirective(obj: Record<string, unknown>): obj is { $ec: string; default?: unknown } {
  const keys = Object.keys(obj);
  return typeof obj.$ec === "string" && keys.every(k => k === "$ec" || k === "default");
}

function isEcOptionalDirective(obj: Record<string, unknown>): obj is { $ecOptional: string } {
  const keys = Object.keys(obj);
  return keys.length === 1 && typeof obj.$ecOptional === "string";
}

function isEcSpreadDirective(obj: Record<string, unknown>): obj is { $ecSpread: string } {
  const keys = Object.keys(obj);
  return keys.length === 1 && typeof obj.$ecSpread === "string";
}

const omittedSymbol = Symbol("ec.omitted");

/**
 * Render a JSON template supporting:
 * - `{"$ec": "input.field", "default": ...}` typed substitution (user input is never re-parsed as template syntax)
 * - `{"$ecOptional": "input.field"}` or optional object keys `"?field": ...` (auto-omitted when input is undefined)
 * - `{"$ecSpread": "input.items"}` inline array spread
 * - `"{{field}}"` / `"{{?field}}"` / `"{{field ?? 'default'}}"` backward-compatible templates
 */
export function renderStructuredValue(
  template: unknown,
  params: Record<string, unknown>,
  scalarFormatter: (value: unknown) => string,
): unknown {
  return renderStructuredTemplate(template, key => resolveInputPath(params, key).value, scalarFormatter);
}

export function renderStructuredTemplate(template: unknown, lookup: (key: string) => unknown,
  scalarFormatter: (value: unknown) => string, isPlaceholder?: (value: unknown) => boolean): unknown {
  function visit(node: unknown, optionalContext: boolean): unknown {
    if (typeof node === "string") {
      const optMatch = wholeOptionalToken.exec(node);
      if (optMatch) {
        const value = lookup(optMatch[1]);
        return value !== undefined ? value : omittedSymbol;
      }
      const whole = wholeExprToken.exec(node);
      if (whole) {
        const parsed = parseTemplateExpr(whole[1]);
        const value = lookup(parsed.path);
        if (value !== undefined) return value;
        if (parsed.hasFallback) return parsed.fallback;
        if (optionalContext) return omittedSymbol;
        throw new Error("Missing template parameter: " + parsed.path);
      }
      return renderTemplateString(node, lookup, scalarFormatter);
    }
    if (Array.isArray(node)) {
      const out: unknown[] = [];
      for (const item of node) {
        if (item !== null && typeof item === "object" && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          if (isEcSpreadDirective(rec)) {
            const value = lookup(rec.$ecSpread);
            if (value == null) continue;
            if (Array.isArray(value)) {
              for (const element of value) out.push(element);
            } else if (isPlaceholder?.(value)) out.push(value);
            else throw new Error("$ecSpread parameter must be an array: " + rec.$ecSpread);
            continue;
          }
        }
        const rendered = visit(item, false);
        if (rendered !== omittedSymbol) out.push(rendered);
      }
      return out;
    }
    if (node !== null && typeof node === "object") {
      const rec = node as Record<string, unknown>;
      if (isEcDirective(rec)) {
        const value = lookup(rec.$ec);
        if (value !== undefined) return value;
        if (Object.hasOwn(rec, "default")) return rec.default;
        if (optionalContext) return omittedSymbol;
        throw new Error("Missing template parameter: " + rec.$ec);
      }
      if (isEcOptionalDirective(rec)) {
        const value = lookup(rec.$ecOptional);
        return value !== undefined ? value : omittedSymbol;
      }
      const out: Record<string, unknown> = {};
      for (const [rawKey, rawVal] of Object.entries(rec)) {
        if (forbiddenKeys.has(rawKey)) throw new Error("Unsafe template key: " + rawKey);
        const isOptKey = rawKey.startsWith("?") && rawKey.length > 1;
        const cleanKey = isOptKey ? rawKey.slice(1) : rawKey;
        if (forbiddenKeys.has(cleanKey)) throw new Error("Unsafe template key: " + cleanKey);
        const rendered = visit(rawVal, isOptKey);
        if (rendered === omittedSymbol) continue;
        out[cleanKey] = rendered;
      }
      return out;
    }
    return node;
  }

  const top = visit(template, false);
  return top === omittedSymbol ? undefined : top;
}
