import { extractFile, getRawHeader, listPackage, statFile, uncache } from "@electron/asar";
import { parse, type Node } from "acorn";
import { ancestor, simple } from "acorn-walk";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CdpDriver, discoverCdpTargets, deadline, responseText, type CdpTarget } from "@everything-connect/drivers";
import { capabilityId, emptyInput, errorMessage, isSafePathKey, type Capability, type JsonSchema } from "@everything-connect/ir";
import { evidence, type AppTarget, type DeconstructOptions, type ProbeReport } from "./model.js";

const JS_EXTENSION = /\.(?:[cm]?js|jsx)$/i;
const L2 = "L2-ELECTRON";
const MAX_ASAR_HEADER = 32 * 1024 * 1024;
const DEFAULT_FILE_BYTES = 8 * 1024 * 1024;
const TOTAL_SCAN_BYTES = 80 * 1024 * 1024;
const PRESCAN_MARKERS = ["exposeInMainWorld", "contextBridge", "ipcMain", "ipcRenderer"];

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
    // @electron/asar lists native paths rooted at sep. Keep public member names portable.
    const name = member.split(sep).join("/").replace(/^\//, "");
    try {
      memberPath(name);
      return "size" in statFile(archive, name.replaceAll("/", sep), false) ? [name] : [];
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
  // The library splits nested directories on the host separator.
  const nativeMember = member.replaceAll("/", sep);
  const info = statFile(archive, nativeMember, false);
  if (!("size" in info) || !Number.isSafeInteger(info.size) || info.size < 0 || info.size > maxBytes) {
    throw new Error("ASAR entry is not a regular file or exceeds the read limit");
  }
  if (info.unpacked) {
    const root = archive + ".unpacked";
    return readLocal(root, join(root, member), maxBytes);
  }
  const content = extractFile(archive, nativeMember, false);
  if (content.byteLength !== info.size) throw new Error("Invalid ASAR member size");
  return content;
}

export interface UnpackAsarOptions {
  filter?: string | RegExp;
  maxFiles?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
  overwrite?: boolean;
}
export interface UnpackAsarResult {
  archive: string;
  outDir: string;
  extracted: { file: string; bytes: number }[];
  skipped: number;
  totalMatched: number;
  totalBytes: number;
}

/** Safely unpack selected regular files from an .asar archive into a verified non-symlink directory. */
export async function unpackAsarFiles(asarPath: string, outDir: string, options: UnpackAsarOptions = {}): Promise<UnpackAsarResult> {
  const maxFiles = options.maxFiles ?? 200;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? 32 * 1024 * 1024;
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 2000) throw new Error("Invalid maxFiles (1..2000)");
  if (!Number.isInteger(maxFileBytes) || maxFileBytes < 1 || maxFileBytes > 8 * 1024 * 1024) throw new Error("Invalid maxFileBytes");
  if (!Number.isInteger(maxTotalBytes) || maxTotalBytes < 1 || maxTotalBytes > 128 * 1024 * 1024) throw new Error("Invalid maxTotalBytes");
  const archive = await checkedArchive(asarPath);
  const resolvedOut = resolve(outDir);
  await mkdir(resolvedOut, { recursive: true, mode: 0o700 });
  const canonicalOut = await realpath(resolvedOut);
  if (canonicalOut !== resolvedOut) throw new Error("Symbolic unpack output directory is not allowed");

  const allFiles = await listAsarFiles(archive);
  const filter = options.filter;
  const matched = filter === undefined ? allFiles
    : typeof filter === "string"
      ? allFiles.filter(file => file.toLowerCase().includes(filter.toLowerCase()))
      : allFiles.filter(file => filter.test(file));

  const extracted: { file: string; bytes: number }[] = [];
  let skipped = 0, totalBytes = 0;
  const writeFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW |
    (options.overwrite ? constants.O_TRUNC : constants.O_EXCL);

  for (const file of matched) {
    if (extracted.length >= maxFiles) break;
    try {
      const member = memberPath(file);
      const data = await readAsarFile(archive, member, maxFileBytes);
      if (totalBytes + data.byteLength > maxTotalBytes) { skipped++; continue; }
      const dest = join(canonicalOut, member);
      if (!contained(canonicalOut, dest)) { skipped++; continue; }
      const parent = dirname(dest);
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const actualParent = await realpath(parent);
      if (actualParent !== parent || !contained(canonicalOut, actualParent)) { skipped++; continue; }
      const handle = await open(dest, writeFlags, 0o600);
      try { await handle.writeFile(data); }
      finally { await handle.close(); }
      totalBytes += data.byteLength;
      extracted.push({ file: member, bytes: data.byteLength });
    } catch { skipped++; }
  }
  return { archive, outDir: canonicalOut, extracted, skipped, totalMatched: matched.length, totalBytes };
}

type Ast = Node & {
  name?: string; value?: unknown; computed?: boolean; callee?: Ast;
  object?: Ast; property?: Ast; arguments?: Ast[]; properties?: Ast[]; key?: Ast;
  params?: Ast[]; body?: Ast; left?: Ast; right?: Ast; argument?: Ast; operator?: string; kind?: string;
  id?: Ast; init?: Ast; declarations?: Ast[]; source?: Ast; specifiers?: Ast[];
  imported?: Ast; local?: Ast; quasis?: Ast[]; expressions?: Ast[]; elements?: (Ast | null)[];
};
export interface BridgeMethod {
  name: string;
  path?: string[];
  line: number;
  params?: string[];
  paramSchemas?: Record<string, JsonSchema>;
  restParam?: string;
  ipcChannel?: string;
  ipcMode?: "invoke" | "send" | "sendSync";
}
export interface ElectronFinding {
  kind: "ipc-handle" | "ipc-on" | "bridge" | "endpoint";
  name: string;
  file: string;
  line: number;
  confidence: number;
  params?: string[];
  paramSchemas?: Record<string, JsonSchema>;
  methods?: BridgeMethod[];
}

