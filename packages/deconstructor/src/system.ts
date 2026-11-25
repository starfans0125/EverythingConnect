import { constants } from "node:fs";
import { access, lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { capabilityId, emptyInput, errorMessage, type Capability, type Evidence } from "@everything-connect/ir";
import { deadline, inspectPlistFile, inspectSqliteDatabase, isValidAxSelector, plistCapabilities, PlistDriver,
  runAxProbe, runFile, sqliteTableCapabilities, untilAborted,
  type AxMenuDump, type AxMenuEntry, type AxNode, type DriverExecutionContext, type PlistSchemaReport,
  type RunningApp, type SqliteSchemaReport } from "@everything-connect/drivers";
import { evidence, type AppTarget, type DeconstructOptions, type ProbeReport } from "./model.js";
import { inspectAppEntitlements, type AppEntitlements } from "./entitlements.js";
import { inspectAppIntents, appIntentsCapabilities, type AppIntentsMetadata } from "./appintents.js";
import { parseSdef, parseSdefDictionary, scriptCommandCapability, sdefObjectModelCapabilities,
  type ScriptCommand, type SdefClass, type SdefEnumeration } from "./sdef.js";
import { inspectAutomationHints, inspectObjCMetadata, inspectOptionalBinaryFormat, inspectPeBinary, isPeFile,
  listEmbeddedHelperBinaries, type BinaryFormatInfo, type ObjCMetadata, type PeBinaryInfo } from "./binary.js";

export * from "./sdef.js";
export { inspectAppIntents, type AppIntentsMetadata, type AppIntentEntry, type AppIntentParameter } from "./appintents.js";

type Obj = Record<string, unknown>;
const asObj = (value: unknown): Obj => value && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
const list = (value: unknown): unknown[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
const text = (value: unknown): string | undefined => typeof value === "string" && value.length ? value : undefined;
const key = (value: string) => capabilityId(value.toLowerCase());
const ctx = (opts: DeconstructOptions) => ({ axProbeBinaryPath: opts.axProbeBinaryPath,
  timeoutMs: opts.timeoutMs ?? 8_000, signal: opts.signal });

export async function readAppInfoPlist(plist: string, context: DriverExecutionContext): Promise<Obj> {
  const result = await new PlistDriver().execute({ type: "plist", plistPath: plist }, {}, context);
  if (!result.ok) throw new Error(result.error);
  return asObj(result.output);
}

export function bundleUrlSchemes(info: Obj): string[] {
  return [...new Set(list(info.CFBundleURLTypes).flatMap(item =>
    list(asObj(item).CFBundleURLSchemes).filter((scheme): scheme is string =>
      typeof scheme === "string" && /^[a-z][a-z0-9+.-]*$/i.test(scheme))
  ).map(scheme => scheme.toLowerCase()))].sort();
}

export function bundleDocumentExtensions(info: Obj): string[] {
  return [...new Set(list(info.CFBundleDocumentTypes).flatMap(item =>
    list(asObj(item).CFBundleTypeExtensions).filter((ext): ext is string =>
      typeof ext === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/.test(ext))
  ).map(ext => ext.toLowerCase()))].sort().slice(0, 64);
}

async function discoverEmbeddedCliBinaries(appPath: string, signal?: AbortSignal): Promise<string[]> {
  if (!appPath.toLowerCase().endsWith(".app")) return [];
  const root = await realpath(appPath);
  const dirs = [
    join(root, "Contents", "Resources", "app", "bin"),
    join(root, "Contents", "SharedSupport", "bin"),
  ];
  const found: string[] = [];
  for (const dir of dirs) {
    signal?.throwIfAborted();
    if (await realpath(dir).catch(() => undefined) !== dir) continue;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (!entry.isFile()) continue;
      const full = join(dir, entry.name);
      if (await realpath(full).catch(() => undefined) !== full) continue;
      try {
        await access(full, constants.X_OK);
        found.push(full);
      } catch { /* Non-executable file. */ }
    }
  }
  return found.sort().slice(0, 16);
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface SystemData {
  schemes: string[];
  documentExtensions?: string[];
  scriptingCommands: ScriptCommand[];
  scriptingClasses?: SdefClass[];
  scriptingEnumerations?: SdefEnumeration[];
  appIntents?: AppIntentsMetadata;
  embeddedCliBinaries?: string[];
  listeningPorts: number[];
  entitlements?: AppEntitlements;
  sqliteDatabases?: SqliteSchemaReport[];
  plistFiles?: PlistSchemaReport[];
}
const sensitiveStoragePattern = /(?:cookie|keychain|login|credential|password|token|secret|auth|session|history|cache|gpu|blob|indexeddb|leveldb|local\s*storage|web\s*data|favicons|visited\s*links|network\s*persistent)/i;
const sqliteMagic = Buffer.from("SQLite format 3\0", "ascii");

async function isSafeRegularSqlite(filePath: string): Promise<boolean> {
  if (sensitiveStoragePattern.test(filePath)) return false;
  try {
    const actual = await realpath(filePath);
    if (actual !== resolve(filePath)) return false;
    const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size < 100 || info.size > 64 * 1024 * 1024) return false;
      const head = Buffer.alloc(16);
      const { bytesRead } = await handle.read(head, 0, 16, 0);
      return bytesRead === 16 && head.equals(sqliteMagic);
    } finally { await handle.close(); }
  } catch { return false; }
}

async function isSafeRegularPlist(filePath: string): Promise<boolean> {
  if (sensitiveStoragePattern.test(filePath)) return false;
  try {
    const actual = await realpath(filePath);
    if (actual !== resolve(filePath)) return false;
    const info = await lstat(actual);
    return info.isFile() && info.size > 0 && info.size <= 4 * 1024 * 1024;
  } catch { return false; }
}

