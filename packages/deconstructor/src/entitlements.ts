import { realpath, stat } from "node:fs/promises";
import { runFile, type DriverExecutionContext } from "@everything-connect/drivers";
import type { Evidence } from "@everything-connect/ir";
import { evidence } from "./model.js";

export interface AppEntitlements {
  appPath: string;
  sandboxed: boolean;
  applicationGroups: string[];
  machLookupServices: string[];
  machRegisterServices: string[];
  xpcServices: string[];
  network: { client: boolean; server: boolean };
  evidence: Evidence;
}

const unique = (values: string[]) => [...new Set(values)].sort();
function services(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).filter((item): item is string =>
    typeof item === "string" && /^[A-Za-z0-9_.*-]{1,256}$/.test(item));
}

export async function inspectAppEntitlements(path: string, ctx: DriverExecutionContext = {}): Promise<AppEntitlements> {
  if (process.platform !== "darwin") throw new Error("Code-signing entitlement inspection requires macOS");
  const appPath = await realpath(path);
  const info = await stat(appPath);
  if (!(info.isFile() || (info.isDirectory() && /\.app$/i.test(appPath)))) throw new Error("Expected a signed macOS application or Mach-O file");
  const options = { signal: ctx.signal, timeoutMs: ctx.timeoutMs ?? 8000, maxBuffer: 1024 * 1024 };
  const signature = await runFile("/usr/bin/codesign", ["-d", "--xml", "--entitlements", "-", appPath], options);
  if (!signature.ok) throw new Error(signature.error ?? "codesign could not inspect the target");
  let raw: Record<string, unknown> = {};
  if (signature.rawText?.trim()) {
    const decoded = await runFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], { ...options, stdin: signature.rawText });
    if (!decoded.ok || !decoded.output || typeof decoded.output !== "object" || Array.isArray(decoded.output)) {
      throw new Error("codesign returned an unreadable entitlement dictionary");
    }
    raw = decoded.output as Record<string, unknown>;
  }
  const matching = (pattern: RegExp) => unique(Object.entries(raw).flatMap(([key, value]) => pattern.test(key) ? services(value) : []));
  const machLookupServices = matching(/(?:^|[.-])mach-lookup(?:[.-]|$)/i);
  const machRegisterServices = matching(/(?:^|[.-])mach-register(?:[.-]|$)/i);
  const xpcServices = unique([...matching(/(?:^|[.-])xpc(?:[.-]|$)/i),
    ...[...machLookupServices, ...machRegisterServices].filter(name => /(?:^|[.-])xpc(?:[.-]|$)/i.test(name))]);
  return { appPath, sandboxed: raw["com.apple.security.app-sandbox"] === true,
    applicationGroups: unique([...services(raw["com.apple.security.application-groups"]), ...services(raw["com.apple.application-groups"])]),
    machLookupServices, machRegisterServices, xpcServices,
    network: { client: raw["com.apple.security.network.client"] === true, server: raw["com.apple.security.network.server"] === true },
    evidence: evidence("L1-SYSTEM", appPath, "codesign:entitlements", 1,
      "Declared entitlements; absence does not imply that an unsandboxed app lacks access."),
  };
}
