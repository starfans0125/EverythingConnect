import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { exportStandalonePackage } from "@everything-connect/codegen";
import { captureCdpHttpTraces, deconstructTarget, verifyPackageContracts, verifyPackageHealth, type DeconstructOptions, type DeconstructResult,
  type PackageHealthOptions, type PackageHealthReport, type PackageHealthStatus, type PackageVerificationReport, type ProbeStatus } from "@everything-connect/deconstructor";
import { DriverDispatcher, responseText, runAxProbe, type DriverExecutionContext, type DriverExecutionResult, type RunningApp } from "@everything-connect/drivers";
import { errorMessage, resolvePipelinePackages, type Capability, type ConnectPackage, type EvidenceLayer, type Inputs } from "@everything-connect/ir";
import { applyHostProjectLinks, gatewayCommands, getHubTemplate, ingestAcp, ingestCli, ingestMcp, ingestOpenApi,
  materializeHubTemplate, planHostProjectLinks, type HostProjectLinkPlan } from "@everything-connect/transpilers";
import type { ClientConfigOptions } from "./client-configs.js";
import { assertPackageId, checkPackage, DaemonRequestError, PackageRegistry } from "./registry.js";
import { SafetyGuard } from "./safety-guard.js";

const text = z.string().min(1);
const filePath = z.string().min(1).max(4096).refine(value => value.trim().length > 0 && !value.includes("\0"), "Expected a local path");
const options = { id: text.optional(), register: z.boolean().optional(), cwd: text.optional() };
const argv = z.array(z.string()).max(1024).optional();
const env = z.record(z.string(), z.string()).optional();
export const ingestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...options, kind: z.literal("cli"), binary: text, discoverSubcommands: z.boolean().optional() }),
  z.strictObject({ ...options, kind: z.literal("mcp"), transport: z.enum(["stdio", "http"]), endpoint: text, args: argv, env }),
  z.strictObject({ ...options, kind: z.literal("acp"), command: text, args: argv }),
  z.strictObject({ ...options, kind: z.literal("openapi"), fileOrUrl: text, baseUrl: z.url({ protocol: /^https?$/ }).optional() }),
]);
export const deconstructSchema = z.strictObject({
  appPath: text, pid: z.number().int().min(1).max(2 ** 31 - 1).optional(),
  cdpPort: z.number().int().min(1).max(65535).optional(), registerDraft: z.boolean().optional(),
  requestId: z.uuid().optional(), sqlitePaths: z.array(filePath).max(16).optional(), plistPaths: z.array(filePath).max(16).optional(),
});
export const callSchema = z.strictObject({
  packageId: text, capabilityId: text, args: z.record(z.string(), z.json()).optional(),
  dryRun: z.boolean().optional(), approveDestructive: z.boolean().optional(),
  protocol: z.enum(["cli", "mcp", "acp", "openapi", "http", "studio"]).optional(),
  expectedCapability: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export const exposureSchema = z.strictObject({ cli: z.boolean().optional(), mcp: z.boolean().optional(), acp: z.boolean().optional(), openapi: z.boolean().optional() });
export const hubInstallSchema = z.strictObject({
  templateId: z.string().min(1).max(128), id: z.string().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(256).optional(), cwd: filePath.optional(), dbPath: filePath.optional(),
  vaultDir: filePath.optional(), blenderPath: filePath.optional(), sofficePath: filePath.optional(),
  exposeProtocols: exposureSchema.optional(),
});
export const cdpPreviewSchema = z.strictObject({
  port: z.number().int().min(1).max(65535), durationMs: z.number().int().min(1).max(30_000).optional(),
  maxRequests: z.number().int().min(1).max(500).optional(),
});
export const exportSchema = z.strictObject({
  packageId: text, outDir: text, target: z.enum(["cli", "mcp", "acp", "openapi", "all"]),
});
export const verifyRequestSchema = z.strictObject({ liveReadOnly: z.boolean().optional() });
export const auditFilterSchema = z.strictObject({
  packageId: text.max(128).optional(),
  protocol: callSchema.shape.protocol,
  status: z.enum(["completed", "failed", "blocked", "pending-approval"]).optional(),
  limit: z.preprocess(value => typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value,
    z.number().int().min(1).max(10_256)).optional(),
});
export const hostLinkTargets = ["mcp-json", "cursor", "zed", "skills"] as const;
export const hostLinksSchema = z.strictObject({
  targetDir: filePath, targets: z.array(z.enum(hostLinkTargets)).min(1).max(hostLinkTargets.length),
  packageIds: z.array(text.max(128)).max(1000).optional(),
});
export const applyHostLinksSchema = hostLinksSchema.extend({
  overwrite: z.boolean().optional(), expectedPlan: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type HostLinksRequest = z.input<typeof hostLinksSchema>;
export type ApplyHostLinksRequest = z.input<typeof applyHostLinksSchema>;
export interface DoctorReport { status: PackageHealthStatus; packages: PackageHealthReport[] }
export interface VerifyReport { status: PackageVerificationReport["status"]; packages: PackageVerificationReport[] }
export type VerifyRequest = z.input<typeof verifyRequestSchema>;
export type IngestRequest = z.input<typeof ingestSchema>;
export type DeconstructRequest = z.input<typeof deconstructSchema>;
export type HubInstallRequest = z.input<typeof hubInstallSchema>;
export type CdpPreviewRequest = z.input<typeof cdpPreviewSchema>;
export interface CdpTrafficPreview {
  traceCount: number;
  operations: { method: string; pathTemplate: string; count: number }[];
}
export type CallRequest = Omit<z.input<typeof callSchema>, "args"> & { args?: Inputs };
export type ExportRequest = z.input<typeof exportSchema>;
export type DeconstructProgress = {
  id: string; appPath: string;
} & ({ stage: "started" | "completed" | "failed" } |
  { stage: "probe"; layer: EvidenceLayer; status: "running" | ProbeStatus; summary?: {
    count: number; capabilities: Pick<Capability, "id" | "name" | "evidence">[];
  } });

export interface RunningAppsResult {
  apps: RunningApp[];
  accessibilityTrusted: boolean | null;
  errors: string[];
}

export function parseRequest<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (parsed.success) return parsed.data;
  throw new DaemonRequestError(400, parsed.error.issues.map(issue =>
    (issue.path.length ? issue.path.join(".") + ": " : "") + issue.message).join("; "));
}

export function requirePackage(registry: PackageRegistry, id: string): ConnectPackage {
  assertPackageId(id);
  const pkg = registry.get(id);
  if (!pkg) throw new DaemonRequestError(404, "Unknown package: " + id);
  return pkg;
}

export function validateExposures(packages: readonly ConnectPackage[]): void {
  gatewayCommands(packages, "mcp", true);
  gatewayCommands(packages, "acp");
  gatewayCommands(packages, "openapi", true);
}

export async function doctorPackages(registry: PackageRegistry, options?: PackageHealthOptions, signal?: AbortSignal): Promise<DoctorReport> {
  const packages: PackageHealthReport[] = [];
  const catalog = registry.list();
  for (const pkg of catalog) {
    signal?.throwIfAborted();
    packages.push(await verifyPackageHealth(pkg, { ...options, packages: catalog }));
  }
  return { status: packages.some(pkg => pkg.status === "broken") ? "broken" :
    packages.some(pkg => pkg.status === "degraded") ? "degraded" : "healthy", packages };
}

export function doctorPackage(registry: PackageRegistry, id: string, options?: PackageHealthOptions): Promise<PackageHealthReport> {
  return verifyPackageHealth(requirePackage(registry, id), { ...options, packages: registry.list() });
}

export async function verifyPackages(registry: PackageRegistry, request?: VerifyRequest, context?: DriverExecutionContext,
  signal = context?.signal): Promise<VerifyReport> {
  const { liveReadOnly } = parseRequest(verifyRequestSchema, request === undefined ? {} : request);
  const catalog = registry.list();
  const packages: PackageVerificationReport[] = [];
  signal?.throwIfAborted();
  for (const pkg of catalog) {
    packages.push(await verifyPackageContracts(pkg, { ...context, packages: catalog, liveReadOnly, signal }));
  }
  return { status: packages.some(pkg => pkg.status === "failed") ? "failed" :
    packages.some(pkg => pkg.status === "partial") ? "partial" : "passed", packages };
}

export async function verifyPackage(registry: PackageRegistry, id: string, request?: VerifyRequest,
  context?: DriverExecutionContext): Promise<PackageVerificationReport> {
  const { liveReadOnly } = parseRequest(verifyRequestSchema, request === undefined ? {} : request);
  return verifyPackageContracts(requirePackage(registry, id), { ...context, packages: registry.list(), liveReadOnly });
}

export function planHostLinks(registry: PackageRegistry, value: HostLinksRequest, cliLaunch?: ClientConfigOptions["cliLaunch"]) {
  const { targetDir, targets, packageIds } = parseRequest(hostLinksSchema, value);
  const packages = packageIds ? [...new Set(packageIds)].map(id => requirePackage(registry, id)) : registry.list();
  try {
    return planHostProjectLinks(packages, {
      targetDir, targets, stateDir: registry.stateDir, cliCommand: cliLaunch?.command ?? "ec", cliArgsPrefix: cliLaunch?.args,
    });
  } catch (error) { throw new DaemonRequestError(422, errorMessage(error)); }
}

export function applyHostLinks(registry: PackageRegistry, value: ApplyHostLinksRequest, cliLaunch?: ClientConfigOptions["cliLaunch"]) {
  const { overwrite, expectedPlan, ...planRequest } = parseRequest(applyHostLinksSchema, value);
  const plan: HostProjectLinkPlan = planHostLinks(registry, planRequest, cliLaunch);
  if (expectedPlan && expectedPlan !== createHash("sha256").update(JSON.stringify(plan)).digest("hex")) {
    throw new DaemonRequestError(409, "Host link plan changed; generate a fresh preview");
  }
  try { return applyHostProjectLinks(plan, { overwrite }); }
  catch (error) { throw new DaemonRequestError(409, errorMessage(error)); }
}

export function fingerprintCapability(capability: Capability, pkg?: ConnectPackage,
  resolvePackage?: (id: string) => ConnectPackage | undefined): string {
  let definition: unknown = capability;
  if (pkg && capability.binding.type === "pipeline") {
    const packages = resolvePipelinePackages(pkg, capability.id, resolvePackage);
    const pending = [{ packageId: pkg.id, capabilityId: capability.id }];
    const seen = new Set<string>();
    const entries = [];
    while (pending.length) {
      const { packageId, capabilityId } = pending.pop()!;
      const key = packageId + ":" + capabilityId;
      if (seen.has(key)) continue;
      seen.add(key);
      const owner = packages.get(packageId)!;
      const target = owner.capabilities.find(cap => cap.id === capabilityId)!;
      entries.push({ packageId, sessionStrategy: owner.sessionStrategy, capability: target });
      if (target.binding.type === "pipeline") for (const step of target.binding.steps) {
        pending.push({ packageId: step.packageId ?? packageId, capabilityId: step.capabilityId });
      }
    }
    definition = entries;
  }
  return createHash("sha256").update(JSON.stringify(definition, (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest("hex");
}

export async function callCapability(registry: PackageRegistry, dispatcher: DriverDispatcher, guard: SafetyGuard,
  request: CallRequest, context: DriverExecutionContext = {}): Promise<DriverExecutionResult> {
  request = parseRequest(callSchema, request);
  const protocol = request.protocol ?? "http";
  const pkg = requirePackage(registry, request.packageId);
  const capability = pkg.capabilities.find(item => item.id === request.capabilityId);
  if (!capability) throw new DaemonRequestError(404, "Unknown capability: " + request.capabilityId);
  const resolvePackage = (id: string) => registry.get(id);
  const fingerprint = fingerprintCapability(capability, pkg, resolvePackage);
  if (request.expectedCapability && request.expectedCapability !== fingerprint) {
    throw new DaemonRequestError(409, "Capability changed; refresh its definition before calling it");
  }
  const exposed = (value: ConnectPackage) =>
    protocol === "http" || protocol === "studio" || Boolean(value.exposedProtocols[protocol]);
  if (!exposed(pkg)) throw new DaemonRequestError(403, protocol.toUpperCase() + " exposure is disabled for " + pkg.id);
  const currentPackage = () => {
    const current = registry.get(pkg.id);
    const target = current?.capabilities.find(cap => cap.id === capability.id);
    return current && target && exposed(current) &&
      fingerprintCapability(target, current, resolvePackage) === fingerprint ? current : undefined;
  };
  return guard.execute({
    packageId: pkg.id, capability, args: request.args ?? {}, protocol, dryRun: request.dryRun,
    approveOnce: request.approveDestructive, signal: context.signal, isCurrent: () => !!currentPackage(),
  }, async args => {
    const current = currentPackage();
    if (!current) throw new Error("Capability changed while the call was pending; retry against the current package");
    return dispatcher.executeCapability(current, capability.id, args, { ...context, resolvePackage, dryRun: request.dryRun });
  });
}

const specLimit = 8 * 1024 * 1024;
async function openApiSource(fileOrUrl: string, cwd: string | undefined, signal: AbortSignal): Promise<string> {
  if (/^https?:\/\//i.test(fileOrUrl)) {
    const res = await fetch(fileOrUrl, { signal, headers: { accept: "application/json, application/yaml, text/yaml" } });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error("OpenAPI download failed: HTTP " + res.status);
    }
    return responseText(res, specLimit);
  }
  const file = resolve(cwd ?? process.cwd(), fileOrUrl);
  const info = await stat(file);
  if (!info.isFile() || info.size > specLimit) throw new Error("Expected an OpenAPI file of at most 8 MiB");
  const source = await readFile(file, { signal, encoding: "utf8" });
  if (Buffer.byteLength(source) > specLimit) throw new Error("OpenAPI file exceeds 8 MiB");
  return source;
}

export async function ingestPackage(registry: PackageRegistry, value: IngestRequest, context: DriverExecutionContext = {}): Promise<ConnectPackage> {
  const job = parseRequest(ingestSchema, value);
  if (job.id) assertPackageId(job.id);
  const timeout = AbortSignal.timeout(120_000);
  const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
  const common = { id: job.id, cwd: job.cwd ?? context.cwd, signal, timeoutMs: context.timeoutMs };
  let pkg: ConnectPackage;
  try {
    switch (job.kind) {
      case "cli": pkg = await ingestCli(job.binary, { ...common, discoverSubcommands: job.discoverSubcommands }); break;
      case "mcp": pkg = await ingestMcp({ ...common, transport: job.transport, endpoint: job.endpoint, args: job.args, env: job.env }); break;
      case "acp": pkg = await ingestAcp({ ...common, command: job.command, args: job.args }); break;
      case "openapi": {
        const source = await openApiSource(job.fileOrUrl, common.cwd, signal);
        pkg = ingestOpenApi(source, job.baseUrl);
        if (job.id !== undefined) pkg = { ...pkg, id: job.id };
        break;
      }
    }
    signal.throwIfAborted();
  } catch (error) { throw new DaemonRequestError(422, errorMessage(error)); }
  return job.register ? registry.register(pkg) : checkPackage(pkg);
}

export async function deconstructPackage(registry: PackageRegistry, value: DeconstructRequest, context: DriverExecutionContext = {},
  progress?: (event: DeconstructProgress) => void): Promise<DeconstructResult> {
  const request = parseRequest(deconstructSchema, value);
  const cwd = context.cwd ?? process.cwd();
  const id = request.requestId ?? randomUUID(), appPath = resolve(cwd, request.appPath);
  progress?.({ id, appPath, stage: "started" });
  const options: DeconstructOptions = {
    appPath, pid: request.pid, cdpPort: request.cdpPort, axProbeBinaryPath: context.axProbeBinaryPath,
    sqlitePaths: request.sqlitePaths?.map(path => resolve(cwd, path)),
    plistPaths: request.plistPaths?.map(path => resolve(cwd, path)),
    timeoutMs: context.timeoutMs, signal: context.signal,
    onProbeProgress: (layer, status, report) => progress?.({ id, appPath, stage: "probe", layer, status,
      ...(report && { summary: { count: report.capabilities.length, capabilities: report.capabilities.slice(0, 4)
        .map(({ id, name, evidence }) => ({ id, name, evidence: evidence.slice(0, 3) })) } }),
    }),
  };
  try {
    const result = await deconstructTarget(options).catch(error => { throw new DaemonRequestError(422, errorMessage(error)); });
    context.signal?.throwIfAborted();
    if (request.registerDraft) result.draftPackage = await registry.register(result.draftPackage);
    progress?.({ id, appPath, stage: "completed" });
    return result;
  } catch (error) {
    progress?.({ id, appPath, stage: "failed" });
    throw error;
  }
}

export async function installHubTemplate(registry: PackageRegistry, request: HubInstallRequest, context: DriverExecutionContext): Promise<ConnectPackage> {
  const { templateId, id, name, cwd, dbPath, vaultDir, blenderPath, sofficePath, exposeProtocols } = request;
  const template = getHubTemplate(templateId);
  if (!template) throw new DaemonRequestError(404, "Unknown ConnectHub template: " + templateId);
  if (template.platform && template.platform !== process.platform) {
    throw new DaemonRequestError(422, "This ConnectHub template requires macOS");
  }
  if (id !== undefined) assertPackageId(id);
  const directory = resolve(context.cwd ?? process.cwd(), cwd ?? ".");
  let pkg: ConnectPackage;
  try {
    pkg = materializeHubTemplate(templateId, { id, name, cwd: directory, dbPath: dbPath && resolve(directory, dbPath),
      vaultDir, blenderPath: blenderPath && resolve(directory, blenderPath), sofficePath: sofficePath && resolve(directory, sofficePath) });
  } catch (error) { throw new DaemonRequestError(422, errorMessage(error)); }
  context.signal?.throwIfAborted();
  return registry.register({ ...pkg, exposedProtocols: { cli: true, mcp: false, acp: false, ...exposeProtocols } }, { createOnly: true });
}

export async function previewCdpTraffic(request: CdpPreviewRequest, signal?: AbortSignal): Promise<CdpTrafficPreview> {
  const traces = await captureCdpHttpTraces({ ...request, signal, metadataOnly: true })
    .catch(error => {
      signal?.throwIfAborted();
      const message = error instanceof SyntaxError || (error instanceof TypeError && "input" in error)
        ? "Invalid response from the local CDP listener" : errorMessage(error);
      throw new DaemonRequestError(422, message);
    });
  const operations = new Map<string, CdpTrafficPreview["operations"][number]>();
  for (const { method, route } of traces) {
    const key = method + " " + route;
    const existing = operations.get(key);
    if (existing) existing.count++;
    else operations.set(key, { method, pathTemplate: route, count: 1 });
  }
  return { traceCount: traces.length, operations: [...operations.values()] };
}

export async function getRunningApps(context: DriverExecutionContext = {}): Promise<RunningAppsResult> {
  const [apps, permission] = await Promise.all([
    runAxProbe<RunningApp[]>("list-apps", [], context),
    runAxProbe<{ trusted: boolean }>("check-permission", [], context),
  ].map(work => work.catch(error => ({ ok: false, output: null, error: errorMessage(error) }))));
  const validApps = apps.ok && Array.isArray(apps.output);
  const permissionData = permission.output;
  const trusted = permission.ok && permissionData && typeof permissionData === "object" &&
    "trusted" in permissionData && typeof permissionData.trusted === "boolean"
    ? permissionData.trusted : null;
  return {
    apps: validApps ? apps.output as RunningApp[] : [], accessibilityTrusted: trusted,
    errors: [
      ...(!validApps ? ["list-apps: " + (apps.error ?? "Invalid probe response")] : []),
      ...(trusted === null ? ["check-permission: " + (permission.error ?? "Invalid probe response")] : []),
    ],
  };
}

export function exportPackage(registry: PackageRegistry, value: ExportRequest) {
  const { packageId, outDir, target } = parseRequest(exportSchema, value);
  return exportStandalonePackage(requirePackage(registry, packageId), { outDir, target, bundlePackages: registry.list() });
}