/** Auto-discover safe, read-only user preferences plists and non-sensitive SQLite databases for a macOS or Windows app. */
export async function discoverSafeAppStorage(bundleId?: string, appName?: string): Promise<{ plistPaths: string[]; sqlitePaths: string[] }> {
  if (process.platform !== "darwin" && process.platform !== "win32") return { plistPaths: [], sqlitePaths: [] };
  const home = homedir();
  const plistPaths: string[] = [];
  const supportRoots: string[] = [];

  if (process.platform === "darwin") {
    const plistCandidates: string[] = [];
    if (bundleId && !bundleId.includes("/") && !bundleId.includes("..")) {
      plistCandidates.push(
        join(home, "Library", "Preferences", bundleId + ".plist"),
        join(home, "Library", "Containers", bundleId, "Data", "Library", "Preferences", bundleId + ".plist"),
      );
    }
    for (const candidate of plistCandidates) {
      if (plistPaths.length >= 2) break;
      if (await isSafeRegularPlist(candidate)) plistPaths.push(candidate);
    }
    if (appName && !appName.includes("/") && !appName.includes("..")) {
      supportRoots.push(join(home, "Library", "Application Support", appName));
    }
    if (bundleId && !bundleId.includes("/") && !bundleId.includes("..")) {
      supportRoots.push(
        join(home, "Library", "Application Support", bundleId),
        join(home, "Library", "Containers", bundleId, "Data", "Library", "Application Support"),
      );
    }
  } else {
    const roaming = process.env.APPDATA ?? join(home, "AppData", "Roaming");
    const local = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    for (const label of [appName, bundleId]) {
      if (label && !/[/\\]|\.\./.test(label)) {
        supportRoots.push(join(roaming, label), join(local, label));
      }
    }
  }

  const sqlitePaths: string[] = [];
  const seenSqlite = new Set<string>();
  const scanDir = async (dir: string, depth: number) => {
    if (depth > 2 || sqlitePaths.length >= 3 || sensitiveStoragePattern.test(dir)) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.slice(0, 64)) {
      if (sqlitePaths.length >= 3) break;
      const full = join(dir, entry.name);
      if (sensitiveStoragePattern.test(entry.name)) continue;
      if (entry.isDirectory()) {
        await scanDir(full, depth + 1);
      } else if (entry.isFile() && /\.(?:sqlite3?|db)$/i.test(entry.name) && !seenSqlite.has(full)) {
        if (await isSafeRegularSqlite(full)) {
          seenSqlite.add(full);
          sqlitePaths.push(full);
        }
      }
    }
  };
  for (const root of supportRoots) {
    if (sqlitePaths.length >= 3) break;
    const info = await lstat(root).catch(() => undefined);
    if (info?.isDirectory()) await scanDir(root, 0);
  }
  return { plistPaths, sqlitePaths };
}

