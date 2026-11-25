import { constants } from "node:fs";
import { access, lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, delimiter, extname, isAbsolute, join, resolve } from "node:path";
import { inspectPlistFile, inspectPlistKeys, isMachOFile, isValidAxSelector, openSqlite, resolveAxProbe, resolveVisionOcr,
  runFile, verifySqliteBindingSql } from "@everything-connect/drivers";
import { errorMessage, type ConnectPackage, type Evidence } from "@everything-connect/ir";
import { inspectAutomationHints } from "./binary.js";
import { inspectAsarMembers } from "./electron.js";
import { bundleDocumentExtensions, bundleUrlSchemes, parseSdefDictionary, readAppInfoPlist } from "./system.js";

export type PackageHealthStatus = "healthy" | "degraded" | "broken";
export interface PackageHealthCheck { target: string; ok: boolean; message: string }
export interface CapabilityHealth {
  capabilityId: string;
  status: PackageHealthStatus;
  checks: PackageHealthCheck[];
}
export interface PackageHealthReport {
  packageId: string;
  status: PackageHealthStatus;
  checkedAt: string;
  summary: Record<PackageHealthStatus, number>;
  capabilities: CapabilityHealth[];
}
export interface PackageHealthOptions {
  cwd?: string;
  axProbeBinaryPath?: string;
  visionOcrBinaryPath?: string;
  packages?: readonly ConnectPackage[];
}

const rank = { healthy: 0, degraded: 1, broken: 2 } as const;
const staticTools = { timeoutMs: 5000, maxBuffer: 4 * 1024 * 1024 };
const optionalStat = (path: string) => lstat(path).catch(error => {
  if (error.code === "ENOENT") return undefined;
  throw error;
});
async function readSdef(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const limit = 2 * 1024 * 1024;
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new Error("SDEF is not a regular file or exceeds the read limit");
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== info.size) throw new Error("SDEF changed while being read");
    return parseSdefDictionary(buffer.toString("utf8", 0, length));
  } finally { await file.close(); }
}

export function verifyPackageHealth(pkg: ConnectPackage, options?: PackageHealthOptions): Promise<PackageHealthReport> {
  return verifyPackageHealthWithPolicy(pkg, options);
}