type ElectronAlias = "electron" | "ipcMain" | "ipcRenderer" | "contextBridge";
type FnAliasValue = { role: "ipcMain" | "ipcRenderer" | "contextBridge"; method: string };
interface ScopedBinding<T> { value: T | null; scopeStart: number; scopeEnd: number }
interface NamespaceAssignment {
  line: number;
  value?: Ast;
  subProps: Map<string, { line: number; value: Ast }>;
}
interface FileSymbolEnv {
  strings: Map<string, ScopedBinding<string>[]>;
  stringMaps: Map<string, ScopedBinding<Map<string, string>>[]>;
  objects: Map<string, Ast>;
  functions: Map<string, Ast>;
  aliases: Map<string, ScopedBinding<ElectronAlias>[]>;
  fnAliases: Map<string, ScopedBinding<FnAliasValue>[]>;
  namespaces: Map<string, Map<string, NamespaceAssignment>>;
  callArgLinks: Map<string, Set<string>>;
}

function addScoped<T>(map: Map<string, ScopedBinding<T>[]>, name: string, binding: ScopedBinding<T>): void {
  const list = map.get(name);
  if (list) list.push(binding);
  else map.set(name, [binding]);
}

function resolveScoped<T>(map: Map<string, ScopedBinding<T>[]>, name: string, pos: number): { found: boolean; value?: T } {
  const list = map.get(name);
  if (!list) return { found: false };
  let best: ScopedBinding<T> | undefined;
  let bestSpan = Infinity;
  for (const item of list) {
    if (item.scopeStart <= pos && pos <= item.scopeEnd) {
      const span = item.scopeEnd - item.scopeStart;
      if (span < bestSpan || (span === bestSpan && item.value !== null)) {
        best = item;
        bestSpan = span;
      }
    }
  }
  if (!best) return { found: false };
  return { found: true, value: best.value ?? undefined };
}

function enclosingScopeRange(ancestors: readonly Ast[], isVar: boolean): { start: number; end: number } {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const t = ancestors[i].type;
    if (isVar) {
      if (t === "FunctionDeclaration" || t === "FunctionExpression" || t === "ArrowFunctionExpression" || t === "Program") {
        return { start: ancestors[i].start, end: ancestors[i].end };
      }
    } else if (t === "BlockStatement" || t === "ForStatement" || t === "ForInStatement" || t === "ForOfStatement" ||
        t === "FunctionDeclaration" || t === "FunctionExpression" || t === "ArrowFunctionExpression" || t === "Program") {
      return { start: ancestors[i].start, end: ancestors[i].end };
    }
  }
  const root = ancestors[0];
  return { start: root?.start ?? 0, end: root?.end ?? Number.MAX_SAFE_INTEGER };
}

function collectPatternIdentifiers(node: Ast | undefined, out: string[]): void {
  if (!node) return;
  if (node.type === "Identifier" && node.name) { out.push(node.name); return; }
  if (node.type === "AssignmentPattern") { collectPatternIdentifiers(node.left, out); return; }
  if (node.type === "RestElement") { collectPatternIdentifiers(node.argument, out); return; }
  if (node.type === "ArrayPattern") { for (const el of node.elements ?? []) if (el) collectPatternIdentifiers(el, out); return; }
  if (node.type === "ObjectPattern") {
    for (const prop of node.properties ?? []) {
      if (prop.type === "RestElement") collectPatternIdentifiers(prop.argument, out);
      else collectPatternIdentifiers(prop.value as Ast | undefined, out);
    }
  }
}

function astName(node?: Ast): string | undefined {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

function evalStaticString(node: Ast | undefined, env: FileSymbolEnv, depth = 0): string | undefined {
  if (!node || depth > 8) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "Identifier" && node.name) return resolveScoped(env.strings, node.name, node.start).value;
  if (node.type === "MemberExpression" && node.object?.type === "Identifier" && node.object.name) {
    const map = resolveScoped(env.stringMaps, node.object.name, node.object.start).value;
    const prop = node.computed ? evalStaticString(node.property, env, depth + 1) : astName(node.property);
    if (map && prop !== undefined) return map.get(prop);
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = evalStaticString(node.left, env, depth + 1);
    const right = evalStaticString(node.right, env, depth + 1);
    if (left !== undefined && right !== undefined) return left + right;
  }
  if (node.type === "TemplateLiteral" && node.quasis) {
    let out = "";
    const exprs = node.expressions ?? [];
    for (let i = 0; i < node.quasis.length; i++) {
      const cooked = (node.quasis[i].value as { cooked?: string } | undefined)?.cooked;
      if (cooked === undefined) return undefined;
      out += cooked;
      if (i < exprs.length) {
        const piece = evalStaticString(exprs[i], env, depth + 1);
        if (piece === undefined) return undefined;
        out += piece;
      }
    }
    return out;
  }
  return undefined;
}

function resolveElectronRole(node: Ast | undefined, env: FileSymbolEnv): ElectronAlias | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier" && node.name) {
    const scoped = resolveScoped(env.aliases, node.name, node.start);
    if (scoped.found) return scoped.value;
    if (node.name === "ipcMain" || node.name === "ipcRenderer" || node.name === "contextBridge") return node.name;
    return undefined;
  }
  if (node.type === "MemberExpression") {
    const prop = node.computed ? undefined : astName(node.property);
    if (prop === "ipcMain" || prop === "ipcRenderer" || prop === "contextBridge") return prop;
    if (prop === "default" && resolveElectronRole(node.object, env) === "electron") return "electron";
  }
  return undefined;
}

function isDirectElectronRequire(node: Ast | undefined): boolean {
  return node?.type === "CallExpression" && astName(node.callee) === "require" &&
    node.arguments?.length === 1 && node.arguments[0].type === "Literal" && node.arguments[0].value === "electron";
}

function isElectronRequire(node: Ast | undefined): boolean {
  if (isDirectElectronRequire(node)) return true;
  // Support bundler interop wrappers like __toESM(require("electron")) or _interopRequireDefault(require("electron")).
  return node?.type === "CallExpression" && node.arguments?.length === 1 && isDirectElectronRequire(node.arguments[0]);
}