export class L1SystemProbe {
  async run(target: AppTarget, options: DeconstructOptions): Promise<ProbeReport<SystemData>> {
    const data: SystemData = { schemes: [], scriptingCommands: [], listeningPorts: [] };
    const report: ProbeReport<SystemData> = { layer: "L1-SYSTEM", status: "ok", diagnostics: [], data, capabilities: [] };
    if (options.sqlitePaths?.length) {
      data.sqliteDatabases = [];
      const seen = new Set<string>();
      for (const path of options.sqlitePaths) {
        options.signal?.throwIfAborted();
        try {
          const canonical = await realpath(path);
          if (canonical !== resolve(path)) throw new Error("Symbolic SQLite paths are not allowed");
          if (seen.has(canonical)) continue;
          seen.add(canonical);
          const schema = inspectSqliteDatabase(canonical);
          data.sqliteDatabases.push(schema);
          report.capabilities.push(...sqliteTableCapabilities(schema));
          if (schema.truncated) report.diagnostics.push("SQLite schema budget reached: " + canonical);
        } catch (error) { report.diagnostics.push("SQLite schema: " + errorMessage(error)); }
      }
    }
    if (options.plistPaths?.length) {
      data.plistFiles = [];
      for (const path of new Set(options.plistPaths.map(path => resolve(path)))) {
        options.signal?.throwIfAborted();
        try {
          const schema = await inspectPlistFile(path, ctx(options));
          data.plistFiles.push(schema);
          report.capabilities.push(...plistCapabilities(schema));
          if (schema.truncated) report.diagnostics.push("Plist schema budget reached: " + path);
        } catch (error) {
          options.signal?.throwIfAborted();
          report.diagnostics.push("Plist schema: " + errorMessage(error));
        }
      }
    }
    if (process.platform !== "darwin" || !target.appPath.toLowerCase().endsWith(".app")) {
      const directMachO = process.platform === "darwin" && target.executablePath === target.appPath && await isPeFile(target.appPath).then(v => !v, () => true);
      const directPe = target.executablePath === target.appPath && await isPeFile(target.appPath).catch(() => false);
      if (directMachO) {
        try { data.entitlements = await inspectAppEntitlements(target.appPath, ctx(options)); }
        catch (error) { report.diagnostics.push("Entitlements: " + errorMessage(error)); }
      }
      if (directPe && process.platform === "win32") {
        report.capabilities.push({
          id: "app-activate",
          name: "Launch " + target.name,
          description: "Launch " + target.name + " executable natively on Windows.",
          safetyLevel: "mutating",
          inputSchema: emptyInput,
          binding: { type: "exec", binary: target.appPath, argsTemplate: [] },
          evidence: [evidence("L1-SYSTEM", target.appPath, "pe:executable", 1)],
        });
      }
      if (target.pid && process.platform === "win32") {
        try {
          const netstat = await runFile("netstat.exe", ["-ano", "-p", "TCP"], ctx(options));
          const pidStr = String(target.pid);
          const ports = new Set<number>();
          for (const line of (netstat.rawText ?? "").split(/\r?\n/)) {
            const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
            if (m && m[2] === pidStr) ports.add(Number(m[1]));
          }
          data.listeningPorts = [...ports].sort((a, b) => a - b);
          if (data.listeningPorts.length) target.listeningPorts = data.listeningPorts;
        } catch (error) { report.diagnostics.push("netstat: " + errorMessage(error)); }
      }
      if (directMachO || directPe || options.sqlitePaths?.length || options.plistPaths?.length) {
        report.status = report.diagnostics.length ? "partial" : "ok";
      } else {
        report.status = "skipped";
        report.diagnostics.push("System metadata requires a macOS .app bundle or Windows .exe binary");
      }
      return report;
    }
    let sdefRaw: string | undefined;
    await Promise.all([
      (async () => {
        try { data.entitlements = await inspectAppEntitlements(target.appPath, ctx(options)); }
        catch (error) { report.diagnostics.push("Entitlements: " + errorMessage(error)); }
      })(),
      (async () => {
        try {
          const intents = await inspectAppIntents(target.appPath, deadline(ctx(options)));
          if (intents) {
            data.appIntents = intents;
            report.capabilities.push(...appIntentsCapabilities(intents, target.name));
          }
        } catch (error) { report.diagnostics.push("AppIntents: " + errorMessage(error)); }
      })(),
      (async () => {
        try {
          const clis = await discoverEmbeddedCliBinaries(target.appPath, deadline(ctx(options)));
          if (clis.length) data.embeddedCliBinaries = clis;
        } catch (error) { report.diagnostics.push("Embedded CLIs: " + errorMessage(error)); }
      })(),
      (async () => {
        const plist = join(target.appPath, "Contents", "Info.plist");
        try {
          const info = await readAppInfoPlist(plist, ctx(options));
          target.bundleId = text(info.CFBundleIdentifier);
          target.name = text(info.CFBundleDisplayName) ?? text(info.CFBundleName) ?? target.name;
          target.version = text(info.CFBundleShortVersionString) ?? text(info.CFBundleVersion);
          const executable = text(info.CFBundleExecutable);
          if (executable && basename(executable) === executable && ![".", ".."].includes(executable)) {
            const path = join(target.appPath, "Contents", "MacOS", executable);
            if (await realpath(path).catch(() => undefined) === path) target.executablePath = path;
            else report.diagnostics.push("Bundle executable is unavailable or a symbolic link");
          }
          data.schemes = bundleUrlSchemes(info);
          for (const scheme of data.schemes) {
            report.capabilities.push({
              id: "open-" + key(scheme), name: "Open " + scheme + " URL",
              description: "Open the declared " + scheme + " scheme using macOS Launch Services.",
              safetyLevel: "mutating", inputSchema: emptyInput,
              binding: { type: "exec", binary: "/usr/bin/open", argsTemplate: ["-g", "-a", target.appPath, scheme + "://"] },
              evidence: [evidence("L1-SYSTEM", plist, "CFBundleURLTypes:" + scheme, 1)],
            });
            report.capabilities.push({
              id: "open-" + key(scheme) + "-url", name: "Open " + scheme + " deep link",
              description: "Open a parameterized " + scheme + ":// deep link in " + target.name + ".",
              safetyLevel: "mutating",
              inputSchema: {
                type: "object",
                properties: {
                  url: {
                    type: "string", minLength: scheme.length + 3, maxLength: 4096,
                    pattern: "^" + escapeRegex(scheme) + "://[^\\u0000-\\u001f\\u007f]+$",
                    description: "Deep link beginning with " + scheme + "://",
                  },
                },
                required: ["url"], additionalProperties: false,
              },
              binding: { type: "exec", binary: "/usr/bin/open", argsTemplate: ["-g", "-a", target.appPath, "{{url}}"] },
              evidence: [evidence("L1-SYSTEM", plist, "CFBundleURLTypes:" + scheme, 1)],
            });
          }
          const extensions = bundleDocumentExtensions(info);
          if (extensions.length) {
            data.documentExtensions = extensions;
            report.capabilities.push({
              id: "open-document", name: "Open document in " + target.name,
              description: "Open a local file in " + target.name + " (declared extensions: " + extensions.slice(0, 12).join(", ") +
                (extensions.length > 12 ? ", ..." : "") + ").",
              safetyLevel: "mutating",
              inputSchema: {
                type: "object",
                properties: {
                  path: { type: "string", minLength: 1, maxLength: 4096, pattern: "^(?!-)[^\\u0000-\\u001f\\u007f]+$" },
                },
                required: ["path"], additionalProperties: false,
              },
              binding: { type: "exec", binary: "/usr/bin/open", argsTemplate: ["-a", target.appPath, "--", "{{path}}"] },
              evidence: [evidence("L1-SYSTEM", plist, "CFBundleDocumentTypes", 0.95)],
            });
          }
          report.capabilities.push({
            id: "app-activate", name: "Activate " + target.name,
            description: "Launch or bring " + target.name + " to the foreground via macOS Launch Services.",
            safetyLevel: "mutating", inputSchema: emptyInput,
            binding: { type: "exec", binary: "/usr/bin/open", argsTemplate: ["-a", target.appPath] },
            evidence: [evidence("L1-SYSTEM", plist, "Info.plist:CFBundleIdentifier", 1)],
          });
        } catch (error) { report.diagnostics.push("Info.plist: " + errorMessage(error)); }
      })(),
      (async () => {
        try {
          const sdef = await runFile("/usr/bin/sdef", [target.appPath], ctx(options));
          if (!sdef.ok || !sdef.rawText?.trim()) {
            report.diagnostics.push("SDEF unavailable" + (sdef.error ? ": " + sdef.error : ""));
            return;
          }
          sdefRaw = sdef.rawText;
        } catch (error) { report.diagnostics.push("SDEF: " + errorMessage(error)); }
      })(),
    ]);
    if (sdefRaw) {
      try {
        const dict = parseSdefDictionary(sdefRaw);
        data.scriptingCommands = dict.commands;
        if (dict.classes.length) data.scriptingClasses = dict.classes;
        if (dict.enumerations.length) data.scriptingEnumerations = dict.enumerations;
        const enumsByName = new Map(dict.enumerations.map(item => [item.name, item]));
        const caps = dict.commands.map(c => scriptCommandCapability(c, target.appPath, enumsByName)).filter(c => c !== undefined);
        if (caps.length < dict.commands.length) {
          report.diagnostics.push("SDEF commands with unsupported argument types were retained as evidence only");
        }
        report.capabilities.push(...caps);
        report.capabilities.push(...sdefObjectModelCapabilities(dict, target.appPath, target.bundleId));
      } catch (error) { report.diagnostics.push("SDEF: " + errorMessage(error)); }
    }
    if (options.autoDiscoverStorage && (target.bundleId || target.name)) {
      const discovered = await discoverSafeAppStorage(target.bundleId, target.name);
      const existingDb = new Set((data.sqliteDatabases ?? []).map(s => s.dbPath));
      for (const dbPath of discovered.sqlitePaths) {
        if (existingDb.has(dbPath)) continue;
        try {
          const schema = inspectSqliteDatabase(dbPath);
          (data.sqliteDatabases ??= []).push(schema);
          existingDb.add(dbPath);
          report.capabilities.push(...sqliteTableCapabilities(schema));
        } catch { /* Ignore locked or non-queryable app SQLite files during passive discovery. */ }
      }
      const existingPlist = new Set((data.plistFiles ?? []).map(p => p.plistPath));
      for (const plistPath of discovered.plistPaths) {
        if (existingPlist.has(plistPath)) continue;
        try {
          const schema = await inspectPlistFile(plistPath, ctx(options));
          (data.plistFiles ??= []).push(schema);
          existingPlist.add(plistPath);
          report.capabilities.push(...plistCapabilities(schema));
        } catch { /* Ignore unreadable user preference plists during passive discovery. */ }
      }
    }
    if (!target.pid && target.bundleId) {
      try {
        const running = await runAxProbe<RunningApp[]>("list-apps", [], ctx(options));
        target.pid = running.output?.find(app => app.bundleId === target.bundleId &&
          (!app.bundlePath || app.bundlePath === target.appPath))?.pid;
      } catch { /* L3 reports probe availability separately. */ }
    }
    if (target.pid) {
      try {
        const ports = await runFile("/usr/sbin/lsof", ["-Pan", "-p", String(target.pid), "-i"], ctx(options));
        const matches = [...(ports.rawText ?? "").matchAll(/:(\d+)\s+\(LISTEN\)/g)];
        data.listeningPorts = [...new Set(matches.map(m => Number(m[1])))].sort((a, b) => a - b);
        if (data.listeningPorts.length) target.listeningPorts = data.listeningPorts;
        if (!ports.ok && ports.exitCode !== 1) report.diagnostics.push("lsof: " + ports.error);
      } catch (error) { report.diagnostics.push("lsof: " + errorMessage(error)); }
    } else report.diagnostics.push("Listening ports not checked: no running PID identified");
    report.capabilities.sort((a, b) => a.id.localeCompare(b.id) || a.evidence[0].locator.localeCompare(b.evidence[0].locator));
    if (report.diagnostics.length) report.status = "partial";
    return report;
  }
}

