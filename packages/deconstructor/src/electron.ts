import { extractFile, getRawHeader, listPackage, statFile, uncache } from "@electron/asar";
import { parse, type Node } from "acorn";
import { simple } from "acorn-walk";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CdpDriver, discoverCdpTargets, deadline, type CdpTarget } from "@everything-connect/drivers";
import { capabilityId, emptyInput, errorMessage, isSafePathKey, type Capability } from "@everything-connect/ir";
import { evidence, type AppTarget, type DeconstructOptions, type ProbeReport } from "./model.js";

const JS_EXTENSION = /\.(?:[cm]?js|jsx)$/i;
const L2 = "L2-ELECTRON";
const MAX_ASAR_HEADER = 32 * 1024 * 1024;
const DEFAULT_FILE_BYTES = 2 * 1024 * 1024;

function memberPath(path: string): string {
  if (isAbsolute(path) || path.includes("\\") || path.includes("\0") || path.includes(":") ||
    path.split("/").some(part => !isSafePathKey(part) || part === "." || part === "..")) throw new Error("Invalid archive member path");
  return path;
}
function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
async function readLocal(root: string, path: string, limit: number): Promise<Buffer> {
  const actual = await realpath(path);
  if (!contained(root, actual) || actual !== path) throw new Error("Symbolic links are not followed when reading Electron sources");
  const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error("File is not regular or exceeds the read limit");
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw new Error("File changed while being read");
      offset += bytesRead;
    }
    return buffer;
  } finally { await handle.close(); }
}

async function checkedArchive(path: string): Promise<string> {
  const actual = await realpath(path);
  if (actual !== resolve(path)) throw new Error("Symbolic ASAR paths are not allowed");
  if (extname(actual).toLowerCase() !== ".asar") throw new Error("Expected an .asar archive");
  const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const metadata = await handle.stat();
    const prefix = Buffer.alloc(8);
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
    const headerBytes = prefix.readUInt32LE(4);
    if (!metadata.isFile() || bytesRead !== 8 || prefix.readUInt32LE(0) !== 4 ||
      headerBytes < 8 || headerBytes > MAX_ASAR_HEADER || headerBytes + 8 > metadata.size) throw new Error("Invalid or oversized ASAR header");
  } finally { await handle.close(); }
  return actual;
}

export async function listAsarFiles(path: string): Promise<string[]> {
  const archive = await checkedArchive(path);
  uncache(archive);
  return listPackage(archive, { isPack: false }).flatMap(member => {
    const name = member.replace(/^[/\\]+/, "");
    try {
      memberPath(name);
      return "size" in statFile(archive, name, false) ? [name] : [];
    } catch { return []; }
  }).sort();
}

// Take a fresh header snapshot; the ASAR library caches statFile entries by path.
export async function inspectAsarMembers(path: string): Promise<(file: string) => Promise<boolean>> {
  const archive = await checkedArchive(path);
  const { header, headerSize } = getRawHeader(archive);
  const size = (await stat(archive)).size;
  return async file => {
    const member = memberPath(file);
    let entry: unknown = header;
    for (const part of member.split("/")) {
      if (!entry || typeof entry !== "object" || !("files" in entry) || !entry.files ||
          typeof entry.files !== "object" || !Object.hasOwn(entry.files, part)) return false;
      entry = (entry.files as Record<string, unknown>)[part];
    }
    if (!entry || typeof entry !== "object" || !("size" in entry) || typeof entry.size !== "number" ||
        !Number.isSafeInteger(entry.size) || entry.size < 0) return false;
    if ("unpacked" in entry && entry.unpacked === true) {
      const unpacked = join(archive + ".unpacked", member);
      const info = await lstat(unpacked).catch(() => undefined);
      return !!info?.isFile() && await realpath(unpacked) === unpacked;
    }
    return "offset" in entry && typeof entry.offset === "string" &&
      BigInt(entry.offset) + BigInt(entry.size) <= BigInt(size - headerSize - 8);
  };
}

