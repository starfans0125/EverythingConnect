import { basename, extname, resolve } from "node:path";
import { realpath, stat } from "node:fs/promises";
import { capabilityId, errorMessage, validateConnectPackage, type EvidenceLayer } from "@everything-connect/ir";
import { isMachOFile, isPeFile } from "@everything-connect/drivers";
import { L2ElectronProbe } from "./electron.js";
import { L1SystemProbe, L3AxProbe, L4BinaryProbe } from "./system.js";
import type { AppTarget, DeconstructOptions, DeconstructResult, ProbeReport } from "./model.js";

export * from "./model.js";
export * from "./system.js";
export * from "./sdef.js";
export * from "./appintents.js";
export * from "./electron.js";
export * from "./entitlements.js";
export * from "./binary.js";
export * from "./cdp-recorder.js";
export * from "./verifier.js";
export * from "./regex-synth.js";
export * from "./fusion.js";
export * from "./standalone-engine.js";
export * from "./archive-unpacker.js";
export * from "./utm.js";
export { verifyPackageHealth, type PackageHealthReport, type PackageHealthOptions, type PackageHealthStatus,
  type CapabilityHealth, type PackageHealthCheck } from "./doctor.js";
export { inspectSqliteDatabase, type SqliteColumn, type SqliteTable, type SqliteSchemaReport } from "@everything-connect/drivers";
export { inspectPlistFile, type PlistSchemaReport } from "@everything-connect/drivers";

export async function deconstructTarget(options: DeconstructOptions): Promise<DeconstructResult> {
  for (const [key, value, min, max] of [
    ["pid", options.pid, 1, 2 ** 31 - 1], ["cdpPort", options.cdpPort, 1, 65535],
    ["axMaxDepth", options.axMaxDepth, 0, 20], ["axMaxNodes", options.axMaxNodes, 1, 5000],
    ["maxJsFiles", options.maxJsFiles, 1, 1000], ["maxJsBytes", options.maxJsBytes, 1, 8 * 1024 * 1024],
  ] as const) if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) throw new Error("Invalid " + key);
  if (options.sqlitePaths && (options.sqlitePaths.length > 16 || options.sqlitePaths.some(path => !path || path.includes("\0")))) {
    throw new Error("sqlitePaths requires at most 16 database paths");
  }
  if (options.plistPaths !== undefined && (!Array.isArray(options.plistPaths) || options.plistPaths.length > 16 ||
      options.plistPaths.some(path => typeof path !== "string" || !path || path.includes("\0")))) {
    throw new Error("plistPaths requires at most 16 non-empty plist paths");
  }
  options.signal?.throwIfAborted();
  const appPath = await realpath(options.appPath);
  if (appPath !== resolve(options.appPath)) throw new Error("Symbolic deconstruction targets are not allowed");
  const metadata = await stat(appPath);
  const machO = metadata.isFile() && !/\.asar$/i.test(appPath) && process.platform === "darwin" && await isMachOFile(appPath);
  const peExe = metadata.isFile() && !/\.asar$/i.test(appPath) && await isPeFile(appPath);
  if (!metadata.isDirectory() && !(metadata.isFile() && /\.asar$/i.test(appPath)) && !machO && !peExe) {
    throw new Error("Expected an .app, .asar, unpacked Electron directory, Mach-O file, or Windows PE (.exe/.dll) binary");
  }
  const cleanName = basename(appPath).replace(/\.(app|asar|exe|dll)$/i, "");
  const target: AppTarget = {
    appPath,
    name: cleanName || basename(appPath),
    pid: options.pid,
    ...(machO || peExe ? { executablePath: appPath } : {}),
    ...(peExe ? { bundleId: cleanName || basename(appPath, extname(appPath)) } : {}),
  };
  const run = async (layer: EvidenceLayer, job: () => Promise<ProbeReport>): Promise<ProbeReport> => {
    options.signal?.throwIfAborted();
    options.onProbeProgress?.(layer, "running");
    let report: ProbeReport;
    try { report = await job(); }
    catch (error) {
      options.signal?.throwIfAborted();
      report = { layer, status: "error", diagnostics: [errorMessage(error)], data: null, capabilities: [] };
    }
    options.onProbeProgress?.(layer, report.status, report);
    return report;
  };
  const probes = [];
  probes.push(await run("L1-SYSTEM", () => new L1SystemProbe().run(target, options)));
  probes.push(await run("L2-ELECTRON", () => new L2ElectronProbe().run(target, options)));
  probes.push(await run("L3-UI-AX", () => new L3AxProbe().run(target, options)));
  probes.push(await run("L4-BINARY", () => new L4BinaryProbe().run(target, options)));
  const ids = new Set<string>();
  const capabilities = probes.flatMap(probe => probe.capabilities).map(cap => {
    let id = cap.id;
    for (let suffix = 2; ids.has(id); suffix++) id = cap.id + "-" + suffix;
    ids.add(id);
    return { ...cap, id };
  });
  const draftPackage = validateConnectPackage({
    irVersion: "1.0", id: capabilityId((target.bundleId ?? target.name).toLowerCase()), name: target.name,
    version: target.version ?? "0.0.0", description: "Draft capabilities discovered for " + target.name,
    sourceType: "deconstructed-app", targetApp: { appPath, bundleId: target.bundleId, executablePath: target.executablePath },
    sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities,
  });
  return { report: { target, probes, capabilityCount: capabilities.length }, draftPackage };
}