const pressableAxRoles = new Set([
  "AXMenuItem", "AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXTab", "AXLink",
]);
const editableAxRoles = new Set(["AXTextField", "AXSearchField", "AXTextArea", "AXComboBox"]);
const readableAxRoles = new Set(["AXTextField", "AXSearchField", "AXTextArea", "AXStaticText", "AXSlider"]);

function menuBreadcrumb(selectorPath: string): string | undefined {
  const titles = [...selectorPath.matchAll(/AXMenu(?:Bar)?Item\[@(?:title|desc)='([^']+)'\]/g)].map(m => m[1]);
  return titles.length >= 2 ? "Menu: " + titles.join(" > ") : undefined;
}

const syntheticAppKitIdPattern = /^_NS:\d+$/;
export function axNodeCapabilities(node: AxNode, bundleId: string): Capability[] {
  const cleanIdent = node.identifier && !syntheticAppKitIdPattern.test(node.identifier) ? node.identifier : undefined;
  const name = node.title || cleanIdent || node.descriptionText;
  if (!name || !isValidAxSelector(node.selectorPath)) return [];
  if (node.selectorPath.includes("/AXMenuBar[") || node.selectorPath.includes("/AXMenuBar[@")) return [];
  const crumb = node.role === "AXMenuItem" ? menuBreadcrumb(node.selectorPath) : undefined;
  const create = (prefix: string, action: string, safetyLevel: Capability["safetyLevel"], inputSchema = emptyInput): Capability => ({
    id: prefix + key(name), name,
    description: crumb ? action + " on " + crumb + "." : action + " on the observed " + node.role + ".",
    safetyLevel, inputSchema,
    binding: { type: "os-ax", bundleId, selectorPath: node.selectorPath, action,
      ...(action === "AXSetValue" ? { valueParam: "value" } : {}) },
    evidence: [evidence("L3-UI-AX", bundleId, node.selectorPath, 0.75, "Observed element; UI state and selector may change")],
  });
  const caps: Capability[] = [];
  if ((node.title || node.identifier || node.descriptionText) && pressableAxRoles.has(node.role) && node.actions?.includes("AXPress")) {
    if (node.role === "AXButton" || node.role === "AXMenuItem") {
      if (node.title || node.identifier) caps.push(create("ax-", "AXPress", "destructive"));
      else if (node.descriptionText) caps.push(create("ax-", "AXPress", "destructive"));
    } else {
      caps.push(create("ax-", "AXPress", "destructive"));
    }
  }
  if (/secure[\s_-]*(?:text|field|entry)|pass[\s_-]*(?:word|code)/i.test(
    [node.role, node.subrole, node.descriptionText, node.title, node.identifier].join(" "))) return caps;
  if (editableAxRoles.has(node.role)) caps.push(create("ax-set-", "AXSetValue", "mutating", {
    type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false,
  }));
  if ((node.identifier || node.title) && readableAxRoles.has(node.role)) caps.push(create("ax-read-", "AXReadValue", "read-only"));
  return caps;
}

const axSelectorInputPattern = "^AXApplication(?:/AX[A-Za-z0-9_]+(?:\\[[0-9]+\\]|\\[@(?:id|title|desc)='[^/'\\r\\n\\0]+'\\])?)*$";

export function genericAxCapabilities(bundleId: string): Capability[] {
  const ev = [evidence("L3-UI-AX", bundleId, "AXApplication", 0.85, "Live Accessibility native control; requires macOS Accessibility permission and running app")];
  return [
    {
      id: "ax-snapshot-ui", name: "Snapshot live UI elements",
      description: "Read the current visible interactive Accessibility elements and selectors of the running application (excludes secure password fields).",
      safetyLevel: "read-only", inputSchema: emptyInput,
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "AXSnapshot" },
      evidence: ev,
    },
    {
      id: "ax-find-ui", name: "Find live UI elements",
      description: "Search current visible Accessibility controls by role, title, description, or identifier substring.",
      safetyLevel: "read-only",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string", minLength: 1, maxLength: 160 } },
        required: ["query"], additionalProperties: false,
      },
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "AXFind", valueParam: "query" },
      evidence: ev,
    },
    {
      id: "ax-read-window-text", name: "Read visible window text",
      description: "Read visible text content from the focused or main window of the running application (excludes secure password fields).",
      safetyLevel: "read-only", inputSchema: emptyInput,
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "AXReadWindowText" },
      evidence: ev,
    },
    {
      id: "ax-menu-click", name: "Click macOS menu bar item",
      description: "Invoke any native menu bar command by breadcrumb path such as 'File > New' or 'View > Reload'.",
      safetyLevel: "mutating",
      inputSchema: {
        type: "object",
        properties: {
          menuPath: { type: "string", minLength: 3, maxLength: 256, pattern: "^[^\\r\\n\\0>]+\\s*>\\s*[^\\r\\n\\0]+$",
            description: "Menu breadcrumb separated by '>' (e.g. 'File > New')" },
        },
        required: ["menuPath"], additionalProperties: false,
      },
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "AXMenuClick", valueParam: "menuPath" },
      evidence: ev,
    },
    {
      id: "ax-click-element", name: "Click UI element by selector",
      description: "Click a UI element discovered via ax-snapshot-ui or ax-find-ui (uses AXPress with native CGEvent coordinate fallback).",
      safetyLevel: "mutating",
      inputSchema: {
        type: "object",
        properties: {
          selector: { type: "string", minLength: 13, maxLength: 512, pattern: axSelectorInputPattern,
            description: "AX selectorPath returned by ax-snapshot-ui or ax-find-ui" },
        },
        required: ["selector"], additionalProperties: false,
      },
      binding: { type: "os-ax", bundleId, selectorPath: "{{selector}}", action: "AXClick" },
      evidence: ev,
    },
    {
      id: "ax-type-text", name: "Focus and type text into UI element",
      description: "Focus a non-secure UI input element by selector and type Unicode text natively via OS keyboard events.",
      safetyLevel: "mutating",
      inputSchema: {
        type: "object",
        properties: {
          selector: { type: "string", minLength: 13, maxLength: 512, pattern: axSelectorInputPattern },
          text: { type: "string", minLength: 1, maxLength: 4096 },
        },
        required: ["selector", "text"], additionalProperties: false,
      },
      binding: { type: "os-ax", bundleId, selectorPath: "{{selector}}", action: "AXTypeText", valueParam: "text" },
      evidence: ev,
    },
    {
      id: "ax-key-combo", name: "Send keyboard shortcut to app",
      description: "Send a native keyboard shortcut (e.g. 'cmd+n', 'cmd+f', 'return', 'escape') directly to the running application.",
      safetyLevel: "mutating",
      inputSchema: {
        type: "object",
        properties: {
          combo: { type: "string", minLength: 1, maxLength: 64, pattern: "^(?:(?:cmd|command|meta|shift|alt|opt|option|ctrl|control)\\+)*[a-z0-9]+$",
            description: "Shortcut such as 'cmd+n', 'cmd+shift+p', 'return', 'escape'" },
        },
        required: ["combo"], additionalProperties: false,
      },
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "AXKeyCombo", valueParam: "combo" },
      evidence: ev,
    },
    {
      id: "ax-click-by-text", name: "Click UI button or control by text",
      description: "Find and click a visible button, link, tab, or control by its visible title, label, or identifier — no selector required.",
      safetyLevel: "mutating",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 160, description: "Visible button title, label, or identifier" },
        },
        required: ["query"], additionalProperties: false,
      },
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "AXClickText", queryParam: "query" },
      evidence: ev,
    },
    {
      id: "ax-fill-field", name: "Fill text field by label or identifier",
      description: "Find an editable non-secure field by its label, title, or identifier and set/type text natively (strictly blocks password fields).",
      safetyLevel: "mutating",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 160, description: "Field title, label, or identifier" },
          text: { type: "string", minLength: 1, maxLength: 4096, description: "Text to enter into the field" },
        },
        required: ["query", "text"], additionalProperties: false,
      },
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "AXFillField", queryParam: "query", valueParam: "text" },
      evidence: ev,
    },
    {
      id: "ax-wait-for", name: "Wait for UI element or window text",
      description: "Wait deterministically until a matching UI element or visible window text appears in the running application.",
      safetyLevel: "read-only",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 160, description: "Substring of element label or visible window text to wait for" },
          timeoutMs: { type: "integer", minimum: 100, maximum: 30_000, default: 5000, description: "Maximum wait time in milliseconds" },
        },
        required: ["query"], additionalProperties: false,
      },
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "AXWaitFor", queryParam: "query", timeoutParam: "timeoutMs" },
      evidence: ev,
    },
    {
      id: "ax-window-action", name: "Control application windows",
      description: "List, focus, raise, minimize, or close windows of the running application natively.",
      safetyLevel: "mutating",
      inputSchema: {
        type: "object",
        properties: {
          operation: { type: "string", enum: ["list", "focus", "raise", "minimize", "close"], description: "Window operation" },
        },
        required: ["operation"], additionalProperties: false,
      },
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "AXWindowAction", valueParam: "operation" },
      evidence: ev,
    },
    {
      id: "ocr-read-window", name: "OCR read visible window text & coordinates",
      description: "Capture the running app window and extract all visible Chinese/English text and screen click coordinates via Apple Vision OCR (works on Flutter/Qt/CEF/Canvas/Metal windows without AX trees).",
      safetyLevel: "read-only",
      inputSchema: {
        type: "object",
        properties: {
          lang: { type: "string", minLength: 2, maxLength: 64, default: "zh-Hans,zh-Hant,en-US", description: "Recognition languages" },
        },
        additionalProperties: false,
      },
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "OCRReadWindow", langParam: "lang" },
      evidence: ev,
    },
    {
      id: "ocr-click-text", name: "OCR visual click text on window",
      description: "Locate visible text on the app window via Apple Vision OCR and click its center coordinates natively (universal fallback for custom-rendered Canvas/Qt/Flutter buttons; blocks password fields).",
      safetyLevel: "mutating",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 160, description: "Visible text on the window to click" },
          lang: { type: "string", minLength: 2, maxLength: 64, default: "zh-Hans,zh-Hant,en-US" },
        },
        required: ["query"], additionalProperties: false,
      },
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "OCRClickText", queryParam: "query", langParam: "lang" },
      evidence: ev,
    },
    {
      id: "ocr-fill-text", name: "OCR visual click label and type text",
      description: "Locate a visible input label/placeholder via Apple Vision OCR, click it, verify focus is not a secure password field, and type Unicode text natively.",
      safetyLevel: "mutating",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 160, description: "Visible field placeholder or label text" },
          text: { type: "string", minLength: 1, maxLength: 4096, description: "Text to type" },
          lang: { type: "string", minLength: 2, maxLength: 64, default: "zh-Hans,zh-Hant,en-US" },
        },
        required: ["query", "text"], additionalProperties: false,
      },
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "OCRFillText", queryParam: "query", valueParam: "text", langParam: "lang" },
      evidence: ev,
    },
  ];
}