export async function readAsarFile(path: string, file: string, maxBytes = DEFAULT_FILE_BYTES): Promise<Buffer> {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 8 * 1024 * 1024) throw new Error("Invalid maximum read size");
  const member = memberPath(file);
  const archive = await checkedArchive(path);
  const info = statFile(archive, member, false);
  if (!("size" in info) || !Number.isSafeInteger(info.size) || info.size < 0 || info.size > maxBytes) {
    throw new Error("ASAR entry is not a regular file or exceeds the read limit");
  }
  if (info.unpacked) {
    const root = archive + ".unpacked";
    return readLocal(root, join(root, member), maxBytes);
  }
  const content = extractFile(archive, member, false);
  if (content.byteLength !== info.size) throw new Error("Invalid ASAR member size");
  return content;
}

type Ast = Node & { name?: string; value?: unknown; computed?: boolean; callee?: Ast;
  object?: Ast; property?: Ast; arguments?: Ast[]; properties?: Ast[]; key?: Ast;
  params?: Ast[]; body?: Ast; left?: Ast; right?: Ast; argument?: Ast; operator?: string; kind?: string };
interface BridgeMethod {
  name: string; line: number; params?: string[]; restParam?: string; ipcChannel?: string; ipcMode?: "invoke" | "send";
}
export interface ElectronFinding {
  kind: "ipc-handle" | "ipc-on" | "bridge" | "endpoint";
  name: string;
  file: string;
  line: number;
  confidence: number;
  params?: string[];
  methods?: BridgeMethod[];
}
function astName(node?: Ast): string | undefined {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}
function owner(node?: Ast): string | undefined {
  return node?.type === "MemberExpression" ? astName(node.property) : astName(node);
}
function functionSignature(node?: Ast, skip = 0): Pick<BridgeMethod, "params" | "restParam"> | undefined {
  if (!node || !["FunctionExpression", "ArrowFunctionExpression"].includes(node.type)) return;
  const params: string[] = [];
  let restParam: string | undefined;
  for (const param of (node.params ?? []).slice(skip)) {
    const arg = param.type === "AssignmentPattern" ? param.left : param.type === "RestElement" ? param.argument : param;
    if (arg?.type !== "Identifier" || !arg.name || !isSafePathKey(arg.name)) return;
    if (param.type === "RestElement") restParam = arg.name;
    else params.push(arg.name);
  }
  if (new Set(params).size === params.length) return { params, restParam };
}