function unwrapObjectNode(node: Ast | undefined, env: FileSymbolEnv, depth = 0): Ast | undefined {
  if (!node || depth > 6) return undefined;
  if (node.type === "ObjectExpression") return node;
  if (node.type === "Identifier" && node.name) return unwrapObjectNode(env.objects.get(node.name), env, depth + 1);
  if (node.type === "LogicalExpression" && (node.operator === "||" || node.operator === "??")) {
    return unwrapObjectNode(node.right, env, depth + 1) ?? unwrapObjectNode(node.left, env, depth + 1);
  }
  if (node.type === "AssignmentExpression" && node.operator === "=") {
    return unwrapObjectNode(node.right, env, depth + 1);
  }
  if (node.type === "CallExpression" && node.callee?.type === "MemberExpression" && astName(node.callee.object) === "Object") {
    const fn = astName(node.callee.property);
    if ((fn === "freeze" || fn === "seal") && node.arguments?.[0]) return unwrapObjectNode(node.arguments[0], env, depth + 1);
    if (fn === "assign" && node.arguments?.length) {
      const merged: Ast[] = [];
      for (const arg of node.arguments) {
        const obj = unwrapObjectNode(arg, env, depth + 1);
        if (obj?.properties) merged.push(...obj.properties);
      }
      if (merged.length) return { ...node, type: "ObjectExpression", properties: merged };
    }
  }
  return undefined;
}

function recordNamespaceAssignment(env: FileSymbolEnv, targetName: string, nsKey: string, line: number,
  subProp: string | undefined, value: Ast): void {
  if (env.namespaces.size >= 200 && !env.namespaces.has(targetName)) return;
  let nsMap = env.namespaces.get(targetName);
  if (!nsMap) { nsMap = new Map(); env.namespaces.set(targetName, nsMap); }
  if (nsMap.size >= 120 && !nsMap.has(nsKey)) return;
  let entry = nsMap.get(nsKey);
  if (!entry) { entry = { line, subProps: new Map() }; nsMap.set(nsKey, entry); }
  if (subProp !== undefined) {
    if (entry.subProps.size < 120) entry.subProps.set(subProp, { line, value });
  } else {
    // Avoid clobbering a rich object with an empty placeholder `e[ns] = e[ns] || {}`.
    const isEmptyPlaceholder = value.type === "ObjectExpression" && !(value.properties?.length);
    if (!entry.value || !isEmptyPlaceholder) { entry.value = value; entry.line = line; }
  }
}

function buildSymbolEnv(tree: Node): FileSymbolEnv {
  const env: FileSymbolEnv = {
    strings: new Map(), stringMaps: new Map(), objects: new Map(), functions: new Map(),
    aliases: new Map(), fnAliases: new Map(), namespaces: new Map(), callArgLinks: new Map(),
  };
  const registerFnParams = (node: Ast) => {
    const names: string[] = [];
    for (const p of node.params ?? []) collectPatternIdentifiers(p, names);
    for (const name of names) {
      addScoped(env.aliases, name, { value: null, scopeStart: node.start, scopeEnd: node.end });
      addScoped(env.fnAliases, name, { value: null, scopeStart: node.start, scopeEnd: node.end });
      addScoped(env.strings, name, { value: null, scopeStart: node.start, scopeEnd: node.end });
      addScoped(env.stringMaps, name, { value: null, scopeStart: node.start, scopeEnd: node.end });
    }
  };
  ancestor(tree, {
    ImportDeclaration(raw, ancestors) {
      const node = raw as unknown as Ast;
      if (node.source?.type !== "Literal" || node.source.value !== "electron") return;
      const scope = enclosingScopeRange(ancestors as unknown as Ast[], true);
      for (const spec of node.specifiers ?? []) {
        const local = astName(spec.local);
        if (!local) continue;
        if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
          addScoped(env.aliases, local, { value: "electron", scopeStart: scope.start, scopeEnd: scope.end });
        } else if (spec.type === "ImportSpecifier") {
          const imported = astName(spec.imported);
          if (imported === "ipcMain" || imported === "ipcRenderer" || imported === "contextBridge") {
            addScoped(env.aliases, local, { value: imported, scopeStart: scope.start, scopeEnd: scope.end });
          }
        }
      }
    },
    FunctionDeclaration(raw) {
      const node = raw as unknown as Ast;
      const name = astName(node.id);
      if (name && env.functions.size < 600) env.functions.set(name, node);
      registerFnParams(node);
    },
    FunctionExpression(raw) { registerFnParams(raw as unknown as Ast); },
    ArrowFunctionExpression(raw) { registerFnParams(raw as unknown as Ast); },
    VariableDeclarator(raw, ancestors) {
      const node = raw as unknown as Ast;
      const anc = ancestors as unknown as Ast[];
      const parentDecl = anc.length >= 2 ? anc[anc.length - 2] : undefined;
      const isVar = parentDecl?.type === "VariableDeclaration" && parentDecl.kind === "var";
      const scope = enclosingScopeRange(anc, isVar);
      const init = node.init;
      if (!init) {
        const names: string[] = [];
        collectPatternIdentifiers(node.id, names);
        for (const name of names) {
          addScoped(env.aliases, name, { value: null, scopeStart: scope.start, scopeEnd: scope.end });
          addScoped(env.strings, name, { value: null, scopeStart: scope.start, scopeEnd: scope.end });
          addScoped(env.stringMaps, name, { value: null, scopeStart: scope.start, scopeEnd: scope.end });
        }
        return;
      }
      if (node.id?.type === "Identifier" && node.id.name) {
        const name = node.id.name;
        if (isElectronRequire(init)) {
          addScoped(env.aliases, name, { value: "electron", scopeStart: scope.start, scopeEnd: scope.end });
          return;
        }
        const role = resolveElectronRole(init, env);
        if (role) {
          addScoped(env.aliases, name, { value: role, scopeStart: scope.start, scopeEnd: scope.end });
          return;
        }
        if (init.type === "MemberExpression") {
          const objRole = resolveElectronRole(init.object, env);
          const prop = astName(init.property);
          if (objRole && objRole !== "electron" && prop) {
            addScoped(env.fnAliases, name, { value: { role: objRole, method: prop }, scopeStart: scope.start, scopeEnd: scope.end });
            return;
          }
        }
        // Record non-Electron shadow so inner minified vars like `var i = 0` do not inherit an outer `ipcMain` alias.
        addScoped(env.aliases, name, { value: null, scopeStart: scope.start, scopeEnd: scope.end });
        addScoped(env.fnAliases, name, { value: null, scopeStart: scope.start, scopeEnd: scope.end });
        const str = evalStaticString(init, env);
        if (str !== undefined && str.length <= 512 && env.strings.size < 2000) {
          addScoped(env.strings, name, { value: str, scopeStart: scope.start, scopeEnd: scope.end });
          return;
        }
        addScoped(env.strings, name, { value: null, scopeStart: scope.start, scopeEnd: scope.end });
        if (init.type === "ObjectExpression" || (init.type === "CallExpression" && astName(init.callee?.object) === "Object")) {
          if (env.objects.size < 600) env.objects.set(name, init);
          const obj = init.type === "ObjectExpression" ? init : unwrapObjectNode(init, env);
          if (obj?.properties && env.stringMaps.size < 400) {
            const entries = new Map<string, string>();
            for (const prop of obj.properties.slice(0, 128)) {
              if (prop.type !== "Property") continue;
              const k = prop.computed ? evalStaticString(prop.key, env) : astName(prop.key);
              const v = evalStaticString(prop.value as Ast | undefined, env);
              if (k !== undefined && v !== undefined) entries.set(k, v);
            }
            if (entries.size) addScoped(env.stringMaps, name, { value: entries, scopeStart: scope.start, scopeEnd: scope.end });
          }
        } else if (init.type === "FunctionExpression" || init.type === "ArrowFunctionExpression") {
          if (env.functions.size < 600) env.functions.set(name, init);
        }
      } else if (node.id?.type === "ObjectPattern") {
        const sourceRole = isElectronRequire(init) ? "electron" : resolveElectronRole(init, env);
        if (!sourceRole) {
          const names: string[] = [];
          collectPatternIdentifiers(node.id, names);
          for (const name of names) {
            addScoped(env.aliases, name, { value: null, scopeStart: scope.start, scopeEnd: scope.end });
            addScoped(env.strings, name, { value: null, scopeStart: scope.start, scopeEnd: scope.end });
            addScoped(env.stringMaps, name, { value: null, scopeStart: scope.start, scopeEnd: scope.end });
          }
          return;
        }
        for (const prop of node.id.properties ?? []) {
          if (prop.type !== "Property") continue;
          const imported = astName(prop.key);
          const local = astName(prop.value as Ast | undefined);
          if (!imported || !local) continue;
          if (sourceRole === "electron" && (imported === "ipcMain" || imported === "ipcRenderer" || imported === "contextBridge")) {
            addScoped(env.aliases, local, { value: imported, scopeStart: scope.start, scopeEnd: scope.end });
          } else if (sourceRole !== "electron") {
            addScoped(env.fnAliases, local, { value: { role: sourceRole, method: imported }, scopeStart: scope.start, scopeEnd: scope.end });
          }
        }
      }
    },
    AssignmentExpression(raw) {
      const node = raw as unknown as Ast;
      if (node.operator !== "=" && node.operator !== "||=" && node.operator !== "??=") return;
      const left = node.left, right = node.right;
      if (!left || !right || left.type !== "MemberExpression") return;
      const line = node.loc?.start.line ?? 1;
      // Case A: target["ns"] = obj or target.ns = obj
      if (left.object?.type === "Identifier" && left.object.name) {
        const key = left.computed ? evalStaticString(left.property, env) : astName(left.property);
        if (key && key.length <= 160 && isSafePathKey(key)) {
          recordNamespaceAssignment(env, left.object.name, key, line, undefined, right);
        }
        return;
      }
      // Case B: target["ns"].Sub = obj or (target["ns"] ||= {}).Sub = obj
      const inner = left.object?.type === "AssignmentExpression" ? left.object.left : left.object;
      if (inner?.type === "MemberExpression" && inner.object?.type === "Identifier" && inner.object.name) {
        const nsKey = inner.computed ? evalStaticString(inner.property, env) : astName(inner.property);
        const subKey = left.computed ? evalStaticString(left.property, env) : astName(left.property);
        if (nsKey && subKey && nsKey.length <= 160 && isSafePathKey(nsKey) && isSafePathKey(subKey)) {
          recordNamespaceAssignment(env, inner.object.name, nsKey, line, subKey, right);
        }
      }
    },
  });
  // Second light pass: link `register(registryVar)` argument identifiers to the callee function's parameter names.
  simple(tree, {
    CallExpression(raw) {
      const node = raw as unknown as Ast;
      const calleeName = node.callee?.type === "Identifier" ? node.callee.name : undefined;
      if (!calleeName || !node.arguments?.length) return;
      const fn = env.functions.get(calleeName);
      if (!fn?.params?.length) return;
      for (let i = 0; i < Math.min(node.arguments.length, fn.params.length); i++) {
        const arg = node.arguments[i];
        const param = fn.params[i];
        if (arg?.type === "Identifier" && arg.name && param?.type === "Identifier" && param.name) {
          let linked = env.callArgLinks.get(arg.name);
          if (!linked) { linked = new Set(); env.callArgLinks.set(arg.name, linked); }
          linked.add(param.name);
        }
      }
    },
  });
  return env;
}