const skipMenuNoise = /(?:^|\s*>\s*)(?:Services|服务)(?:\s*>|$)|(?:^|\s*>\s*)(?:Hide\s+Others|Show\s+All|Bring\s+All\s+to\s+Front|Start\s+Dictation(?:\.{3}|…)?|Emoji\s*&\s*Symbols|隐藏其他|全部显示|前置全部窗口|开始听写(?:\.{3}|…)?|表情与符号|自动填充)$/i;
const destructiveMenuPattern = /(?:^|[\s>])(quit|delete|remove|erase|clear|reset|empty|uninstall|destroy|terminate)\b/i;

export function menuCapabilitiesFromDump(bundleId: string, items: readonly AxMenuEntry[]): Capability[] {
  const caps: Capability[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (caps.length >= 80) break;
    if (!item.path || !item.path.includes(">") || skipMenuNoise.test(item.path)) continue;
    const id = "menu-" + key(item.path.replace(/\s*>\s*/g, "-").toLowerCase());
    if (seen.has(id)) continue;
    seen.add(id);
    const safetyLevel: Capability["safetyLevel"] = destructiveMenuPattern.test(item.path) ? "destructive" : "mutating";
    caps.push({
      id,
      name: "Menu: " + item.path + (item.shortcut ? " (" + item.shortcut + ")" : ""),
      description: "Invoke native macOS menu command '" + item.path + "'" +
        (item.shortcut ? " (shortcut: " + item.shortcut + ")" : "") + ".",
      safetyLevel,
      inputSchema: emptyInput,
      binding: { type: "os-ax", bundleId, selectorPath: "AXApplication", action: "AXMenuClick", staticValue: item.path },
      evidence: [evidence("L3-UI-AX", bundleId, "AXMenuBar:" + item.path, 0.92,
        item.shortcut ? "Observed live macOS menu command (" + item.shortcut + ")" : "Observed live macOS menu command")],
    });
  }
  return caps;
}

