import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { assertSafeJsonKeys, capabilityId, emptyInput, inputValue, isSafePathKey,
  type Binding, type Capability, type Inputs } from "@everything-connect/ir";
import { deadline, type DriverExecutionContext, type DriverOutcome } from "./core.js";

const MAX_BYTES = 4 * 1024 * 1024;
const pendingFiles = new Map<string, Promise<void>>();

async function withPlistFile<T>(path: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  const run = (pendingFiles.get(path) ?? Promise.resolve()).then(() => {
    signal.throwIfAborted();
    return work();
  });
  const tail = run.then(() => undefined, () => undefined);
  pendingFiles.set(path, tail);
  void tail.then(() => { if (pendingFiles.get(path) === tail) pendingFiles.delete(path); });
  return run;
}
type PlistType = "string" | "integer" | "number" | "boolean" | "array" | "object" | "null";
type PlistFormat = "binary" | "xml" | "json" | "unknown";
export interface PlistSchemaReport {
  plistPath: string;
  format: PlistFormat;
  rootType: PlistType;
  entryCount: number;
  truncated: boolean;
  entries: { keyPath: string; valueType: PlistType; containerSize?: number }[];
}

function formatOf(bytes: Buffer): PlistFormat {
  if (bytes.subarray(0, 8).toString("ascii") === "bplist00") return "binary";
  const start = bytes.subarray(0, 64).toString("utf8").trimStart();
  if (/^(?:<\?xml|<!DOCTYPE|<plist\b)/.test(start)) return "xml";
  return start.startsWith("{") || start.startsWith("[") ? "json" : "unknown";
}

function plutil(args: string[], bytes: Buffer, signal: AbortSignal): Promise<Buffer> {
  if (process.platform !== "darwin") throw new Error("Plist conversion requires macOS plutil");
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // plutil reads a bounded snapshot, never an unchecked user-supplied path.
    const proc = execFile("/usr/bin/plutil", [...args, "-o", "-", "--", "-"], {
      encoding: "buffer", maxBuffer: 8 * 1024 * 1024, signal, killSignal: "SIGKILL",
    }, (error, stdout) => {
      if (signal.aborted) reject(signal.reason);
      else if (error) reject(new Error("plutil could not " + (args[0] === "-convert" ? "parse the plist as JSON" : "update the plist")));
      else resolve(stdout);
    });
    proc.stdin?.on("error", () => { /* The subprocess result reports conversion failures. */ });
    proc.stdin?.end(bytes);
  });
}

function resolvedPath(path: string, ctx: DriverExecutionContext): string {
  if (!path || path.includes("\0")) throw new Error("Invalid plist path");
  return resolve(ctx.cwd ?? process.cwd(), path);
}