function literalTypeSchema(node?: Ast): JsonSchema {
  if (!node) return {};
  if (node.type === "Literal") {
    if (typeof node.value === "string") return { type: "string", default: node.value };
    if (typeof node.value === "boolean") return { type: "boolean", default: node.value };
    if (typeof node.value === "number" && Number.isFinite(node.value)) {
      return { type: Number.isSafeInteger(node.value) ? "integer" : "number", default: node.value };
    }
  }
  if (node.type === "ArrayExpression") return { type: "array", items: {} };
  if (node.type === "ObjectExpression") return { type: "object" };
  return {};
}

function objectPatternSchema(pattern: Ast): JsonSchema | undefined {
  const properties: Record<string, JsonSchema> = Object.create(null);
  const required: string[] = [];
  for (const prop of (pattern.properties ?? []).slice(0, 32)) {
    if (prop.type === "RestElement") continue;
    const key = prop.computed ? undefined : astName(prop.key);
    if (!key || !isSafePathKey(key)) return undefined;
    const target = prop.value as Ast | undefined;
    if (target?.type === "AssignmentPattern") {
      properties[key] = literalTypeSchema(target.right);
    } else {
      properties[key] = {};
      required.push(key);
    }
  }
  return { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: true };
}

function functionSignature(node?: Ast, skip = 0): Pick<BridgeMethod, "params" | "paramSchemas" | "restParam"> | undefined {
  if (!node || !["FunctionExpression", "ArrowFunctionExpression", "FunctionDeclaration"].includes(node.type)) return;
  const params: string[] = [];
  const paramSchemas: Record<string, JsonSchema> = Object.create(null);
  let hasTypedSchema = false;
  let restParam: string | undefined;
  let objectIndex = 0;
  for (const param of (node.params ?? []).slice(skip)) {
    const arg = param.type === "AssignmentPattern" ? param.left : param.type === "RestElement" ? param.argument : param;
    if (arg?.type === "ObjectPattern") {
      const objSchema = objectPatternSchema(arg);
      if (!objSchema) return;
      const synthName = objectIndex++ === 0 ? "payload" : "payload" + objectIndex;
      params.push(synthName);
      paramSchemas[synthName] = objSchema;
      hasTypedSchema = true;
      continue;
    }
    if (arg?.type !== "Identifier" || !arg.name || !isSafePathKey(arg.name)) return;
    if (param.type === "RestElement") restParam = arg.name;
    else {
      params.push(arg.name);
      if (param.type === "AssignmentPattern") {
        const inferred = literalTypeSchema(param.right);
        if (Object.keys(inferred).length) { paramSchemas[arg.name] = inferred; hasTypedSchema = true; }
      }
    }
  }
  if (new Set(params).size === params.length) {
    return { params, restParam, ...(hasTypedSchema ? { paramSchemas } : {}) };
  }
}