function bridgeMethods(node?: Ast): BridgeMethod[] {
  if (node?.type !== "ObjectExpression") return [];
  return (node.properties ?? []).slice(0, 100).flatMap(property => {
    const name = property.computed && property.key?.type !== "Literal" ? undefined : astName(property.key);
    if (!name) return [];
    const result: BridgeMethod = { name, line: property.loc!.start.line };
    const fn = property.value as Ast | undefined;
    const signature = property.kind === "init" && functionSignature(fn);
    if (!signature) return [result];
    Object.assign(result, signature);
    const channels = new Map<string, "invoke" | "send">();
    if (fn?.body) simple(fn.body, { CallExpression(node) {
      const { callee, arguments: args } = node as Ast;
      const mode = astName(callee?.property), channel = args?.[0]?.type === "Literal" && astName(args[0]);
      if (callee?.type === "MemberExpression" && owner(callee.object) === "ipcRenderer" &&
          (mode === "invoke" || mode === "send") && channel) channels.set(mode + "\0" + channel, mode);
    } });
    if (channels.size === 1) {
      const [key, mode] = [...channels][0];
      result.ipcMode = mode; result.ipcChannel = key.slice(mode.length + 1);
    }
    return [result];
  });
}
function endpoint(value: string): string | undefined {
  if (!/^(?:https?|wss?):\/\//i.test(value)) return;
  try {
    const url = new URL(value);
    if (url.username || url.password) return;
    return url.origin + url.pathname;
  } catch { return undefined; }
}
export function scanElectronJavaScript(source: string, file: string): ElectronFinding[] {
  const findings: ElectronFinding[] = [];
  const add = (kind: ElectronFinding["kind"], name: string, line: number, confidence: number,
    extra?: Pick<ElectronFinding, "methods" | "params">) => {
    if (findings.length < 1000 && name.length <= 2048) findings.push({ kind, name, file, line, confidence, ...extra });
  };
  try {
    let tree;
    try { tree = parse(source, { ecmaVersion: "latest", sourceType: "module", locations: true, allowHashBang: true }); }
    catch { tree = parse(source, { ecmaVersion: "latest", sourceType: "script", locations: true, allowHashBang: true }); }
    simple(tree, {
      CallExpression(node) {
        const { callee, arguments: args } = node as Ast;
        if (callee?.type !== "MemberExpression" || !args?.length || args[0].type !== "Literal") return;
        const name = astName(args[0]), method = astName(callee.property), receiver = owner(callee.object);
        if (!name) return;
        if (receiver === "ipcMain" && (method === "handle" || method === "on")) {
          const signature = functionSignature(args[1], 1);
          add(method === "handle" ? "ipc-handle" : "ipc-on", name, node.loc!.start.line, 0.95,
            signature && !signature.restParam ? { params: signature.params } : undefined);
        } else if (receiver === "contextBridge" && method === "exposeInMainWorld") {
          add("bridge", name, node.loc!.start.line, 0.95, { methods: bridgeMethods(args[1]) });
        }
      },
      AssignmentExpression(node) {
        const { left, right, operator } = node as Ast;
        if (operator !== "=" || left?.type !== "MemberExpression" || right?.type !== "ObjectExpression" ||
            !["window", "globalThis"].includes(astName(left.object) ?? "") ||
            (left.computed && left.property?.type !== "Literal")) return;
        const methods = bridgeMethods(right), name = astName(left.property);
        if (name && methods.some(method => method.ipcChannel)) {
          add("bridge", name, node.loc!.start.line, 0.9, { methods });
        }
      },
      Literal(node) {
        if (typeof node.value !== "string") return;
        const url = endpoint(node.value);
        if (url) add("endpoint", url, node.loc!.start.line, 0.85);
      },
      TemplateElement(node) {
        if (!node.tail) return;
        const url = endpoint(node.value.cooked ?? "");
        if (url) add("endpoint", url, node.loc!.start.line, 0.65);
      },
    });
  } catch {
    findings.length = 0;
    let line = 1, offset = 0;
    const patterns = /\b(?:ipcMain\s*\.\s*(handle|on)|contextBridge\s*\.\s*(exposeInMainWorld))\s*\(\s*(['"])([^'"\r\n]+)\3|(?:https?|wss?):\/\/[^\s"'<>\\]+/g;
    for (const match of source.matchAll(patterns)) {
      while (offset < match.index) if (source.charCodeAt(offset++) === 10) line++;
      if (match[1] || match[2]) add(match[2] ? "bridge" : match[1] === "handle" ? "ipc-handle" : "ipc-on", match[4], line, 0.45);
      else {
        const url = endpoint(match[0]);
        if (url) add("endpoint", url, line, 0.45);
      }
      if (findings.length >= 1000) break;
    }
  }
  return findings;
}

type ElectronSource = { path: string; kind: "asar" | "directory" };
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
async function electronSources(path: string): Promise<ElectronSource[]> {
  if (path.toLowerCase().endsWith(".asar")) return [{ path, kind: "asar" }];
  if (path.toLowerCase().endsWith(".app")) {
    const dir = join(path, "Contents", "Resources");
    const canonical = await realpath(path);
    if (await realpath(dir).catch(() => undefined) !== join(canonical, "Contents", "Resources")) return [];
    const entries = await readdir(dir, { withFileTypes: true });
    const sources: ElectronSource[] = entries.filter(entry => entry.isFile() && /\.asar$/i.test(entry.name))
      .sort((a, b) => Number(b.name === "app.asar") - Number(a.name === "app.asar") || compare(a.name, b.name))
      .map(entry => ({ path: join(dir, entry.name), kind: "asar" }));
    if (entries.some(entry => entry.name === "app" && entry.isDirectory())) sources.push({ path: join(dir, "app"), kind: "directory" });
    return sources;
  }
  return (await stat(path)).isDirectory() ? [{ path, kind: "directory" }] : [];
}
async function dirFiles(root: string, limit: number, signal: AbortSignal): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [], pending = [""];
  let inspected = 0;
  while (pending.length) {
    signal.throwIfAborted();
    const dir = pending.shift()!;
    const children = await readdir(join(root, dir), { withFileTypes: true });
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      if (++inspected > limit) return { files, truncated: true };
      const path = dir ? dir + "/" + child.name : child.name;
      if (child.isDirectory() && child.name !== "node_modules" && !child.name.startsWith(".")) pending.push(path);
      else if (child.isFile()) files.push(path);
    }
  }
  return { files, truncated: false };
}

const cdpLiteral = (value: string | string[]) => JSON.stringify(value).replace(/[{}]/g, char =>
  char === "{" ? "\\u007b" : "\\u007d");

function bridgeCapability(finding: ElectronFinding, origin: string, port?: number): Capability {
  const name = cdpLiteral(finding.name);
  const methods = cdpLiteral((finding.methods ?? []).map(method => method.name));
  const expressionTemplate = "(() => { const d = Object.getOwnPropertyDescriptor(globalThis, " + name +
    "); const v = d && d.value; return { exposed: !!d, methods: Object.fromEntries(" + methods +
    ".map(k => [k, typeof (v && Object.getOwnPropertyDescriptor(v, k)?.value)])) }; })()";
  return {
    id: "inspect-" + capabilityId(finding.name), name: "Inspect " + finding.name,
    description: "Check the exposed Electron bridge and method types without invoking application methods.",
    safetyLevel: "read-only", inputSchema: emptyInput,
    binding: { type: "cdp", expressionTemplate, targetPort: port, awaitPromise: true },
    evidence: [evidence(L2, origin, finding.file + ":" + finding.line, finding.confidence, "Static bridge candidate"),
      ...(finding.methods ?? []).map(method => evidence(L2, origin, finding.file + ":" + method.line, finding.confidence, method.name))],
  };
}

function invokeBridge(finding: ElectronFinding, method: BridgeMethod, source: string,
  handler: { finding: ElectronFinding; source: string } | undefined, port?: number): Capability {
  const params = method.params?.length || !method.restParam ? method.params! : handler?.finding.params;
  const invocation = params ? params.map(param => /^[A-Za-z0-9_]+$/.test(param) ? "{{" + param + "}}" :
    "ecInputs[" + cdpLiteral(param) + "]").join(", ") : "...({{args}} ?? [])";
  const required = params ?? ["args"];
  const properties = params ? Object.fromEntries(params.map(param => [param, {}])) : { args: { type: "array", items: {} } };
  const bridge = cdpLiteral(finding.name), name = cdpLiteral(method.name);
  return {
    id: "bridge-" + capabilityId(finding.name.toLowerCase()) + "-" + capabilityId(method.name.toLowerCase()),
    name: finding.name + "." + method.name, description: "Invoke the observed Electron bridge method.",
    safetyLevel: "destructive",
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    binding: { type: "cdp", targetPort: port, awaitPromise: true, expressionTemplate:
      "(() => { const bridge = Object.getOwnPropertyDescriptor(globalThis, " + bridge + ")?.value;" +
      " const method = bridge && Object.getOwnPropertyDescriptor(bridge, " + name + ")?.value;" +
      " if (typeof method !== 'function') throw new Error('Electron bridge method unavailable');" +
      " return Reflect.apply(method, bridge, [" + invocation + "]); })()" },
    evidence: [evidence(L2, source, finding.file + ":" + method.line, finding.confidence, "Static preload method"),
      ...(handler ? [evidence(L2, handler.source, handler.finding.file + ":" + handler.finding.line,
        handler.finding.confidence, "Correlated IPC handler")] : [])],
  };
}

export interface ElectronData { source?: string; kind?: "asar" | "directory"; sources?: ElectronSource[]; filesScanned: number;
  findings: ElectronFinding[]; runtime?: CdpRuntimeTarget[] }
export interface CdpRuntimeTarget extends Pick<CdpTarget, "id" | "type" | "title" | "url"> { globals?: string[]; error?: string }

export async function probeCdpRuntime(port: number, opts: Pick<DeconstructOptions, "timeoutMs" | "signal"> = {}):
  Promise<CdpRuntimeTarget[]> {
  const ctx = { timeoutMs: opts.timeoutMs ?? 4000, signal: opts.signal };
  const signal = deadline(ctx), targets = await discoverCdpTargets(port, signal), cdp = new CdpDriver();
  const pages = targets.filter(t => t.type === "page" || t.type === "webview").slice(0, 20);
  return Promise.all(pages.map(async ({ webSocketDebuggerUrl, ...target }) => {
    try {
      const globals = await cdp.evaluate({ ...target, webSocketDebuggerUrl }, port,
        "Object.getOwnPropertyNames(globalThis).sort().slice(0, 1000)", ctx, signal);
      if (!Array.isArray(globals) || globals.some(value => typeof value !== "string")) throw new Error("Invalid CDP globals response");
      return { ...target, globals: globals as string[] };
    } catch (error) { return { ...target, error: errorMessage(error) }; }
  }));
}

export class L2ElectronProbe {
  async run(target: AppTarget, options: DeconstructOptions): Promise<ProbeReport<ElectronData>> {
    const data: ElectronData = { filesScanned: 0, findings: [] };
    const report: ProbeReport<ElectronData> = { layer: L2, status: "skipped", diagnostics: [], data, capabilities: [] };
    const discovered = await electronSources(target.appPath);
    if (!discovered.length) report.diagnostics.push("No Electron ASAR or unpacked app directory found");
    else {
      const signal = deadline({ timeoutMs: options.timeoutMs ?? 15_000, signal: options.signal });
      const archives = discovered.filter(source => source.kind === "asar");
      const sources = [...archives.slice(0, 8), ...discovered.filter(source => source.kind === "directory")];
      if (archives.length > 8) report.diagnostics.push("Electron archive budget reached (8 archives)");
      data.source = sources[0].path; data.kind = sources[0].kind;
      if (sources.length > 1) data.sources = sources;
      const maxFiles = options.maxJsFiles ?? 120, maxBytes = options.maxJsBytes ?? DEFAULT_FILE_BYTES;
      const queues: { source: ElectronSource; reader: (file: string) => Promise<Buffer>; files: string[] }[] = [];
      for (const source of sources) {
        signal.throwIfAborted();
        try {
          if (await realpath(source.path) !== source.path) throw new Error("Symbolic Electron source paths are not inspected");
          const listing = source.kind === "asar" ? { files: await listAsarFiles(source.path), truncated: false } :
            await dirFiles(source.path, 12_000, signal);
          const reader = (file: string) => source.kind === "asar" ? readAsarFile(source.path, file, maxBytes) :
            readLocal(source.path, join(source.path, memberPath(file)), maxBytes);
          let main: string | undefined;
          if (listing.files.includes("package.json")) {
            try {
              const manifest = JSON.parse((await reader("package.json")).toString("utf8"));
              if (typeof manifest.main === "string") main = manifest.main.replace(/^\.\//, "");
            } catch (error) { report.diagnostics.push("Electron package.json (" + basename(source.path) + "): " + errorMessage(error)); }
          }
          const rank = (file: string) => file === main ? 0 : /\b(?:main|preload)\b/i.test(file) ? 1 : 2;
          queues.push({ source, reader, files: listing.files.filter(file => JS_EXTENSION.test(file))
            .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)) });
          if (listing.truncated) report.diagnostics.push("Electron listing budget reached: " + basename(source.path));
        } catch (error) {
          signal.throwIfAborted();
          report.diagnostics.push("Electron source " + basename(source.path) + ": " + errorMessage(error));
        }
      }
      let skipped = 0, totalBytes = 0, attempted = 0;
      const origins = new Map<ElectronFinding, string>();
      const length = Math.max(0, ...queues.map(queue => queue.files.length));
      scan: for (let offset = 0; offset < length; offset++) {
        for (const { source, reader, files } of queues) {
          const file = files[offset];
          if (file === undefined) continue;
          if (attempted++ >= maxFiles) { report.diagnostics.push("Electron file budget reached"); break scan; }
          signal.throwIfAborted();
          try {
            const content = await reader(file);
            if (totalBytes + content.byteLength > 40 * 1024 * 1024 || data.findings.length >= 2000) {
              report.diagnostics.push("Total Electron scan budget reached");
              break scan;
            }
            totalBytes += content.byteLength;
            const locator = archives.length > 1 && source.kind === "asar" ? basename(source.path) + "/" + file : file;
            const findings = scanElectronJavaScript(content.toString("utf8"), locator).slice(0, 2000 - data.findings.length);
            data.findings.push(...findings);
            data.filesScanned++;
            for (const finding of findings) origins.set(finding, source.path);
          } catch { skipped++; }
        }
      }
      const bridges = data.findings.filter(finding => finding.kind === "bridge" && finding.confidence >= 0.9);
      const handlers = new Map<string, { finding: ElectronFinding; source: string } | null>();
      for (const finding of data.findings) if (finding.confidence >= 0.9 && (finding.kind === "ipc-handle" || finding.kind === "ipc-on")) {
        const key = finding.kind + "\0" + finding.name;
        handlers.set(key, handlers.has(key) ? null : { finding, source: origins.get(finding)! });
      }
      for (const finding of bridges.slice(0, 100)) report.capabilities.push(bridgeCapability(finding, origins.get(finding)!, options.cdpPort));
      for (const finding of bridges) {
        for (const method of finding.methods ?? []) {
          if (report.capabilities.length >= 100) break;
          if (!(method.params?.length || method.restParam) || !isSafePathKey(finding.name) ||
              !isSafePathKey(method.name) || method.name.length > 2048) continue;
          const handler = method.ipcChannel && handlers.get((method.ipcMode === "send" ? "ipc-on" : "ipc-handle") + "\0" + method.ipcChannel);
          report.capabilities.push(invokeBridge(finding, method, origins.get(finding)!, handler || undefined, options.cdpPort));
        }
      }
      if (skipped) report.diagnostics.push(skipped + " JavaScript files were unreadable or above the per-file limit");
      report.status = !queues.length ? "error" : report.diagnostics.length ? "partial" : "ok";
    }
    if (options.cdpPort !== undefined) {
      try {
        data.runtime = await probeCdpRuntime(options.cdpPort, options);
        if (!data.runtime.length || data.runtime.some(target => target.error)) {
          report.diagnostics.push("CDP runtime observations were incomplete");
          if (report.status === "ok") report.status = "partial";
        }
      } catch (error) {
        report.diagnostics.push("CDP runtime: " + errorMessage(error));
        if (report.status === "ok") report.status = "partial";
      }
    }
    return report;
  }
}