async function checkedFile(path: string, write: boolean) {
  if (await realpath(path) !== path) throw new Error("Symbolic plist paths are not allowed");
  const before = await lstat(path);
  if (!before.isFile() || (write && before.nlink !== 1)) throw new Error("Expected a regular, non-linked plist file");
  const file = await open(path, (write ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || await realpath(path) !== path) {
      throw new Error("Plist file changed while being opened");
    }
    if (stat.size > MAX_BYTES) throw new Error("Plist exceeds the 4 MiB size limit");
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error("Plist changed while being read");
    return { file, stat, bytes: bytes.subarray(0, offset) };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function parsePlist(bytes: Buffer, signal: AbortSignal): Promise<unknown> {
  const stdout = await plutil(["-convert", "json"], bytes, signal);
  try { return JSON.parse(stdout.toString("utf8")); }
  catch { throw new Error("Plist conversion did not produce valid JSON"); }
}

function pathParts(path: string): string[] {
  const parts = path.split(".").map(part => part.replaceAll("\\/", "/"));
  if (path.length > 1024 || path.includes("\0") || parts.some(part => !isSafePathKey(part))) throw new Error("Unsafe plist key path");
  return parts;
}

function lookup(root: unknown, parts: readonly string[], writing = false): unknown {
  return parts.reduce<unknown>((value, key) => {
    if (value === null || typeof value !== "object") return undefined;
    if (Array.isArray(value) && (!/^(?:0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length)) {
      if (writing) throw new Error("Invalid plist array index");
      return undefined;
    }
    return Object.getOwnPropertyDescriptor(value, key)?.value;
  }, root);
}

function serialize(value: unknown, type?: Binding<"plist">["valueType"]): [string, string] {
  switch (type ?? (Number.isInteger(value) ? "integer" : typeof value)) {
    case "string": if (typeof value === "string" && !value.includes("\0")) return ["-string", value]; break;
    case "integer": if (typeof value === "number" && Number.isSafeInteger(value)) return ["-integer", String(value)]; break;
    case "number": if (typeof value === "number" && Number.isFinite(value)) return ["-float", String(value)]; break;
    case "boolean": if (typeof value === "boolean") return ["-bool", String(value)]; break;
    case "json":
    case "object": {
      assertSafeJsonKeys(value);
      const json = JSON.stringify(value);
      if (json !== undefined && Buffer.byteLength(json) <= MAX_BYTES) return ["-json", json];
      break;
    }
  }
  throw new Error("Invalid plist value for the requested type");
}

export class PlistDriver {
  async execute(binding: Binding<"plist">, input: Inputs, ctx: DriverExecutionContext = {}): Promise<DriverOutcome> {
    const plistPath = resolvedPath(binding.plistPath, ctx);
    const { keyPath, mode = "read-only" } = binding;
    const operation = binding.operation ?? (keyPath !== undefined ? "get" : "read");
    const writes = operation === "set" || operation === "delete";
    if ((writes || operation === "get") && keyPath === undefined) throw new Error("A plist key path is required");
    const parts = keyPath === undefined ? undefined : pathParts(keyPath);
    if (writes && (mode !== "read-write" || /[/\\]/.test(keyPath!.replaceAll("\\/", "")))) {
      throw new Error("Writing requires read-write mode and a safe plist key path");
    }
    if (operation === "set" && !binding.valueParam) throw new Error("Setting a plist value requires valueParam");
    const args = operation === "set" ? serialize(inputValue(input, binding.valueParam!), binding.valueType) : [];
    if (ctx.dryRun) return { ok: true, output: { driver: "plist", plistPath, operation, keyPath, mode } };

    const signal = deadline(ctx);
    signal.throwIfAborted();
    return withPlistFile(plistPath, signal, () => this.access(plistPath, operation, keyPath, parts, writes, args, signal));
  }

  private async access(plistPath: string, operation: NonNullable<Binding<"plist">["operation"]>, keyPath: string | undefined,
    parts: string[] | undefined, writes: boolean, args: string[], signal: AbortSignal): Promise<DriverOutcome> {
    const { file, stat, bytes } = await checkedFile(plistPath, writes);
    try {
      const root = await parsePlist(bytes, signal);
      const value = parts === undefined ? root : lookup(root, parts, writes);
      if (!writes) assertSafeJsonKeys(value);
      if (operation === "read") return { ok: true, output: value };
      if (operation === "get") return { ok: true, output: { keyPath, exists: value !== undefined, value: value ?? null } };
      const updated = await plutil([operation === "set" ? "-replace" : "-remove", parts!.join("."), ...args], bytes, signal);
      if (updated.length > MAX_BYTES) throw new Error("Updated plist exceeds the 4 MiB size limit");
      signal.throwIfAborted();
      const current = await lstat(plistPath);
      if (await realpath(plistPath) !== plistPath || !current.isFile() || current.nlink !== 1 || current.dev !== stat.dev ||
          current.ino !== stat.ino || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs || current.size !== stat.size) {
        throw new Error("Plist changed before the update");
      }
      signal.throwIfAborted();
      // Commit through the already-checked descriptor; a path swap cannot redirect the write.
      for (let offset = 0; offset < updated.length;) {
        const { bytesWritten } = await file.write(updated, offset, updated.length - offset, offset);
        if (!bytesWritten) throw new Error("Could not write the updated plist");
        offset += bytesWritten;
      }
      await file.truncate(updated.length);
      await file.sync();
      return { ok: true, output: { updated: true, operation, keyPath } };
    } finally { await file.close(); }
  }
}

async function inspectedPlist(path: string, ctx: DriverExecutionContext) {
  const signal = deadline(ctx);
  signal.throwIfAborted();
  if (extname(path).toLowerCase() !== ".plist") throw new Error("Expected a .plist file");
  return withPlistFile(path, signal, async () => {
    const { file, bytes } = await checkedFile(path, false);
    await file.close();
    return { format: formatOf(bytes), root: await parsePlist(bytes, signal) };
  });
}

export async function inspectPlistKeys(plistPath: string, ctx: DriverExecutionContext = {}): Promise<(keyPath: string) => boolean> {
  const { root } = await inspectedPlist(resolvedPath(plistPath, ctx), ctx);
  return keyPath => lookup(root, pathParts(keyPath)) !== undefined;
}

function valueType(value: unknown): PlistType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value as PlistType;
}

const keysOf = (value: unknown): string[] => value && typeof value === "object" ? Object.keys(value) : [];
export async function inspectPlistFile(plistPath: string, ctx: DriverExecutionContext = {}): Promise<PlistSchemaReport> {
  const path = resolvedPath(plistPath, ctx);
  const { format, root } = await inspectedPlist(path, ctx);
  const report: PlistSchemaReport = {
    plistPath: path, format, rootType: valueType(root), entryCount: keysOf(root).length, truncated: false, entries: [],
  };
  const visit = (value: unknown, prefix: string, depth: number) => {
    const keys = keysOf(value).sort();
    if (keys.length && depth > 4) { report.truncated = true; return; }
    for (const key of keys) {
      if (report.entries.length >= 200) { report.truncated = true; return; }
      const keyPath = prefix ? prefix + "." + key : key;
      if (!isSafePathKey(key) || /[.\\\0]/.test(key) || keyPath.length > 1024) { report.truncated = true; continue; }
      const child = Object.getOwnPropertyDescriptor(value, key)?.value;
      const type = valueType(child);
      const container = type === "array" || type === "object";
      report.entries.push({ keyPath, valueType: type, ...(container ? { containerSize: keysOf(child).length } : {}) });
      if (container) visit(child, keyPath, depth + 1);
    }
  };
  visit(root, "", 1);
  return report;
}

export function plistCapabilities(report: PlistSchemaReport): Capability[] {
  const caps: Capability[] = [], ids = new Set<string>();
  const add = (base: string, name: string, keyPath?: string) => {
    let id = base;
    for (let n = 2; ids.has(id); n++) id = base + "-" + n;
    ids.add(id);
    caps.push({ id, name, description: "Read an observed plist " + (keyPath === undefined ? "document." : "key."),
      inputSchema: emptyInput, safetyLevel: "read-only",
      binding: { type: "plist", plistPath: report.plistPath, operation: keyPath === undefined ? "read" : "get", keyPath, mode: "read-only" },
      evidence: [{ layer: "L1-SYSTEM", source: report.plistPath, locator: "plist:" + (keyPath ?? ""), confidence: 1 }],
    });
  };
  if (["object", "array"].includes(report.rootType) && !report.truncated && report.entryCount <= 40) add("plist-read-all", "Read plist");
  for (const { keyPath } of report.entries.filter(entry => !entry.keyPath.includes(".")).slice(0, 40)) {
    add("plist-get-" + capabilityId(keyPath.toLowerCase()), "Read " + keyPath, keyPath);
  }
  return caps;
}
