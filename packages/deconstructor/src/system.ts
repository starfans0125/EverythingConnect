import { basename, join, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { capabilityId, emptyInput, errorMessage, type Capability, type Evidence, type JsonSchema } from "@everything-connect/ir";
import { deadline, inspectPlistFile, inspectSqliteDatabase, isValidAxSelector, plistCapabilities, PlistDriver, quoteAppleScript,
  runAxProbe, runFile, sqliteTableCapabilities, untilAborted,
  type AxNode, type DriverExecutionContext, type PlistSchemaReport, type RunningApp, type SqliteSchemaReport } from "@everything-connect/drivers";
import { evidence, type AppTarget, type DeconstructOptions, type ProbeReport } from "./model.js";
import { inspectAppEntitlements, type AppEntitlements } from "./entitlements.js";
import { inspectAutomationHints, inspectObjCMetadata, inspectOptionalBinaryFormat, listEmbeddedHelperBinaries,
  type BinaryFormatInfo, type ObjCMetadata } from "./binary.js";

type Obj = Record<string, unknown>;
const asObj = (value: unknown): Obj => value && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
const list = (value: unknown): unknown[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
const text = (value: unknown): string | undefined => typeof value === "string" && value.length ? value : undefined;
const termPattern = /^[A-Za-z][A-Za-z0-9_]*(?: [A-Za-z][A-Za-z0-9_]*)*$/;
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

export interface ScriptParameter { name?: string; code?: string; type?: string; list: boolean; optional: boolean; direct: boolean }
export interface ScriptCommand { suite: string; suiteCode?: string; name: string; code?: string; description: string; parameters: ScriptParameter[] }

export function parseSdef(xml: string): ScriptCommand[] {
  const valid = XMLValidator.validate(xml);
  if (valid !== true) throw new Error("Invalid SDEF XML: " + valid.err.msg);
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@", processEntities: false, parseTagValue: false });
  const dictionary = asObj(asObj(parser.parse(xml)).dictionary);
  return list(dictionary.suite).flatMap(item => {
    const suite = asObj(item);
    return list(suite.command).flatMap(cmd => {
      const command = asObj(cmd), name = text(command["@name"]);
      if (!name) return [];
      const parameters = ["direct-parameter", "parameter"].flatMap(kind => list(command[kind]).map(p => {
        const parameter = asObj(p), nested = list(parameter.type);
        const typeNode = asObj(nested[0]);
        return { name: text(parameter["@name"]), code: text(parameter["@code"]),
          type: text(parameter["@type"]) ?? (nested.length === 1 ? text(typeNode["@type"]) : undefined),
          list: parameter["@list"] === "yes" || typeNode["@list"] === "yes",
          optional: parameter["@optional"] === "yes", direct: kind === "direct-parameter" };
      }));
      return [{ suite: text(suite["@name"]) ?? "Unnamed suite", suiteCode: text(suite["@code"]),
        name, code: text(command["@code"]), description: text(command["@description"]) ?? "", parameters }];
    });
  });
}

function scriptCapability(command: ScriptCommand, appPath: string): Capability | undefined {
  if (!termPattern.test(command.name)) return;
  const mapping = [];
  const properties: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
  const required: string[] = [];
  for (const parameter of command.parameters) {
    const term = parameter.name;
    if (!parameter.direct && (!term || !termPattern.test(term))) return;
    const type = ({ text: "string", string: "string", integer: "integer", real: "number",
      number: "number", boolean: "boolean" } as Record<string, string>)[parameter.type ?? ""];
    if (!type) return;
    const id = parameter.direct ? "direct" : key(term!);
    if (Object.hasOwn(properties, id)) return;
    properties[id] = parameter.list ? { type: "array", items: { type } } : { type };
    if (!parameter.optional) required.push(id);
    mapping.push(parameter.direct ? { key: id } : { key: id, term: term! });
  }
  return {
    id: "script-" + key(command.name), name: command.name, description: command.description,
    safetyLevel: "destructive", inputSchema: { type: "object", properties, required, additionalProperties: false,
      "x-ec-sdef": mapping },
    binding: { type: "applescript", language: "applescript", scriptTemplate:
      "tell application " + quoteAppleScript(appPath) + "\n  " + command.name + " {{...sdef}}\nend tell" },
    evidence: [evidence("L1-SYSTEM", appPath, "sdef:" + command.suite + "/" + command.name + (command.code ? ":" + command.code : ""),
      0.85, "Declared scripting command; execution has not been verified")],
  };
}

export interface SystemData {
  schemes: string[]; scriptingCommands: ScriptCommand[]; listeningPorts: number[];
  entitlements?: AppEntitlements; sqliteDatabases?: SqliteSchemaReport[];
  plistFiles?: PlistSchemaReport[];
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
      const directMachO = process.platform === "darwin" && target.executablePath === target.appPath;
      if (directMachO) {
        try { data.entitlements = await inspectAppEntitlements(target.appPath, ctx(options)); }
        catch (error) { report.diagnostics.push("Entitlements: " + errorMessage(error)); }
      }
      if (directMachO || options.sqlitePaths?.length || options.plistPaths?.length) report.status = report.diagnostics.length ? "partial" : "ok";
      else {
        report.status = "skipped";
        report.diagnostics.push("System metadata requires a macOS .app bundle");
      }
      return report;
    }
    await Promise.all([
      (async () => {
        try { data.entitlements = await inspectAppEntitlements(target.appPath, ctx(options)); }
        catch (error) { report.diagnostics.push("Entitlements: " + errorMessage(error)); }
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
          for (const scheme of data.schemes) report.capabilities.push({
            id: "open-" + key(scheme), name: "Open " + scheme + " URL",
            description: "Open the declared " + scheme + " scheme using macOS Launch Services.",
            safetyLevel: "mutating", inputSchema: emptyInput,
            binding: { type: "exec", binary: "/usr/bin/open", argsTemplate: ["-g", "-a", target.appPath, scheme + "://"] },
            evidence: [evidence("L1-SYSTEM", plist, "CFBundleURLTypes:" + scheme, 1)],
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
          data.scriptingCommands = parseSdef(sdef.rawText);
          const caps = data.scriptingCommands.map(c => scriptCapability(c, target.appPath)).filter(c => c !== undefined);
          if (caps.length < data.scriptingCommands.length) {
            report.diagnostics.push("SDEF commands with unsupported argument types were retained as evidence only");
          }
          report.capabilities.push(...caps);
        } catch (error) { report.diagnostics.push("SDEF: " + errorMessage(error)); }
      })(),
    ]);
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
        if (!ports.ok && ports.exitCode !== 1) report.diagnostics.push("lsof: " + ports.error);
      } catch (error) { report.diagnostics.push("lsof: " + errorMessage(error)); }
    } else report.diagnostics.push("Listening ports not checked: no running PID identified");
    report.capabilities.sort((a, b) => a.id.localeCompare(b.id) || a.evidence[0].locator.localeCompare(b.evidence[0].locator));
    if (report.diagnostics.length) report.status = "partial";
    return report;
  }
}

