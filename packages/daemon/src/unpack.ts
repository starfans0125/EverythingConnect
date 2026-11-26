import { mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { exportStandalonePackage, type StandaloneIntegrityResult } from "@everything-connect/codegen";
import {
  compileDeterministicGoal, synthesizeCapabilityInput, unpackAsarFiles, verifyNativeControl,
  type ElectronData, type GoalPlanResult, type NativeControlReadiness, type UnpackAsarResult,
} from "@everything-connect/deconstructor";
import {
  DriverDispatcher, runAxProbe, type AxMenuDump, type AxMenuEntry, type DriverExecutionContext,
  type DriverExecutionResult,
} from "@everything-connect/drivers";
import {
  errorMessage, serializeConnectPackage, type ConnectPackage, type Inputs,
} from "@everything-connect/ir";
import {
  exportAnthropicTools, exportGeminiTools, exportOpenAiTools,
  exportOpenApiSpec, exportSkillMarkdown, exportToolsManualMarkdown,
} from "@everything-connect/transpilers";
import { conversionProfiles, convertSoftware, type ConvertResult } from "./convert.js";
import type { ReceiptStore } from "./receipt-store.js";
import { DaemonRequestError, type PackageRegistry } from "./registry.js";
import { callCapability, exposureSchema, fingerprintCapability, parseRequest, requirePackage, type DeconstructProgress } from "./runtime.js";
import type { SafetyGuard } from "./safety-guard.js";

const filePath = z.string().min(1).max(4096).refine(v => v.trim().length > 0 && !v.includes("\0"), "Expected a local path");

export const unpackSchema = z.strictObject({
  target: filePath,
  outDir: filePath,
  id: z.string().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(256).optional(),
  profile: z.enum(conversionProfiles).optional(),
  goal: z.string().trim().min(1).max(1000).optional(),
  launchIfNeeded: z.boolean().optional(),
  attachCdp: z.boolean().optional(),
  extractAsar: z.boolean().optional(),
  asarFilter: z.string().max(256).optional(),
  asarMaxFiles: z.number().int().min(1).max(2000).optional(),
  exportStandalone: z.boolean().optional(),
  exportTarget: z.enum(["cli", "mcp", "acp", "openapi", "all"]).optional(),
  exposeProtocols: exposureSchema.optional(),
  register: z.boolean().optional(),
  verifyNative: z.boolean().optional(),
  overwrite: z.boolean().optional(),
  cwd: filePath.optional(),
});

export type UnpackRequest = z.input<typeof unpackSchema>;

export interface UnpackResult {
  outDir: string;
  conversion: ConvertResult;
  filesWritten: string[];
  unpackedAsars: UnpackAsarResult[];
  standaloneExport?: { outDir: string; files: string[]; integrity?: StandaloneIntegrityResult; cleanupWarning?: string };
}

/**
 * Complete zero-AI standalone unpacking & conversion pipeline:
 * converts any software, unpacks Electron ASAR sources to disk, saves ConnectIR/SKILL/TOOLS/OpenAPI/FunctionSchemas/menus/report,
 * verifies native control readiness, and exports + verifies a zero-install standalone runnable bundle.
 */
export async function unpackSoftware(
  registry: PackageRegistry,
  rawRequest: UnpackRequest,
  context: DriverExecutionContext = {},
  progress?: (event: DeconstructProgress) => void,
): Promise<UnpackResult> {
  const req = parseRequest(unpackSchema, rawRequest);
  const cwd = resolve(context.cwd ?? process.cwd(), req.cwd ?? ".");
  const resolvedOut = resolve(cwd, req.outDir);
  await mkdir(resolvedOut, { recursive: true, mode: 0o700 });
  const canonicalOut = await realpath(resolvedOut);
  if (canonicalOut !== resolvedOut) throw new DaemonRequestError(400, "Symbolic unpack output directory is not allowed");

  const exposeProtocols = req.exposeProtocols ?? { cli: true, mcp: true, acp: true, openapi: true };
  const conversion = await convertSoftware(registry, {
    target: req.target,
    id: req.id,
    name: req.name,
    profile: req.profile,
    goal: req.goal,
    launchIfNeeded: req.launchIfNeeded,
    attachCdp: req.attachCdp,
    exposeProtocols,
    verify: true,
    verifyNative: req.verifyNative ?? true,
    register: req.register ?? true,
    replace: true,
    cwd,
  }, context, progress);

  const filesWritten: string[] = [];
  const saveText = async (rel: string, content: string) => {
    const dest = join(canonicalOut, rel);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    await writeFile(dest, content, { encoding: "utf8", mode: 0o600 });
    filesWritten.push(rel);
  };

  await saveText("connect-ir.json", serializeConnectPackage(conversion.package, "json"));
  await saveText("connect-ir.yaml", serializeConnectPackage(conversion.package, "yaml"));
  await saveText("SKILL.md", exportSkillMarkdown(conversion.package));
  await saveText("TOOLS.md", exportToolsManualMarkdown(conversion.package, {
    sampleSynthesizer: schema => {
      const s = synthesizeCapabilityInput(schema);
      return s.ok ? s.input : undefined;
    },
  }));
  await saveText("openapi.json", JSON.stringify(exportOpenApiSpec(conversion.package), null, 2) + "\n");
  await saveText("schemas/tools.openai.json", JSON.stringify(exportOpenAiTools(conversion.package), null, 2) + "\n");
  await saveText("schemas/tools.anthropic.json", JSON.stringify(exportAnthropicTools(conversion.package), null, 2) + "\n");
  await saveText("schemas/tools.gemini.json", JSON.stringify(exportGeminiTools(conversion.package), null, 2) + "\n");

  if (conversion.deconstructReport) {
    await saveText("report.json", JSON.stringify(conversion.deconstructReport, null, 2) + "\n");
    const l3 = conversion.deconstructReport.probes.find(p => p.layer === "L3-UI-AX");
    const l3Data = l3?.data as { menus?: AxMenuEntry[] } | undefined;
    if (l3Data?.menus?.length) {
      await saveText("menus.json", JSON.stringify(l3Data.menus, null, 2) + "\n");
    }
  }

  const unpackedAsars: UnpackAsarResult[] = [];
  if (req.extractAsar !== false) {
    const l2 = conversion.deconstructReport?.probes.find(p => p.layer === "L2-ELECTRON");
    const l2Data = l2?.data as ElectronData | undefined;
    const asarSources = (l2Data?.sources ?? (l2Data?.source && l2Data.kind === "asar" ? [{ path: l2Data.source, kind: "asar" as const }] : []))
      .filter(s => s.kind === "asar");
    for (const src of asarSources) {
      const subDir = asarSources.length === 1 ? join(canonicalOut, "asar") : join(canonicalOut, "asar", basename(src.path, ".asar"));
      const extracted = await unpackAsarFiles(src.path, subDir, {
        filter: req.asarFilter,
        maxFiles: req.asarMaxFiles ?? 250,
        overwrite: req.overwrite ?? true,
      });
      unpackedAsars.push(extracted);
    }
  }

  let standaloneExport: UnpackResult["standaloneExport"];
  if (req.exportStandalone !== false) {
    const standaloneDir = join(canonicalOut, "standalone");
    const exported = await exportStandalonePackage(conversion.package, {
      outDir: standaloneDir,
      signal: context.signal,
      target: req.exportTarget ?? "all",
      bundlePackages: registry.list(),
    });
    standaloneExport = { outDir: exported.outDir, files: exported.files, integrity: exported.integrity,
      ...(exported.cleanupWarning && { cleanupWarning: exported.cleanupWarning }) };
  }

  await saveText("manifest.json", JSON.stringify({
    unpackedAt: new Date().toISOString(),
    target: req.target,
    resolvedTarget: conversion.resolvedTarget,
    detectedKind: conversion.detectedKind,
    packageId: conversion.package.id,
    packageName: conversion.package.name,
    strategies: conversion.strategies,
    capabilityCount: conversion.package.capabilities.length,
    fusion: conversion.fusion,
    verification: conversion.verification ? { status: conversion.verification.status, summary: conversion.verification.summary } : undefined,
    nativeControl: conversion.nativeControl,
    goalPlan: conversion.goalPlan ? { goal: conversion.goalPlan.goal, steps: conversion.goalPlan.steps } : undefined,
    unpackedAsars: unpackedAsars.map(a => ({ archive: a.archive, outDir: a.outDir, extractedCount: a.extracted.length, totalBytes: a.totalBytes })),
    standaloneExport,
    filesWritten: [...filesWritten, "manifest.json"],
  }, null, 2) + "\n");

  return { outDir: canonicalOut, conversion, filesWritten, unpackedAsars, standaloneExport };
}

export const nativeControlSchema = z.strictObject({
  packageId: z.string().min(1).max(128).optional(),
  target: filePath.optional(),
  action: z.enum(["status", "verify", "menus", "ui", "read", "menu", "click", "fill", "key", "wait", "window", "run"]),
  query: z.string().max(512).optional(),
  value: z.string().max(4096).optional(),
  timeoutMs: z.number().int().min(100).max(30_000).optional(),
  goal: z.string().trim().min(1).max(1000).optional(),
  launchIfNeeded: z.boolean().optional(),
  approveDestructive: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  cwd: filePath.optional(),
}).refine(v => Boolean(v.packageId || v.target), "Either packageId or target is required");

export type NativeControlRequest = z.input<typeof nativeControlSchema>;

export interface NativeControlResponse {
  ok: boolean;
  packageId: string;
  bundleId?: string;
  action: NativeControlRequest["action"];
  data: unknown;
  plan?: GoalPlanResult;
  error?: string;
}

async function resolveTargetPackage(
  registry: PackageRegistry,
  req: z.output<typeof nativeControlSchema>,
  context: DriverExecutionContext,
): Promise<ConnectPackage> {
  if (req.packageId) return requirePackage(registry, req.packageId);
  const target = req.target!.trim();
  const existing = registry.list().find(pkg =>
    pkg.id === target ||
    pkg.targetApp?.bundleId === target ||
    pkg.targetApp?.appPath === target ||
    pkg.name.toLowerCase() === target.toLowerCase());
  if (existing && !req.launchIfNeeded) return existing;
  const converted = await convertSoftware(registry, {
    target,
    launchIfNeeded: req.launchIfNeeded,
    register: true,
    replace: true,
    verify: false,
    cwd: req.cwd,
  }, context);
  return converted.package;
}

/**
 * Direct zero-AI native app control endpoint backing `ec control <app> ...` and Studio's Native Control Deck.
 */
export async function executeNativeControl(
  registry: PackageRegistry,
  dispatcher: DriverDispatcher,
  guard: SafetyGuard,
  rawRequest: NativeControlRequest,
  context: DriverExecutionContext = {},
  receiptStore?: ReceiptStore,
): Promise<NativeControlResponse> {
  const req = parseRequest(nativeControlSchema, rawRequest);
  const pkg = await resolveTargetPackage(registry, req, context);
  const axBinding = pkg.capabilities.find(c => c.binding.type === "os-ax")?.binding;
  const bundleId = pkg.targetApp?.bundleId ?? (axBinding?.type === "os-ax" ? axBinding.bundleId : undefined);

  const runCap = async (capabilityId: string, args: Inputs = {}): Promise<DriverExecutionResult> => {
    const cap = pkg.capabilities.find(c => c.id === capabilityId);
    if (!cap) throw new DaemonRequestError(404, "Capability '" + capabilityId + "' is unavailable on package " + pkg.id);
    const resolvePackage = (id: string) => registry.get(id);
    return callCapability(registry, dispatcher, guard, {
      packageId: pkg.id,
      capabilityId,
      args,
      dryRun: req.dryRun,
      approveDestructive: req.approveDestructive,
      protocol: "http",
      expectedCapability: fingerprintCapability(cap, pkg, resolvePackage),
    }, context, receiptStore);
  };

  try {
    switch (req.action) {
      case "status":
      case "verify": {
        const readiness = await verifyNativeControl(pkg, context);
        return { ok: true, packageId: pkg.id, bundleId, action: req.action, data: readiness };
      }
      case "menus": {
        if (!bundleId) throw new DaemonRequestError(422, "Package has no macOS bundleId");
        const dump = await runAxProbe<AxMenuDump>("dump-menus", ["--bundle-id", bundleId, "--max-items", "200"], context);
        if (!dump.ok) return { ok: false, packageId: pkg.id, bundleId, action: req.action, data: null, error: dump.error };
        return { ok: true, packageId: pkg.id, bundleId, action: req.action, data: dump.output };
      }
      case "ui": {
        const res = req.query
          ? await runCap("ax-find-ui", { query: req.query })
          : await runCap("ax-snapshot-ui");
        return { ok: res.ok, packageId: pkg.id, bundleId, action: req.action, data: res.output, error: res.error };
      }
      case "read": {
        const res = await runCap("ax-read-window-text");
        return { ok: res.ok, packageId: pkg.id, bundleId, action: req.action, data: res.output, error: res.error };
      }
      case "menu": {
        const menuPath = (req.value ?? req.query ?? "").trim();
        if (!menuPath) throw new DaemonRequestError(400, "menu action requires a menuPath like 'File > New'");
        const res = await runCap("ax-menu-click", { menuPath });
        return { ok: res.ok, packageId: pkg.id, bundleId, action: req.action, data: res.output, error: res.error };
      }
      case "click": {
        const target = (req.query ?? req.value ?? "").trim();
        if (!target) throw new DaemonRequestError(400, "click action requires button text or AX selector");
        const res = target.startsWith("AXApplication/")
          ? await runCap("ax-click-element", { selector: target })
          : await runCap("ax-click-by-text", { query: target });
        return { ok: res.ok, packageId: pkg.id, bundleId, action: req.action, data: res.output, error: res.error };
      }
      case "fill": {
        const query = (req.query ?? "").trim();
        const text = req.value ?? "";
        if (!query || !text) throw new DaemonRequestError(400, "fill action requires both query (field label/selector) and value (text)");
        const res = query.startsWith("AXApplication/")
          ? await runCap("ax-type-text", { selector: query, text })
          : await runCap("ax-fill-field", { query, text });
        return { ok: res.ok, packageId: pkg.id, bundleId, action: req.action, data: res.output, error: res.error };
      }
      case "key": {
        const combo = (req.value ?? req.query ?? "").trim();
        if (!combo) throw new DaemonRequestError(400, "key action requires a shortcut like 'cmd+k'");
        const res = await runCap("ax-key-combo", { combo });
        return { ok: res.ok, packageId: pkg.id, bundleId, action: req.action, data: res.output, error: res.error };
      }
      case "wait": {
        const query = (req.query ?? req.value ?? "").trim();
        if (!query) throw new DaemonRequestError(400, "wait action requires a query");
        const res = await runCap("ax-wait-for", { query, ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}) });
        return { ok: res.ok, packageId: pkg.id, bundleId, action: req.action, data: res.output, error: res.error };
      }
      case "window": {
        const operation = (req.value ?? req.query ?? "list").trim().toLowerCase();
        const res = await runCap("ax-window-action", { operation });
        return { ok: res.ok, packageId: pkg.id, bundleId, action: req.action, data: res.output, error: res.error };
      }
      case "run": {
        const goal = (req.goal ?? req.value ?? req.query ?? "").trim();
        if (!goal) throw new DaemonRequestError(400, "run action requires a goal instruction");
        const plan = compileDeterministicGoal(goal, pkg.capabilities);
        if (!plan.pipelineCapability) {
          return {
            ok: false, packageId: pkg.id, bundleId, action: req.action, data: null, plan,
            error: "Could not compile deterministic steps from instruction. Try explicit steps like 'click Save then menu File > New then fill note-field with hello then read window'.",
          };
        }
        const tempPkg: ConnectPackage = {
          ...pkg,
          capabilities: [plan.pipelineCapability, ...pkg.capabilities.filter(c => c.id !== plan.pipelineCapability!.id)],
        };
        const res = await dispatcher.executeCapability(tempPkg, plan.pipelineCapability.id, {}, {
          ...context,
          dryRun: req.dryRun,
          resolvePackage: id => id === pkg.id ? tempPkg : registry.get(id),
        });
        return { ok: res.ok, packageId: pkg.id, bundleId, action: req.action, data: res.output, plan, error: res.error };
      }
    }
  } catch (error) {
    if (error instanceof DaemonRequestError) throw error;
    return { ok: false, packageId: pkg.id, bundleId, action: req.action, data: null, error: errorMessage(error) };
  }
}