export class L3AxProbe {
  async run(target: AppTarget, options: DeconstructOptions): Promise<ProbeReport<{ trusted?: boolean; pid?: number; nodes: number; menus?: AxMenuEntry[] }>> {
    const data: { trusted?: boolean; pid?: number; nodes: number; menus?: AxMenuEntry[] } = { nodes: 0 };
    const report: ProbeReport<typeof data> = { layer: "L3-UI-AX", status: "skipped", data, diagnostics: [], capabilities: [] };
    if (process.platform !== "darwin" && process.platform !== "win32") {
      report.diagnostics.push("Live OS UI automation requires macOS Accessibility or Windows UIAutomation");
      return report;
    }
    if (process.platform === "darwin" && target.executablePath && await isPeFile(target.executablePath).catch(() => false)) {
      report.diagnostics.push("Windows PE target inspected statically on macOS; run on Windows for live UIAutomation probing");
      return report;
    }
    if (!target.bundleId) { report.diagnostics.push("No application bundle ID"); return report; }
    try {
      const permission = await runAxProbe<{ trusted: boolean }>("check-permission", [], ctx(options));
      if (!permission.ok || typeof permission.output?.trusted !== "boolean") throw new Error(permission.error ?? "Invalid AX permission data");
      data.trusted = permission.output.trusted;
      const running = await runAxProbe<RunningApp[]>("list-apps", [], ctx(options));
      if (!running.ok || !Array.isArray(running.output)) throw new Error(running.error ?? "Invalid running app list");
      const matches = running.output.filter(app => app.bundleId === target.bundleId);
      data.pid = matches.length === 1 && (!matches[0].bundlePath || matches[0].bundlePath === target.appPath)
        ? matches[0].pid : undefined;
      if (!data.trusted) {
        report.status = "permission-denied";
        report.diagnostics.push("macOS Accessibility permission is not granted; no UI access attempted");
      } else if (!data.pid) {
        report.status = matches.length > 1 ? "partial" : "not-running";
        report.diagnostics.push(matches.length > 1 ? "Multiple running instances share the bundle ID" : "Target application is not running");
      } else {
        const result = await runAxProbe<AxNode>("dump", ["--bundle-id", target.bundleId,
          "--max-depth", String(options.axMaxDepth ?? 8), "--max-nodes", String(options.axMaxNodes ?? 600)], ctx(options));
        if (!result.ok || !result.output) {
          report.status = result.error?.includes("APP_NOT_RUNNING") ? "not-running" :
            result.error?.includes("AX_PERMISSION_DENIED") ? "permission-denied" : "error";
          report.diagnostics.push(result.error ?? "AX tree was empty");
          return report;
        }
        const queue: AxNode[] = [result.output];
        for (let i = 0; i < queue.length; i++) {
          const node = queue[i];
          queue.push(...node.children);
          const available = 120 - report.capabilities.length;
          if (available > 0) report.capabilities.push(...axNodeCapabilities(node, target.bundleId).slice(0, available));
        }
        if (options.includeMenuCapabilities) {
          const menuDump = await runAxProbe<AxMenuDump>("dump-menus", ["--bundle-id", target.bundleId, "--max-items", "120"], ctx(options))
            .catch(() => ({ ok: false as const, output: null }));
          if (menuDump.ok && menuDump.output && Array.isArray(menuDump.output.items) && menuDump.output.items.length) {
            data.menus = menuDump.output.items;
            report.capabilities.push(...menuCapabilitiesFromDump(target.bundleId, menuDump.output.items));
          }
        }
        if (options.includeGenericAxTools) {
          report.capabilities.unshift(...genericAxCapabilities(target.bundleId));
        }
        data.nodes = queue.length;
        report.status = queue.length >= (options.axMaxNodes ?? 600) ? "partial" : "ok";
        if (report.status === "partial") report.diagnostics.push("AX node budget reached");
      }
    } catch (error) { report.status = "error"; report.diagnostics.push(errorMessage(error)); }
    return report;
  }
}