const editableAxRoles = new Set(["AXTextField", "AXSearchField", "AXTextArea", "AXComboBox"]);
const readableAxRoles = new Set(["AXTextField", "AXSearchField", "AXTextArea", "AXStaticText"]);
export function axNodeCapabilities(node: AxNode, bundleId: string): Capability[] {
  const name = node.title || node.identifier || node.descriptionText;
  if (!name || !isValidAxSelector(node.selectorPath)) return [];
  const create = (prefix: string, action: string, safetyLevel: Capability["safetyLevel"], inputSchema = emptyInput): Capability => ({
    id: prefix + key(name), name, description: action + " on the observed " + node.role + ".",
    safetyLevel, inputSchema,
    binding: { type: "os-ax", bundleId, selectorPath: node.selectorPath, action,
      ...(action === "AXSetValue" ? { valueParam: "value" } : {}) },
    evidence: [evidence("L3-UI-AX", bundleId, node.selectorPath, 0.75, "Observed element; UI state and selector may change")],
  });
  const caps: Capability[] = [];
  if ((node.title || node.identifier) && ["AXMenuItem", "AXButton"].includes(node.role) && node.actions?.includes("AXPress")) {
    caps.push(create("ax-", "AXPress", "destructive"));
  }
  if (/secure[\s_-]*(?:text|field|entry)|pass[\s_-]*(?:word|code)/i.test(
    [node.role, node.subrole, node.descriptionText, node.title, node.identifier].join(" "))) return caps;
  if (editableAxRoles.has(node.role)) caps.push(create("ax-set-", "AXSetValue", "mutating", {
    type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false,
  }));
  if ((node.identifier || node.title) && readableAxRoles.has(node.role)) caps.push(create("ax-read-", "AXReadValue", "read-only"));
  return caps;
}

export class L3AxProbe {
  async run(target: AppTarget, options: DeconstructOptions): Promise<ProbeReport<{ trusted?: boolean; pid?: number; nodes: number }>> {
    const data: { trusted?: boolean; pid?: number; nodes: number } = { nodes: 0 };
    const report: ProbeReport<typeof data> = { layer: "L3-UI-AX", status: "skipped", data, diagnostics: [], capabilities: [] };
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
const nativeBinaryFallback = "rz-bin/rabin2 not installed; using native Apple Mach-O objdump/nm/otool analyzer";
export interface BinaryData {
  frameworks: string[]; libraries: string[]; exportedSymbols: string[]; plugins: Record<string, unknown>;
  helperBinaries: string[]; automationHints: string[]; evidence: Evidence[];
  objc?: ObjCMetadata; binaryInfo?: BinaryFormatInfo;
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
    if (target.executablePath && process.platform === "darwin") {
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
