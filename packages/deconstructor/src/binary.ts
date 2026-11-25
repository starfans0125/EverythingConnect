import { access, open, readdir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { inspectPeBinary, isMachOFile, isPeFile, runFile, type DriverExecutionContext, type PeBinaryInfo } from "@everything-connect/drivers";
import type { Evidence } from "@everything-connect/ir";
import { evidence } from "./model.js";

export { disassembleMachOSymbol, inspectPeBinary, isPeFile, type MachOSymbolDisassembly, type PeBinaryInfo } from "@everything-connect/drivers";

export interface ObjCMetadata { classes: string[]; selectors: string[]; evidence: Evidence[] }
export interface BinaryFormatInfo {
  tool: "rz-bin" | "rabin2";
  info: Record<string, string | number | boolean>;
  evidence: Evidence;
}

const automationFlags = ["--headless", "--background", "--version", "--help", "--remote-debugging-port", "--batch", "--convert-to"];
const flagPattern = new RegExp("(?:^|[^A-Za-z0-9_-])(" + automationFlags.join("|") + ")(?![A-Za-z0-9_-])", "g");
const binaryScanLimit = 32 * 1024 * 1024;

export async function inspectAutomationHints(executable: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  const [machO, pe] = await Promise.all([isMachOFile(executable), isPeFile(executable)]);
  if (!machO && !pe) return [];
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(executable, openFlags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Expected a regular binary file");
    const buffer = Buffer.alloc(Math.min(stat.size, binaryScanLimit));
    let length = 0;
    while (length < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, length, Math.min(buffer.length - length, 1024 * 1024), length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    // Require a delimiter after the flag, not an artificial end at the scan limit.
    const ascii = buffer.toString("latin1", 0, length) + (length === stat.size ? "" : "_");
    const found = new Set(Array.from(ascii.matchAll(flagPattern), match => match[1]));
    return automationFlags.filter(flag => found.has(flag));
  } finally { await handle.close(); }
}

export async function listEmbeddedHelperBinaries(appPath: string, executablePath?: string, signal?: AbortSignal): Promise<string[]> {
  if (!/\.app$/i.test(appPath)) return [];
  const root = await realpath(appPath);
  const main = executablePath && await realpath(executablePath).catch(() => undefined);
  const helpers: string[] = [];
  for (const name of ["MacOS", "Helpers"]) {
    const dir = join(root, "Contents", name);
    if (await realpath(dir).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    }) !== dir) continue;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      const path = join(dir, entry.name);
      if (entry.isFile() && path !== main && await realpath(path) === path && await isMachOFile(path)) helpers.push(path);
    }
  }
  return helpers.sort();
}

export function parseObjCMetadata(output: string, exportedSymbols: readonly string[]): Pick<ObjCMetadata, "classes" | "selectors"> {
  const exported = new Set(exportedSymbols.flatMap(name => {
    const cls = /^_OBJC_CLASS_\$_([A-Za-z_$][\w$]*)$/.exec(name)?.[1];
    return cls ? [cls] : [];
  }));
  const selectors = new Set<string>();
  let inClass = false, inMethods = false, inSelectorRefs = false;
  for (const line of output.split(/\r?\n/)) {
    if (/^Contents of /.test(line)) inSelectorRefs = /,__objc_selrefs\) section\b/.test(line);
    if (inSelectorRefs && exported.size && selectors.size < 500) {
      const ref = /^\s*(?:0x)?[\da-f]+\s+([A-Za-z_$][\w$:]{0,255})\s*$/i.exec(line)?.[1];
      if (ref) selectors.add(ref);
    }
    if (!/^\s/.test(line)) { inClass = false; inMethods = false; }
    const cls = /^ {8}name\s+0x[\da-f]+\s+([A-Za-z_$][\w$]*)\s*$/i.exec(line)?.[1];
    if (cls) inClass = exported.has(cls);
    if (/^ {8}\S/.test(line)) inMethods = inClass && /^ {8}baseMethods\s/.test(line);
    if (inMethods && selectors.size < 500) {
      const selector = /^ {12}name\s+0x[\da-f]+\s+([A-Za-z_$][\w$:]{0,255})\s*$/i.exec(line)?.[1];
      if (selector) selectors.add(selector);
    }
  }
  return { classes: [...exported].sort().slice(0, 500), selectors: [...selectors].sort() };
}

export async function inspectObjCMetadata(executable: string, exportedSymbols: readonly string[],
  ctx: DriverExecutionContext): Promise<ObjCMetadata> {
  if (!exportedSymbols.some(symbol => symbol.startsWith("_OBJC_CLASS_$_"))) {
    return { classes: [], selectors: [], evidence: [] };
  }
  const result = await runFile("/usr/bin/objdump", ["--macho", "--objc-meta-data", executable],
    { ...ctx, maxBuffer: 4 * 1024 * 1024 });
  if (!result.ok) throw new Error(result.error ?? "Could not read Objective-C metadata");
  const parsed = parseObjCMetadata(result.rawText ?? "", exportedSymbols);
  return { ...parsed, evidence: [evidence("L4-BINARY", executable, "nm:exports + objdump:objc-meta-data", 1,
    "Classes are exports. Selectors come from readable method metadata and binary-wide selector references; a reference does not establish class ownership.")] };
}

export async function inspectOptionalBinaryFormat(executable: string, ctx: DriverExecutionContext): Promise<BinaryFormatInfo | undefined> {
  const fields = ["arch", "bits", "bintype", "class", "endian", "lang", "machine", "os", "pic", "stripped", "type"];
  for (const tool of ["rz-bin", "rabin2"] as const) for (const entry of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const path = resolve(entry, tool);
    try { await access(path, constants.X_OK); } catch { continue; }
    const result = await runFile(path, ["-Ij", executable], { ...ctx, maxBuffer: 1024 * 1024 });
    const bin = (result.output as { bin?: Record<string, unknown> } | null)?.bin;
    if (!result.ok || !bin || typeof bin !== "object") throw new Error(tool + ": " + (result.error ?? "invalid binary info JSON"));
    const info: BinaryFormatInfo["info"] = {};
    for (const field of fields) {
      const value = bin[field];
      if (typeof value === "string") info[field] = value.slice(0, 160);
      else if (typeof value === "number" || typeof value === "boolean") info[field] = value;
    }
    return { tool, info, evidence: evidence("L4-BINARY", executable, tool + ":-Ij", 0.95) };
  }
}