const frameworkPatterns = {
  Electron: /Electron Framework|libelectron/i, Qt: /(?:^|\/)Qt(?:Core|Gui|Widgets|WebEngine|Quick)/im,
  Flutter: /Flutter(?:MacOS)?\.framework/i, CEF: /Chromium Embedded Framework|libcef/i,
  SwiftUI: /SwiftUI\.framework/i, AppKit: /AppKit\.framework/i, WebKit: /WebKit\.framework/i,
};
const peFrameworkPatterns: Record<string, RegExp> = {
  Electron: /ffmpeg\.dll|node\.dll|electron/i,
  Qt: /^Qt[56]?(?:Core|Gui|Widgets|Qml|WebEngine)/i,
  Flutter: /^flutter_windows\.dll$/i,
  CEF: /^libcef\.dll$/i,
  WebView2: /^WebView2Loader\.dll$/i,
  Win32: /^(?:USER32|GDI32|COMCTL32|SHELL32)\.dll$/i,
};
const nativeBinaryFallback = "rz-bin/rabin2 not installed; using native Apple Mach-O objdump/nm/otool analyzer";
export interface BinaryData {
  frameworks: string[]; libraries: string[]; exportedSymbols: string[]; plugins: Record<string, unknown>;
  helperBinaries: string[]; automationHints: string[]; evidence: Evidence[];
  objc?: ObjCMetadata; binaryInfo?: BinaryFormatInfo; peInfo?: PeBinaryInfo;
}
export class L4BinaryProbe {
  async run(target: AppTarget, options: DeconstructOptions): Promise<ProbeReport<BinaryData>> {
    const data: BinaryData = { frameworks: [], libraries: [], exportedSymbols: [], plugins: Object.create(null),
      helperBinaries: [], automationHints: [], evidence: [] };
    const report: ProbeReport<typeof data> = { layer: "L4-BINARY", status: "ok", data, diagnostics: [], capabilities: [] };
    try {
      data.helperBinaries = await listEmbeddedHelperBinaries(target.appPath, target.executablePath, deadline(ctx(options)));
      data.evidence.push(...data.helperBinaries.map(path => evidence("L4-BINARY", path, "mach-o:embedded-helper", 0.95)));
    } catch (error) {
      options.signal?.throwIfAborted();
      report.diagnostics.push("Helper binaries: " + errorMessage(error));
    }
    if (!target.executablePath && !options.l4Plugins?.length && !data.helperBinaries.length) {
      report.status = "skipped"; report.diagnostics.push("No Mach-O executable identified"); return report;
    }
    if (target.executablePath) {
      try {
        data.automationHints = await inspectAutomationHints(target.executablePath, deadline(ctx(options)));
        data.evidence.push(...data.automationHints.map(flag => evidence("L4-BINARY", target.executablePath!,
          "static-flag:" + flag, 0.65, "First 32 MiB of Mach-O; static flag string, not verified runtime support")));
      } catch (error) {
        options.signal?.throwIfAborted();
        report.diagnostics.push("Automation strings: " + errorMessage(error));
      }
    }
    const isPeTarget = target.executablePath ? await isPeFile(target.executablePath).catch(() => false) : false;
    if (target.executablePath && isPeTarget) {
      try {
        const peInfo = await inspectPeBinary(target.executablePath);
        data.peInfo = peInfo;
        data.libraries = peInfo.importedDlls;
        data.evidence.push(peInfo.evidence);
        const detected = new Set<string>();
        if (peInfo.isDotNet) detected.add(".NET");
        for (const [fw, pattern] of Object.entries(peFrameworkPatterns)) {
          if (peInfo.importedDlls.some(dll => pattern.test(dll))) detected.add(fw);
        }
        data.frameworks = [...detected];
        report.capabilities.push({
          id: "inspect-pe-binary",
          name: "Inspect PE binary metadata (" + target.name + ")",
          description: `Read static Windows PE/COFF architecture (${peInfo.machine}), subsystem (${peInfo.subsystem}), sections, and imported DLLs.`,
          safetyLevel: "read-only",
          inputSchema: emptyInput,
          binding: {
            type: "l4-hook",
            pluginId: "pe-inspector",
            symbolOrOffset: "PE_HEADER",
            signature: { executablePath: target.executablePath },
          },
          evidence: [peInfo.evidence],
        });
      } catch (error) {
        report.diagnostics.push("PE binary analysis: " + errorMessage(error));
      }
    } else if (target.executablePath && process.platform === "darwin") {
      const executable = target.executablePath;
      const [links, symbols] = await Promise.all([
        runFile("/usr/bin/otool", ["-L", executable], ctx(options)),
        runFile("/usr/bin/nm", ["-gU", "-j", executable], ctx(options)),
      ]);
      if (links.ok) {
        data.libraries = (links.rawText ?? "").split("\n").map(line => /^\s+(.+?)\s+\(compatibility version/.exec(line)?.[1])
          .filter((line): line is string => Boolean(line)).slice(0, 500);
        data.frameworks = Object.entries(frameworkPatterns).filter(([, pattern]) => pattern.test(data.libraries.join("\n"))).map(([name]) => name);
      } else report.diagnostics.push("otool: " + links.error);
      const names = (symbols.rawText ?? "").split("\n").map(line => line.trim()).filter(line => line.length && !line.endsWith(":"));
      if (symbols.ok) data.exportedSymbols = names.slice(0, 100);
      else report.diagnostics.push("nm: " + symbols.error);
      await Promise.all([
        (async () => {
          if (!symbols.ok) return;
          try { data.objc = await inspectObjCMetadata(executable, names, ctx(options)); }
          catch (error) { report.diagnostics.push("Objective-C metadata: " + errorMessage(error)); }
        })(),
        (async () => {
          try {
            data.binaryInfo = await inspectOptionalBinaryFormat(executable, ctx(options));
            if (!data.binaryInfo) report.diagnostics.push(nativeBinaryFallback);
          } catch (error) { report.diagnostics.push("Binary format: " + errorMessage(error)); }
        })(),
      ]);
    }
    for (const plugin of options.l4Plugins ?? []) {
      if (Object.hasOwn(data.plugins, plugin.id)) { report.diagnostics.push("Duplicate L4 plugin: " + plugin.id); continue; }
      try {
        const signal = deadline(ctx(options));
        signal.throwIfAborted();
        const result = await untilAborted(plugin.probe(target, { signal }), signal);
        data.plugins[plugin.id] = result.data ?? null;
        report.capabilities.push(...(result.capabilities ?? []));
      } catch (error) { report.diagnostics.push(plugin.id + ": " + errorMessage(error)); }
    }
    if (report.diagnostics.some(message => message !== nativeBinaryFallback)) report.status = "partial";
    return report;
  }
}