function extractIpcCall(node: Ast, env: FileSymbolEnv): { mode: "invoke" | "send" | "sendSync"; channel: string } | undefined {
  const { callee, arguments: args } = node;
  if (!args?.length) return undefined;
  const channel = evalStaticString(args[0], env);
  if (!channel) return undefined;
  if (callee?.type === "MemberExpression") {
    const mode = astName(callee.property);
    if (resolveElectronRole(callee.object, env) === "ipcRenderer" &&
        (mode === "invoke" || mode === "send" || mode === "sendSync")) {
      return { mode, channel };
    }
  } else if (callee?.type === "Identifier" && callee.name) {
    const alias = resolveScoped(env.fnAliases, callee.name, callee.start).value;
    if (alias?.role === "ipcRenderer" && (alias.method === "invoke" || alias.method === "send" || alias.method === "sendSync")) {
      return { mode: alias.method, channel };
    }
  }
  return undefined;
}

function bridgeMethods(rawNode: Ast | undefined, env: FileSymbolEnv, prefix: string[] = [], depth = 0): BridgeMethod[] {
  if (depth > 3) return [];
  const node = unwrapObjectNode(rawNode, env);
  if (node?.type !== "ObjectExpression") return [];
  const results: BridgeMethod[] = [];
  for (const property of (node.properties ?? []).slice(0, 120)) {
    if (results.length >= 120) break;
    if (property.type === "SpreadElement") {
      results.push(...bridgeMethods(property.argument, env, prefix, depth + 1));
      continue;
    }
    const name = property.computed && property.key?.type !== "Literal" ? undefined : astName(property.key);
    if (!name || !isSafePathKey(name)) continue;
    const path = [...prefix, name];
    const qualifiedName = path.join(".");
    const rawVal = property.value as Ast | undefined;
    const nestedObj = property.kind === "init" ? unwrapObjectNode(rawVal, env) : undefined;
    if (nestedObj) {
      results.push(...bridgeMethods(nestedObj, env, path, depth + 1));
      continue;
    }
    const fn = rawVal?.type === "Identifier" && rawVal.name ? env.functions.get(rawVal.name) : rawVal;
    const result: BridgeMethod = { name: qualifiedName, ...(path.length > 1 ? { path } : {}), line: property.loc!.start.line };
    const signature = property.kind === "init" && functionSignature(fn);
    if (!signature) { results.push(result); continue; }
    Object.assign(result, signature);
    const channels = new Map<string, "invoke" | "send" | "sendSync">();
    if (fn?.body) simple(fn.body, { CallExpression(call) {
      const hit = extractIpcCall(call as Ast, env);
      if (hit) channels.set(hit.mode + "\0" + hit.channel, hit.mode);
    } });
    if (channels.size === 1) {
      const [key, mode] = [...channels][0];
      result.ipcMode = mode; result.ipcChannel = key.slice(mode.length + 1);
    }
    results.push(result);
  }
  return results.slice(0, 120);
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
    extra?: Pick<ElectronFinding, "methods" | "params" | "paramSchemas">) => {
    if (findings.length < 1000 && name.length <= 2048) findings.push({ kind, name, file, line, confidence, ...extra });
  };
  try {
    let tree;
    try { tree = parse(source, { ecmaVersion: "latest", sourceType: "module", locations: true, allowHashBang: true }); }
    catch { tree = parse(source, { ecmaVersion: "latest", sourceType: "script", locations: true, allowHashBang: true }); }
    const env = buildSymbolEnv(tree);
    simple(tree, {
      CallExpression(raw) {
        const node = raw as unknown as Ast;
        const { callee, arguments: args } = node;
        if (!args?.length) return;
        let role: ElectronAlias | undefined;
        let method: string | undefined;
        if (callee?.type === "MemberExpression") {
          role = resolveElectronRole(callee.object, env);
          method = astName(callee.property);
        } else if (callee?.type === "Identifier" && callee.name) {
          const alias = resolveScoped(env.fnAliases, callee.name, callee.start).value;
          if (alias) { role = alias.role; method = alias.method; }
        }
        if (!role || !method) return;
        const name = evalStaticString(args[0], env);
        if (!name) return;
        if (role === "ipcMain" && (method === "handle" || method === "handleOnce" || method === "on")) {
          const fnNode = args[1]?.type === "Identifier" && args[1].name ? env.functions.get(args[1].name) : args[1];
          const signature = functionSignature(fnNode, 1);
          add(method === "on" ? "ipc-on" : "ipc-handle", name, node.loc!.start.line, 0.95,
            signature && !signature.restParam ? {
              params: signature.params,
              ...(signature.paramSchemas ? { paramSchemas: signature.paramSchemas } : {}),
            } : undefined);
        } else if (role === "contextBridge" && method === "exposeInMainWorld") {
          add("bridge", name, node.loc!.start.line, 0.95, { methods: bridgeMethods(args[1], env) });
        }
      },
      ForOfStatement(raw) {
        const node = raw as unknown as Ast;
        const right = node.right;
        if (right?.type !== "CallExpression" || right.callee?.type !== "MemberExpression" ||
            astName(right.callee.object) !== "Object" || astName(right.callee.property) !== "entries" ||
            !right.arguments?.length) return;
        const left = node.left;
        const pat = left?.type === "VariableDeclaration" ? left.declarations?.[0]?.id : left;
        if (pat?.type !== "ArrayPattern" || (pat.elements?.length ?? 0) < 2) return;
        const keyVar = astName(pat.elements?.[0] ?? undefined);
        if (!keyVar || !node.body) return;
        let exposesEntries = false;
        simple(node.body, {
          CallExpression(callRaw) {
            const call = callRaw as unknown as Ast;
            if (!call.arguments?.length || astName(call.arguments[0]) !== keyVar) return;
            const c = call.callee;
            const role = c?.type === "MemberExpression" ? resolveElectronRole(c.object, env)
              : c?.type === "Identifier" && c.name ? resolveScoped(env.fnAliases, c.name, c.start).value?.role : undefined;
            const m = c?.type === "MemberExpression" ? astName(c.property)
              : c?.type === "Identifier" && c.name ? resolveScoped(env.fnAliases, c.name, c.start).value?.method : undefined;
            if (role === "contextBridge" && m === "exposeInMainWorld") exposesEntries = true;
          },
        });
        if (!exposesEntries) return;
        const seenBridge = new Set<string>();
        const targetArg = right.arguments[0];
        const staticObj = unwrapObjectNode(targetArg, env);
        if (staticObj?.properties) {
          for (const prop of staticObj.properties.slice(0, 120)) {
            if (prop.type !== "Property") continue;
            const key = prop.computed ? evalStaticString(prop.key, env) : astName(prop.key);
            if (!key || seenBridge.has(key)) continue;
            seenBridge.add(key);
            add("bridge", key, prop.loc?.start.line ?? node.loc!.start.line, 0.92,
              { methods: bridgeMethods(prop.value as Ast | undefined, env) });
          }
        }
        if (targetArg?.type === "Identifier" && targetArg.name) {
          const owners = [targetArg.name, ...(env.callArgLinks.get(targetArg.name) ?? [])];
          for (const owner of owners) {
            const nsMap = env.namespaces.get(owner);
            if (!nsMap) continue;
            for (const [ns, entry] of nsMap) {
              if (seenBridge.has(ns)) continue;
              seenBridge.add(ns);
              const methods = [...bridgeMethods(entry.value, env)];
              for (const [subKey, sub] of entry.subProps) {
                const subMethods = bridgeMethods(sub.value, env, [subKey]);
                if (subMethods.length) methods.push(...subMethods);
                else {
                  const fn = sub.value.type === "Identifier" && sub.value.name ? env.functions.get(sub.value.name) : sub.value;
                  const sig = functionSignature(fn);
                  if (sig) methods.push({ name: subKey, line: sub.line, ...sig });
                }
              }
              add("bridge", ns, entry.line, 0.92, { methods: methods.slice(0, 120) });
            }
          }
        }
      },
      AssignmentExpression(raw) {
        const node = raw as unknown as Ast;
        const { left, right, operator } = node;
        if (operator !== "=" || left?.type !== "MemberExpression" ||
            !["window", "globalThis"].includes(astName(left.object) ?? "") ||
            (left.computed && left.property?.type !== "Literal")) return;
        const methods = bridgeMethods(right, env), name = astName(left.property);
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
    const patterns = /\b(?:ipcMain\s*\.\s*(handle|handleOnce|on)|contextBridge\s*\.\s*(exposeInMainWorld))\s*\(\s*(['"])([^'"\r\n]+)\3|(?:https?|wss?):\/\/[^\s"'<>\\]+/g;
    for (const match of source.matchAll(patterns)) {
      while (offset < match.index) if (source.charCodeAt(offset++) === 10) line++;
      if (match[1] || match[2]) add(match[2] ? "bridge" : match[1] === "on" ? "ipc-on" : "ipc-handle", match[4], line, 0.45);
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
  const topMethods = [...new Set((finding.methods ?? []).map(method => (method.path?.[0] ?? method.name)))];
  const methods = cdpLiteral(topMethods);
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
  const paramSchemas = method.paramSchemas ?? handler?.finding.paramSchemas;
  const invocation = params
    ? params.map(param => /^[A-Za-z0-9_]+$/.test(param) ? "{{" + param + "}}" :
      "ecInputs[" + cdpLiteral(param) + "]").join(", ")
    : "...({{args}} ?? [])";
  const required = params ?? ["args"];
  const properties = params
    ? Object.fromEntries(params.map(param => [param, paramSchemas?.[param] ?? {}]))
    : { args: { type: "array", items: {} } };
  const pathSegments = method.path ?? [method.name];
  const bridge = cdpLiteral(finding.name);
  const pathArray = cdpLiteral(pathSegments);
  const lookupExpr = pathSegments.length === 1
    ? "const owner = Object.getOwnPropertyDescriptor(globalThis, " + bridge + ")?.value;" +
      " const method = owner && Object.getOwnPropertyDescriptor(owner, " + cdpLiteral(pathSegments[0]) + ")?.value;"
    : "let owner = Object.getOwnPropertyDescriptor(globalThis, " + bridge + ")?.value;" +
      " const segs = " + pathArray + ";" +
      " for (let i = 0; i < segs.length - 1; i++) owner = owner && Object.getOwnPropertyDescriptor(owner, segs[i])?.value;" +
      " const method = owner && Object.getOwnPropertyDescriptor(owner, segs[segs.length - 1])?.value;";
  return {
    id: "bridge-" + capabilityId(finding.name.toLowerCase()) + "-" + capabilityId(method.name.toLowerCase()),
    name: finding.name + "." + method.name,
    description: "Invoke the observed Electron bridge method" + (method.ipcChannel ? " (IPC: " + method.ipcChannel + ")" : "") + ".",
    safetyLevel: "destructive",
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    binding: {
      type: "cdp", targetPort: port, awaitPromise: true,
      expressionTemplate: "(() => { " + lookupExpr +
        " if (typeof method !== 'function') throw new Error('Electron bridge method unavailable');" +
        " return Reflect.apply(method, owner, [" + invocation + "]); })()",
    },
    evidence: [evidence(L2, source, finding.file + ":" + method.line, finding.confidence, "Static preload method"),
      ...(handler ? [evidence(L2, handler.source, handler.finding.file + ":" + handler.finding.line,
        handler.finding.confidence, "Correlated IPC handler")] : [])],
  };
}

export interface LiveCdpBridge { name: string; methods: { name: string; arity: number }[] }
export interface ElectronData { source?: string; kind?: "asar" | "directory"; sources?: ElectronSource[]; filesScanned: number;
  findings: ElectronFinding[]; runtime?: CdpRuntimeTarget[] }
export interface CdpRuntimeTarget extends Pick<CdpTarget, "id" | "type" | "title" | "url"> {
  globals?: string[];
  liveBridges?: LiveCdpBridge[];
  error?: string;
}

const introspectLiveBridgesScript = `(() => {
  const skip = new Set(["window","self","document","location","navigator","history","screen","performance","console","crypto","caches","indexedDB","localStorage","sessionStorage","chrome","external","parent","top","frames","opener","visualViewport","customElements","styleMedia","trustedTypes","scheduler","navigation","cookieStore","speechSynthesis","clientInformation","menubar","personalbar","scrollbars","statusbar","toolbar","locationbar"]);
  const names = Object.getOwnPropertyNames(globalThis).sort().slice(0, 1000);
  const bridges = [];
  for (const name of names) {
    if (skip.has(name) || /^(?:on|webkit|moz|ms|HTML|SVG|CSS|DOM|WebGL|Audio|Media|Performance|Navigator|Intl|Reflect|Atomics|SharedArrayBuffer|BigInt|FinalizationRegistry|WeakRef|Symbol|Proxy|Promise|Map|Set|Array|Object|Function|String|Number|Boolean|RegExp|Date|Error|Math|JSON|URL|Blob|File|Event|Node|Element|Document|Window)/.test(name)) continue;
    let val;
    try { val = Object.getOwnPropertyDescriptor(globalThis, name)?.value; } catch { continue; }
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const methods = [];
    let keys = [];
    try { keys = Object.getOwnPropertyNames(val).slice(0, 64); } catch { continue; }
    for (const k of keys) {
      let member;
      try { member = Object.getOwnPropertyDescriptor(val, k)?.value; } catch { continue; }
      if (typeof member === "function") methods.push({ name: k, arity: Number.isInteger(member.length) ? Math.min(member.length, 8) : 0 });
    }
    if (methods.length && bridges.length < 16) bridges.push({ name, methods });
  }
  return { globals: names, liveBridges: bridges };
})()`;

export async function probeCdpRuntime(port: number, opts: Pick<DeconstructOptions, "timeoutMs" | "signal"> = {}):
  Promise<CdpRuntimeTarget[]> {
  const ctx = { timeoutMs: opts.timeoutMs ?? 4000, signal: opts.signal };
  const signal = deadline(ctx), targets = await discoverCdpTargets(port, signal), cdp = new CdpDriver();
  const pages = targets.filter(t => t.type === "page" || t.type === "webview").slice(0, 20);
  return Promise.all(pages.map(async ({ webSocketDebuggerUrl, ...target }) => {
    try {
      const inspected = await cdp.evaluate({ ...target, webSocketDebuggerUrl }, port,
        introspectLiveBridgesScript, ctx, signal);
      if (Array.isArray(inspected) && inspected.every(v => typeof v === "string")) {
        return { ...target, globals: inspected as string[] };
      }
      const record = inspected as { globals?: unknown; liveBridges?: unknown } | null;
      if (!record || !Array.isArray(record.globals) || record.globals.some(value => typeof value !== "string")) {
        throw new Error("Invalid CDP globals response");
      }
      const liveBridges = Array.isArray(record.liveBridges)
        ? (record.liveBridges as LiveCdpBridge[]).filter(b => b && typeof b.name === "string" && Array.isArray(b.methods))
        : undefined;
      return { ...target, globals: record.globals as string[], ...(liveBridges?.length ? { liveBridges } : {}) };
    } catch (error) { return { ...target, error: errorMessage(error) }; }
  }));
}

function directIpcCapability(finding: ElectronFinding, source: string, port?: number): Capability {
  const mode = finding.kind === "ipc-handle" ? "invoke" : "send";
  const hasTypedParams = finding.params !== undefined;
  const params = finding.params;
  const invocation = hasTypedParams
    ? (params!.length ? ", " + params!.map(param => /^[A-Za-z0-9_]+$/.test(param) ? "{{" + param + "}}" :
        "ecInputs[" + cdpLiteral(param) + "]").join(", ") : "")
    : ", ...({{args}} ?? [])";
  const properties: Record<string, JsonSchema> = hasTypedParams
    ? Object.fromEntries(params!.map(param => [param, finding.paramSchemas?.[param] ?? {}]))
    : { args: { type: "array", items: {} } };
  const required = hasTypedParams ? params! : ["args"];
  return {
    id: "ipc-" + capabilityId(finding.name.toLowerCase()),
    name: (mode === "invoke" ? "IPC invoke " : "IPC send ") + finding.name,
    description: "Send Electron IPC " + (mode === "invoke" ? "invoke" : "message") + " on channel '" + finding.name +
      "' discovered in " + finding.file + " (requires renderer with ipcRenderer access over CDP).",
    safetyLevel: "destructive",
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    binding: {
      type: "cdp", targetPort: port, awaitPromise: mode === "invoke",
      expressionTemplate: "(() => { const req = typeof require === 'function' ? require : globalThis.require;" +
        " const ipc = req && req('electron')?.ipcRenderer;" +
        " if (!ipc) throw new Error('Direct ipcRenderer unavailable in this renderer');" +
        " return ipc." + mode + "(" + cdpLiteral(finding.name) + invocation + "); })()",
    },
    evidence: [evidence(L2, source, finding.file + ":" + finding.line, finding.confidence, "Static ipcMain " + mode + " handler")],
  };
}

async function detectActiveCdpPort(ports: readonly number[], signal?: AbortSignal): Promise<number | undefined> {
  for (const port of ports.slice(0, 6)) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    try {
      const probeSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(400)]) : AbortSignal.timeout(400);
      const res = await fetch("http://127.0.0.1:" + port + "/json/version", { signal: probeSignal, redirect: "error" });
      if (!res.ok) { await res.body?.cancel().catch(() => undefined); continue; }
      const text = await responseText(res, 32 * 1024);
      const info = JSON.parse(text) as Record<string, unknown>;
      if (typeof info.webSocketDebuggerUrl === "string" || typeof info.Browser === "string") return port;
    } catch { /* Not a CDP endpoint. */ }
  }
  return undefined;
}

export class L2ElectronProbe {
  async run(target: AppTarget, options: DeconstructOptions): Promise<ProbeReport<ElectronData>> {
    const data: ElectronData = { filesScanned: 0, findings: [] };
    const report: ProbeReport<ElectronData> = { layer: L2, status: "skipped", diagnostics: [], data, capabilities: [] };
    const discovered = await electronSources(target.appPath);
    let effectiveCdpPort = options.cdpPort;
    if (effectiveCdpPort === undefined && target.listeningPorts?.length &&
        (discovered.length > 0 || options.includeDirectIpcCapabilities)) {
      effectiveCdpPort = await detectActiveCdpPort(target.listeningPorts, options.signal);
      if (effectiveCdpPort !== undefined) {
        report.diagnostics.push("Auto-detected active local CDP debugger on port " + effectiveCdpPort);
      }
    }
    if (!discovered.length) report.diagnostics.push("No Electron ASAR or unpacked app directory found");
    else {
      const signal = deadline({ timeoutMs: options.timeoutMs ?? 20_000, signal: options.signal });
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
          const allJs = listing.files.filter(file => JS_EXTENSION.test(file));
          const appJs = allJs.filter(file => !/(?:^|\/)node_modules\//.test(file));
          const candidateJs = appJs.length ? appJs : allJs;
          const hotFiles = new Set<string>();
          // For large bundled apps (e.g. Vite/Webpack with 500+ chunks), fast Buffer pre-scan prioritizes IPC/bridge files.
          if (candidateJs.length > maxFiles) {
            for (const file of candidateJs.slice(0, 1200)) {
              signal.throwIfAborted();
              if (hotFiles.size >= maxFiles) break;
              try {
                const buf = await reader(file);
                if (PRESCAN_MARKERS.some(marker => buf.includes(marker))) hotFiles.add(file);
              } catch { /* Skip unreadable or oversized file during pre-scan. */ }
            }
          }
          const rank = (file: string) => hotFiles.has(file) ? -1 : file === main ? 0 : /\b(?:main|preload|ipc|bridge)\b/i.test(file) ? 1 : 2;
          queues.push({ source, reader, files: candidateJs.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)) });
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
            if (totalBytes + content.byteLength > TOTAL_SCAN_BYTES || data.findings.length >= 2000) {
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
      const includeZeroArg = options.includeZeroArgBridgeMethods === true || effectiveCdpPort !== undefined;
      const includeDirectIpc = options.includeDirectIpcCapabilities === true || effectiveCdpPort !== undefined;
      const coveredChannels = new Set<string>();
      for (const finding of bridges.slice(0, 100)) report.capabilities.push(bridgeCapability(finding, origins.get(finding)!, effectiveCdpPort));
      for (const finding of bridges) {
        for (const method of finding.methods ?? []) {
          if (report.capabilities.length >= 120) break;
          const hasArgs = Boolean(method.params?.length || method.restParam);
          const isKnownZeroArg = includeZeroArg && method.params !== undefined && method.params.length === 0 && !method.restParam;
          if ((!hasArgs && !isKnownZeroArg) || !isSafePathKey(finding.name) ||
              !isSafePathKey(method.name) || method.name.length > 2048) continue;
          const handler = method.ipcChannel && handlers.get((method.ipcMode === "send" ? "ipc-on" : "ipc-handle") + "\0" + method.ipcChannel);
          if (method.ipcChannel) coveredChannels.add(method.ipcChannel);
          report.capabilities.push(invokeBridge(finding, method, origins.get(finding)!, handler || undefined, effectiveCdpPort));
        }
      }
      if (includeDirectIpc) {
        const seenDirect = new Set<string>();
        let directAdded = 0;
        for (const finding of data.findings) {
          if (directAdded >= 60 || report.capabilities.length >= 160) break;
          if (finding.confidence < 0.9 || (finding.kind !== "ipc-handle" && finding.kind !== "ipc-on")) continue;
          if (!finding.name || finding.name.length > 256 || finding.name.includes("\0") || coveredChannels.has(finding.name)) continue;
          const key = finding.kind + "\0" + finding.name;
          if (seenDirect.has(key)) continue;
          seenDirect.add(key);
          report.capabilities.push(directIpcCapability(finding, origins.get(finding)!, effectiveCdpPort));
          directAdded++;
        }
      }
      if (skipped) report.diagnostics.push(skipped + " JavaScript files were unreadable or above the per-file limit");
      report.status = !queues.length ? "error" : report.diagnostics.length ? "partial" : "ok";
    }
    if (effectiveCdpPort !== undefined) {
      try {
        data.runtime = await probeCdpRuntime(effectiveCdpPort, options);
        const existingIds = new Set(report.capabilities.map(cap => cap.id));
        for (const page of data.runtime) {
          for (const live of page.liveBridges ?? []) {
            if (!isSafePathKey(live.name)) continue;
            for (const method of live.methods) {
              if (report.capabilities.length >= 180 || !isSafePathKey(method.name)) continue;
              const id = "bridge-" + capabilityId(live.name.toLowerCase()) + "-" + capabilityId(method.name.toLowerCase());
              if (existingIds.has(id)) continue;
              existingIds.add(id);
              const params = Array.from({ length: method.arity }, (_, i) => "arg" + (i + 1));
              const properties = Object.fromEntries(params.map(p => [p, {}]));
              const invocation = params.map(p => "{{" + p + "}}").join(", ");
              report.capabilities.push({
                id, name: live.name + "." + method.name,
                description: "Invoke live CDP runtime bridge method discovered on " + (page.title || page.url || "page") + ".",
                safetyLevel: "destructive",
                inputSchema: { type: "object", properties, required: params, additionalProperties: false },
                binding: {
                  type: "cdp", targetPort: effectiveCdpPort, awaitPromise: true,
                  ...(page.url && !page.url.startsWith("about:") ? { targetUrlPattern: page.url.slice(0, 128) } : {}),
                  expressionTemplate: "(() => { const b = Object.getOwnPropertyDescriptor(globalThis, " + cdpLiteral(live.name) +
                    ")?.value; const fn = b && Object.getOwnPropertyDescriptor(b, " + cdpLiteral(method.name) +
                    ")?.value; if (typeof fn !== 'function') throw new Error('Runtime bridge method unavailable'); return Reflect.apply(fn, b, [" +
                    invocation + "]); })()",
                },
                evidence: [evidence(L2, "cdp://127.0.0.1:" + effectiveCdpPort, "globalThis." + live.name + "." + method.name, 0.9,
                  "Live runtime CDP introspection")],
              });
            }
          }
        }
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