export async function verifyPackageHealthWithPolicy(pkg: ConnectPackage, options: PackageHealthOptions = {},
  allowPath?: (path: string) => Promise<string>): Promise<PackageHealthReport> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const checked = (path: string) => (allowPath ?? realpath)(resolve(cwd, path));
  const cached = <T>(check: (path: string) => Promise<T>) => {
    const results = new Map<string, Promise<T>>();
    return (path: string) => {
      let result = results.get(path);
      if (!result) { result = check(path); results.set(path, result); }
      return result;
    };
  };
  const plist = cached(async path => readAppInfoPlist(await checked(path), staticTools));
  const schemaPlistPath = async (path: string) => {
    const expected = resolve(cwd, path);
    if (await checked(path) !== expected) throw new Error("Symbolic plist paths are not allowed");
    return expected;
  };
  const schemaPlist = cached(async path => inspectPlistFile(await schemaPlistPath(path), staticTools));
  const schemaKeys = cached(async path => inspectPlistKeys(await schemaPlistPath(path), staticTools));
  const schemaKey = async (path: string, key: string) => {
    if (!(await schemaKeys(path))(key)) throw new Error("Plist key is no longer present: " + key);
    return "Plist key remains present";
  };
  const archive = cached(async path => inspectAsarMembers(await checked(path)));
  const exports = cached(async path => {
    const executable = await checked(path);
    if (!await isMachOFile(executable)) throw new Error("Evidence source is no longer a Mach-O file");
    const result = await runFile("/usr/bin/nm", ["-U", "-j", executable], staticTools);
    if (!result.ok) throw new Error(result.error ?? "Unable to inspect Mach-O symbols");
    return new Set((result.rawText ?? "").split(/\r?\n/).map(line => line.trim()));
  });
  const flags = cached(async path => inspectAutomationHints(await checked(path), AbortSignal.timeout(5000)));
  const sdef = cached(async path => {
    if (extname(path).toLowerCase() === ".sdef") return readSdef(await checked(path));
    const bundle = await checked(path);
    const resources = join(bundle, "Contents", "Resources");
    const info = await plist(join(bundle, "Contents", "Info.plist"));
    const name = info.OSAScriptingDefinition;
    if (typeof name === "string") {
      if (name !== basename(name) || extname(name).toLowerCase() !== ".sdef") throw new Error("Invalid declared SDEF filename");
      return readSdef(await checked(join(resources, name)));
    }
    const actual = await checked(resources);
    const entries = (await readdir(actual, { withFileTypes: true })).filter(entry => entry.isFile() && /\.sdef$/i.test(entry.name));
    if (entries.length !== 1) throw new Error("No unambiguous SDEF found in the bundle");
    return readSdef(await checked(join(actual, entries[0].name)));
  });

  const dbFile = async (path: string) => {
    const file = await checked(path);
    if (!(await stat(file)).isFile()) throw new Error("SQLite database is not a regular file");
    if (allowPath) for (const suffix of ["-wal", "-shm", "-journal"]) {
      const sidecar = file + suffix;
      const info = await optionalStat(sidecar);
      if (info && (!info.isFile() || await checked(sidecar) !== sidecar)) throw new Error("Unsafe SQLite sidecar");
    }
    return file;
  };
  const exec = async (binary: string, workDir: string, searchPath?: string) => {
    const dir = resolve(cwd, workDir);
    const baseCandidates = binary.includes("/") || binary.includes("\\") || isAbsolute(binary)
      ? [resolve(dir, binary)]
      : (searchPath ?? process.env.PATH ?? "/usr/bin:/bin").split(delimiter).filter(Boolean).map(entry => resolve(dir, entry, binary));
    const winExts = process.platform === "win32" && !extname(binary)
      ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD;.PS1").split(";").filter(Boolean)
      : [""];
    const candidates = baseCandidates.flatMap(base => winExts.map(ext => ext && !base.toLowerCase().endsWith(ext.toLowerCase()) ? base + ext : base));
    for (const path of candidates) {
      try {
        const actual = await checked(path);
        if ((await stat(actual)).isFile()) {
          await access(actual, process.platform === "win32" ? constants.R_OK : constants.X_OK);
          return "Executable is available";
        }
      } catch (error) {
        if (candidates.length === 1) throw error;
      }
    }
    throw new Error("Executable was not found on the permitted PATH or is not executable");
  };

  async function check(report: CapabilityHealth, target: string, failure: PackageHealthStatus, job: () => Promise<string>) {
    try { report.checks.push({ target, ok: true, message: await job() }); }
    catch (error) {
      report.checks.push({ target, ok: false, message: errorMessage(error) });
      if (rank[failure] > rank[report.status]) report.status = failure;
    }
  }

  function evidenceCheck(item: Evidence): (() => Promise<string>) | undefined {
    const { source, locator, layer } = item;
    if (layer === "L1-SYSTEM" && locator.startsWith("plist:")) return async () => {
      const key = locator.slice("plist:".length);
      if (key) return schemaKey(source, key);
      await schemaPlist(source);
      return "Plist remains readable";
    };
    if (layer === "L1-SYSTEM" && locator.startsWith("CFBundleURLTypes:")) return async () => {
      const path = /\.app$/i.test(source) ? join(source, "Contents", "Info.plist") : source;
      const scheme = locator.slice("CFBundleURLTypes:".length).toLowerCase();
      if (!bundleUrlSchemes(await plist(path)).includes(scheme)) throw new Error("URL scheme is no longer declared: " + scheme);
      return "URL scheme remains declared";
    };
    if (layer === "L1-SYSTEM" && locator === "CFBundleDocumentTypes") return async () => {
      const path = /\.app$/i.test(source) ? join(source, "Contents", "Info.plist") : source;
      if (!bundleDocumentExtensions(await plist(path)).length) throw new Error("Document types are no longer declared");
      return "Document types remain declared";
    };
    if (layer === "L1-SYSTEM" && locator === "Info.plist:CFBundleIdentifier") return async () => {
      const path = /\.app$/i.test(source) ? join(source, "Contents", "Info.plist") : source;
      if (typeof (await plist(path)).CFBundleIdentifier !== "string") throw new Error("CFBundleIdentifier is no longer declared");
      return "Bundle identifier remains declared";
    };
    if (layer === "L1-SYSTEM" && locator.startsWith("sdef:")) return async () => {
      const { commands } = await sdef(source);
      if (!commands.some(command => {
        const name = command.suite + "/" + command.name;
        return locator === "sdef:" + name || (!!command.code && locator === "sdef:" + name + ":" + command.code);
      })) throw new Error("SDEF command is no longer declared at this coordinate");
      return "SDEF command remains declared";
    };
    if (layer === "L1-SYSTEM" && locator.startsWith("sdef-class:")) return async () => {
      const { classes } = await sdef(source);
      const target = locator.slice("sdef-class:".length);
      if (!classes.some(cls => cls.suite + "/" + cls.name === target)) {
        throw new Error("SDEF class is no longer declared at this coordinate");
      }
      return "SDEF class remains declared";
    };
    const table = layer === "L1-SYSTEM" && /^sqlite_master:(.+) \/ PRAGMA table_info$/.exec(locator);
    if (table) return async () => {
      const db = openSqlite(await dbFile(source), true);
      try {
        if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(table[1])) {
          throw new Error("SQLite table is no longer declared: " + table[1]);
        }
      } finally { db.close(); }
      return "SQLite table remains declared";
    };
    if (layer === "L2-ELECTRON" && !/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
      const file = locator.replace(/:\d+(?::\d+)?$/, "");
      if (/\.asar$/i.test(source)) return async () => {
        const prefix = basename(source) + "/";
        if (!await (await archive(source))(file.startsWith(prefix) ? file.slice(prefix.length) : file)) {
          throw new Error("ASAR member is missing or no longer a regular file");
        }
        return "ASAR member is available";
      };
      const bundleMember = /^(.*?\.asar)\/(.+)$/i.exec(file);
      if (/\.app$/i.test(source) && bundleMember && basename(bundleMember[1]) === bundleMember[1]) return async () => {
        if (!await (await archive(join(source, "Contents", "Resources", bundleMember[1])))(bundleMember[2])) {
          throw new Error("ASAR member is missing or no longer a regular file");
        }
        return "ASAR member is available";
      };
      if (file !== locator) return async () => {
        if (file.split("/").some(part => !part || part === ".." || part === "." || /[\\:\0]/.test(part))) {
          throw new Error("Invalid Electron source coordinate");
        }
        const root = await checked(source);
        const path = join(root, file);
        const actual = await checked(path);
        if (actual !== path || !(await stat(actual)).isFile()) throw new Error("Electron source member is not a regular file");
        return "Electron source member is available";
      };
    }
    if (layer === "L4-BINARY") {
      if (locator.startsWith("static-flag:")) return async () => {
        if (!(await flags(source)).includes(locator.slice("static-flag:".length))) throw new Error("Static automation flag no longer found");
        return "Static automation flag remains present";
      };
      if (locator === "mach-o:embedded-helper") return async () => {
        if (!await isMachOFile(await checked(source))) throw new Error("Embedded helper is no longer a Mach-O file");
        return "Embedded Mach-O helper remains present";
      };
      const symbol = /^(?:(?:symbol|nm):)?([A-Za-z_.$?][A-Za-z0-9_.$?@]*?)(?:@(?:0x)?[a-f\d]+)?$/i.exec(locator)?.[1];
      if (symbol && locator !== "nm:exports") return async () => {
        const symbols = await exports(source);
        if (!symbols.has(symbol) && !symbols.has("_" + symbol)) throw new Error("Mach-O symbol no longer defined: " + symbol);
        return "Mach-O symbol remains defined";
      };
    }
  }

  const reports = new Map<string, CapabilityHealth>();
  type Dependency = { stepId: string; label: string; target: string };
  const dependencies = new Map<string, Dependency[]>();
  const dependents = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  const ready: string[] = [];
  const catalog = new Map((options.packages ?? []).map(item => [item.id, item]));
  catalog.set(pkg.id, pkg);
  const indexes = new Map<string, Map<string, ConnectPackage["capabilities"][number]>>();
  const key = (packageId: string, capabilityId: string) => packageId + ":" + capabilityId;
  const pending: { packageId: string; cap: ConnectPackage["capabilities"][number] }[] = [];
  const enqueue = (packageId: string, cap: ConnectPackage["capabilities"][number]) => {
    const id = key(packageId, cap.id);
    if (reports.has(id)) return;
    reports.set(id, { capabilityId: cap.id, status: "healthy", checks: [] });
    pending.push({ packageId, cap });
  };
  for (const cap of pkg.capabilities) enqueue(pkg.id, cap);
  for (let index = 0; index < pending.length; index++) {
    const { packageId, cap } = pending[index];
    const id = key(packageId, cap.id);
    const report = reports.get(id)!;
    const binding = cap.binding;
    if (binding.type === "exec") await check(report, "exec:" + binding.binary, "broken", () =>
      exec(binding.binary, binding.cwd ?? cwd, binding.env?.PATH));
    if (binding.type === "jsonl") await check(report, "jsonl:" + binding.command, "broken", () =>
      exec(binding.command, binding.cwd ?? cwd, binding.env?.PATH));
    if (binding.type === "pty") await check(report, "pty:" + binding.command, "broken", () =>
      exec(binding.command, binding.cwd ?? cwd, binding.env?.PATH));
    if (binding.type === "sqlite") await check(report, "sqlite:" + binding.dbPath, "broken", async () => {
      if (cap.safetyLevel === "read-only" && binding.mode === "read-write") throw new Error("Read-only capability uses a read-write SQLite binding");
      verifySqliteBindingSql(binding.dbPath === ":memory:" ? binding.dbPath : await dbFile(binding.dbPath), binding);
      return "SQLite statement compiles without executing";
    });
    if (binding.type === "plist") await check(report, "plist:" + binding.plistPath, "broken", async () => {
      const writes = binding.operation === "set" || binding.operation === "delete";
      if (cap.safetyLevel === "read-only" && (binding.mode === "read-write" || writes)) {
        throw new Error("Read-only capability uses a write-enabled plist binding");
      }
      if ((writes && (binding.mode !== "read-write" || !binding.keyPath)) || (binding.operation === "set" && !binding.valueParam)) {
        throw new Error("Invalid plist write binding");
      }
      if ((binding.operation ?? (binding.keyPath ? "get" : "read")) === "get") {
        if (!binding.keyPath) throw new Error("A plist key path is required");
        return schemaKey(binding.plistPath, binding.keyPath);
      }
      await schemaPlist(binding.plistPath);
      return "Plist parses without executing the binding";
    });
    if (binding.type === "os-ax") await check(report, "os-ax:" + binding.selectorPath, "broken", async () => {
      if (binding.selectorPath !== "{{selector}}" && !isValidAxSelector(binding.selectorPath)) throw new Error("Invalid AX selector syntax");
      const probe = await checked(resolveAxProbe({ cwd, axProbeBinaryPath: options.axProbeBinaryPath }));
      if (!(await stat(probe)).isFile()) throw new Error("AX probe is not a regular executable");
      await access(probe, process.platform === "win32" || probe.toLowerCase().endsWith(".ps1") ? constants.R_OK : constants.X_OK);
      if (binding.action.startsWith("OCR")) {
        const ocr = await checked(resolveVisionOcr({ cwd, visionOcrBinaryPath: options.visionOcrBinaryPath }));
        if (!(await stat(ocr)).isFile()) throw new Error("Vision OCR probe is not a regular executable");
        await access(ocr, process.platform === "win32" || ocr.toLowerCase().endsWith(".ps1") ? constants.R_OK : constants.X_OK);
      }
      return "AX probe is executable and selector syntax is valid; live UI not checked";
    });
    for (const item of cap.evidence) {
      const job = evidenceCheck(item);
      if (job) await check(report, item.layer + ":" + item.source + "#" + item.locator, "degraded", job);
    }
    if (binding.type === "pipeline") {
      const targets: Dependency[] = [];
      dependencies.set(id, targets);
      let count = 0;
      for (const step of binding.steps) {
        const targetPackage = step.packageId ?? packageId;
        const target = key(targetPackage, step.capabilityId);
        targets.push({ stepId: step.id, target, label: targetPackage === packageId ? step.capabilityId : target });
        let byId = indexes.get(targetPackage);
        if (!byId) {
          byId = new Map(catalog.get(targetPackage)?.capabilities.map(item => [item.id, item]));
          indexes.set(targetPackage, byId);
        }
        const child = byId.get(step.capabilityId);
        if (!child) continue;
        enqueue(targetPackage, child);
        const parents = dependents.get(target) ?? [];
        parents.push(id);
        dependents.set(target, parents);
        count++;
      }
      remaining.set(id, count);
      if (count) continue;
    } else if (!report.checks.length) {
      report.status = "degraded";
      report.checks.push({ target: binding.type, ok: false, message: "No supported static coordinate; runtime not probed" });
    }
    ready.push(id);
  }
  for (let index = 0; index < ready.length; index++) {
    const id = ready[index];
    const report = reports.get(id)!;
    for (const step of dependencies.get(id) ?? []) {
      const child = reports.get(step.target);
      const status = child?.status ?? "broken";
      report.checks.push({ target: "pipeline:" + step.stepId + " -> " + step.label,
        ok: status === "healthy", message: child ? "Target capability is " + status : "Target capability or package is missing" });
      if (rank[status] > rank[report.status]) report.status = status;
    }
    for (const parent of dependents.get(id) ?? []) {
      const count = remaining.get(parent)! - 1;
      remaining.set(parent, count);
      if (count === 0) ready.push(parent);
    }
  }
  for (const [id, count] of remaining) if (count > 0) {
    const report = reports.get(id)!;
    report.status = "broken";
    report.checks.push({ target: "pipeline:" + report.capabilityId, ok: false, message: "Pipeline contains or depends on a cycle" });
  }
  const capabilities = pkg.capabilities.map(cap => reports.get(key(pkg.id, cap.id))!);
  const summary = { healthy: 0, degraded: 0, broken: 0 };
  for (const report of capabilities) summary[report.status]++;
  return { packageId: pkg.id, checkedAt: new Date().toISOString(),
    status: summary.broken ? "broken" : summary.degraded ? "degraded" : "healthy", summary, capabilities };
}
