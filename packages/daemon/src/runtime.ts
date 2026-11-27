import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { exportStandalonePackage, readVerifiedToolkitCatalog, recoverStandaloneToolkit } from "@everything-connect/codegen";
import { captureCdpHttpTraces, deconstructTarget, verifyPackageContracts, verifyPackageHealth, type DeconstructOptions, type DeconstructResult,
  type PackageHealthOptions, type PackageHealthReport, type PackageHealthStatus, type PackageVerificationReport, type ProbeStatus } from "@everything-connect/deconstructor";
import {
  DriverDispatcher, resolveAxProbe, resolveVisionOcr, responseText, runAxProbe,
  type DriverExecutionContext, type DriverExecutionResult, type RunningApp,
} from "@everything-connect/drivers";
import {
  canonicalJson, errorMessage, fingerprintResolvedCapability, getSchemaCacheStats, resolvePipelinePackages, sha256Hex,
  type Capability, type ConnectPackage, type EvidenceLayer, type Inputs, type SchemaCacheStats,
} from "@everything-connect/ir";
import { applyHostProjectLinks, gatewayCommands, getHubTemplate, ingestAcp, ingestCli, ingestMcp, ingestOpenApi,
  materializeHubTemplate, planHostProjectLinks, type HostProjectLinkPlan } from "@everything-connect/transpilers";
import type { ClientConfigOptions } from "./client-configs.js";
import { callProtocol, type CallJoinSelection } from "./call-join.js";
import { taskReceiptStates, type ReceiptStore, type TaskReceipt } from "./receipt-store.js";
import type { ReceiptOutcome } from "./receipt-outcome.js";
import { TaskReceiptError } from "./request-error.js";
import { jobRootRevision } from "./receipt-job-monitors.js";
import { assertPackageId, checkPackage, DaemonRequestError, PackageRegistry, type QuarantinedPackage } from "./registry.js";
import { AuditAdmissionError, AuditPersistenceError, SafetyGuard } from "./safety-guard.js";
import { receiptReference } from "./receipt-identity.js";
import type { AdmissionObserver } from "./call-receipt.js";

const text = z.string().min(1);
const filePath = z.string().min(1).max(4096).refine(value => value.trim().length > 0 && !value.includes("\0"), "Expected a local path");
const options = { id: text.optional(), register: z.boolean().optional(), cwd: text.optional() };
const argv = z.array(z.string()).max(1024).optional();
const env = z.record(z.string(), z.string()).optional();
export const ingestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...options, kind: z.literal("cli"), binary: text, entryFile: filePath.optional(), discoverSubcommands: z.boolean().optional() }),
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
  protocol: callProtocol.optional(),
  expectedCapability: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  idempotencyKey: z.string().min(1).max(256).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
  forceRetryUnknown: z.boolean().optional(),
  retryOf: z.string().min(1).max(128).optional(),
  joinWaitMs: z.number().int().min(1).max(2_147_483_647).optional(),
  retainResult: z.boolean().optional(),
});
export const receiptKeySchema = callSchema.pick({ packageId: true, capabilityId: true, idempotencyKey: true }).required();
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
export const receiptStateSchema = z.enum(taskReceiptStates);
const toolkitRecoverySchema = z.strictObject({ sourceDir: filePath, outDir: filePath.optional(), exact: z.boolean().optional() })
  .refine(request => !request.exact || request.outDir !== undefined, "An exact copy requires a separate destination");
export type ToolkitRecoveryRequest = z.input<typeof toolkitRecoverySchema>;
const sha256Digest = z.string().regex(/^[a-f0-9]{64}$/, "Expected a SHA-256 revision");
const membershipBackupSchema = z.strictObject({ installationId: z.uuid(), outDir: filePath });
export type MembershipBackupRequest = z.input<typeof membershipBackupSchema>;
export const installationVerificationSchema = z.strictObject({
  installationId: z.uuid(), sourceDir: filePath.optional(), backupFile: filePath.optional(), repair: z.boolean().optional(), expectedPlanRevision: sha256Digest.optional(),
});
export type InstallationVerificationRequest = z.input<typeof installationVerificationSchema>;
export const toolkitImportSchema = z.strictObject({ sourceDir: filePath, apply: z.boolean().optional(),
  expectedCatalogRevision: sha256Digest.optional(), expectedToolkitRevision: sha256Digest.optional() });
export type ToolkitImportRequest = z.input<typeof toolkitImportSchema>;
export type ToolkitImportResult = Awaited<ReturnType<typeof importToolkit>>;
export const toolkitRemovalSchema = z.strictObject({ installationId: z.uuid(), apply: z.boolean().optional(), expectedPlanRevision: sha256Digest.optional() });
export type ToolkitRemovalRequest = z.input<typeof toolkitRemovalSchema>;
export const toolkitUpgradeSchema = toolkitRemovalSchema.extend({ sourceDir: filePath.optional(), expectedToolkitRevision: sha256Digest.optional(), keepPrevious: z.boolean().optional() });
export type ToolkitUpgradeRequest = z.input<typeof toolkitUpgradeSchema>;
export type ToolkitRollbackRequest = ToolkitUpgradeRequest;
export const auditFilterSchema = z.strictObject({
  auditId: text.max(128).optional(), receiptId: text.max(128).optional(), capabilityId: text.max(256).optional(),
  packageId: text.max(128).optional(),
  protocol: callSchema.shape.protocol,
  status: z.enum(["completed", "failed", "blocked", "pending-approval"]).optional(),
  limit: z.preprocess(value => typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value,
    z.number().int().min(1).max(10_256)).optional(),
});
export const auditSelectionSchema = auditFilterSchema.omit({ limit: true }).extend({
  auditId: text.max(128), entryRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export const hostLinkTargets = [
  "mcp-json", "cursor", "zed", "skills",
  "antigravity", "claude-desktop", "codex", "tool-schemas",
] as const;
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
export type CallResult = DriverExecutionResult & { auditId?: string; auditSource?: "writer-checkpoint"; receiptId?: string; receiptState?: ReceiptOutcome["state"];
  receiptStorage?: "session"; receiptStoreUnavailable?: true; resultRetained?: boolean; deduplicated?: boolean; joined?: true };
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

export interface KernelStatus {
  ok: boolean;
  nodeVersion: string;
  platform: string;
  supportedIrVersions: readonly ["1.0", "2.0"];
  schemaCache: SchemaCacheStats;
  probes: {
    axProbe: { path: string; available: boolean };
    visionOcr: { path: string; available: boolean };
  };
  registry: {
    stateDir: string;
    packageCount: number;
    v1Count: number;
    v2Count: number;
    quarantinedCount: number;
    quarantined: QuarantinedPackage[];
  };
}

export async function getKernelStatus(registry: PackageRegistry, context: DriverExecutionContext = {}): Promise<KernelStatus> {
  await registry.refresh(true);
  const packages = registry.listPackageSummaries();
  const quarantined = registry.listQuarantined();
  const safeResolve = (fn: () => string) => {
    try { return fn(); } catch { return ""; }
  };
  const axPath = safeResolve(() => resolveAxProbe(context));
  const ocrPath = safeResolve(() => resolveVisionOcr(context));
  const checkExec = async (p: string) => {
    if (!p) return false;
    try {
      const info = await stat(p);
      if (!info.isFile()) return false;
      if (process.platform !== "win32") await access(p, constants.X_OK);
      return true;
    } catch { return false; }
  };
  const [axOk, ocrOk] = await Promise.all([checkExec(axPath), checkExec(ocrPath)]);
  return {
    ok: quarantined.length === 0 && (process.platform !== "darwin" || axOk) && (process.platform !== "win32" || axOk),
    nodeVersion: process.version,
    platform: process.platform,
    supportedIrVersions: ["1.0", "2.0"],
    schemaCache: getSchemaCacheStats(),
    probes: {
      axProbe: { path: axPath, available: axOk },
      visionOcr: { path: ocrPath, available: ocrOk },
    },
    registry: {
      stateDir: registry.stateDir,
      packageCount: packages.length,
      v1Count: packages.filter(p => p.irVersion === "1.0").length,
      v2Count: packages.filter(p => p.irVersion === "2.0").length,
      quarantinedCount: quarantined.length,
      quarantined,
    },
  };
}

export function parseRequest<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (parsed.success) return parsed.data;
  throw new DaemonRequestError(400, parsed.error.issues.map(issue =>
    (issue.path.length ? issue.path.join(".") + ": " : "") + issue.message).join("; "));
}

export function requirePackage(registry: PackageRegistry, id: string): ConnectPackage {
  assertPackageId(id);
  if (registry.needsRefresh) throw new DaemonRequestError(503, "The package registry could not be refreshed");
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
  if (registry.needsRefresh) await registry.refresh();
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
  if (registry.needsRefresh) await registry.refresh();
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
  if (registry.needsRefresh) throw new DaemonRequestError(503, "The package registry could not be refreshed");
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
  if (pkg && capability.binding.type === "pipeline") {
    const packages = resolvePipelinePackages(pkg, capability.id, resolvePackage);
    return fingerprintResolvedCapability(capability, packages.get(pkg.id), id => packages.get(id));
  }
  return fingerprintResolvedCapability(capability);
}

export function findCapabilityOrThrow(pkg: ConnectPackage, capabilityId: string): Capability {
  const exact = pkg.capabilities.find(item => item.id === capabilityId);
  if (exact) return exact;
  const targetTokens = capabilityId.toLowerCase().split(/[-_.\s]+/).filter(Boolean);
  const scored = pkg.capabilities
    .map(cap => {
      const idLower = cap.id.toLowerCase();
      const hits = targetTokens.reduce((acc, tok) => acc + (idLower.includes(tok) ? 1 : 0), 0);
      return { id: cap.id, score: hits + (idLower.includes(capabilityId.toLowerCase()) ? 3 : 0) };
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, 5)
    .map(item => item.id);
  const hint = scored.length ? ` (Did you mean: ${scored.join(", ")}?)` : "";
  throw new DaemonRequestError(404, "Unknown capability: " + capabilityId + hint);
}

function callTarget(registry: PackageRegistry, request: CallRequest, fingerprintRequired = false) {
  const protocol = request.protocol ?? "http";
  const pkg = requirePackage(registry, request.packageId);
  const capability = findCapabilityOrThrow(pkg, request.capabilityId);
  const resolvePackage = (id: string) => registry.get(id);
  const fingerprint = fingerprintCapability(capability, pkg, resolvePackage);
  if (request.expectedCapability && request.expectedCapability !== fingerprint) {
    throw new DaemonRequestError(409, "Capability changed; refresh its definition before calling it");
  }
  const exposed = (value: ConnectPackage) =>
    protocol === "http" || protocol === "studio" || Boolean(value.exposedProtocols[protocol]);
  if (!exposed(pkg)) throw new DaemonRequestError(403, protocol.toUpperCase() + " exposure is disabled for " + pkg.id);

  const requestFingerprint = fingerprintRequired || request.idempotencyKey || request.retainResult ? sha256Hex(canonicalJson({
    fingerprint, dryRun: Boolean(request.dryRun), args: request.args ?? {},
  })) : undefined;
  let checkedVersion = registry.catalogVersion;
  let checkedPackage: ConnectPackage | undefined = pkg;
  const currentPackage = () => {
    if (checkedVersion === registry.catalogVersion) return checkedPackage;
    const current = registry.get(pkg.id);
    const target = current?.capabilities.find(cap => cap.id === capability.id);
    checkedPackage = current && target && exposed(current) && current.sessionStrategy === pkg.sessionStrategy &&
      fingerprintCapability(target, current, resolvePackage) === fingerprint ? current : undefined;
    checkedVersion = registry.catalogVersion;
    return checkedPackage;
  };
  return { protocol, pkg, capability, fingerprint, requestFingerprint, currentPackage, resolvePackage };
}

async function existingCallResult(registry: PackageRegistry, request: CallRequest, sessionOnly: boolean,
  prior: TaskReceipt, currentPackage: () => ConnectPackage | undefined, joined: boolean, signal?: AbortSignal): Promise<CallResult> {
  if (request.joinWaitMs !== undefined || registry.needsRefresh) {
    try { await registry.refresh(); } catch { throw new TaskReceiptError(503, "Cannot recheck the registered capability for this receipt", prior.id, prior.state); }
  }
  signal?.throwIfAborted();
  if (!currentPackage()) throw new TaskReceiptError(409, "Capability changed before the existing result could be returned", prior.id, prior.state);
  if (prior.state === "completed") {
    const cached = prior.cachedResult as DriverExecutionResult | undefined;
    if (cached?.ok === true) return { ...cached, receiptId: prior.id, receiptState: "completed", deduplicated: true,
      ...(sessionOnly && { receiptStorage: "session" }), ...(request.retainResult && { resultRetained: true }), ...(joined && { joined: true }) };
    throw new TaskReceiptError(409, "Call already completed (receipt " + prior.id + "); its result is unavailable for replay", prior.id, prior.state);
  }
  if (prior.state === "unknown") {
    throw new TaskReceiptError(409,
      "Previous call with idempotencyKey '" + request.idempotencyKey + "' ended in 'unknown' state (receipt " + prior.id +
      "); verify external state and set retryOf to that receipt ID. Unscoped forceRetryUnknown is limited to the first retry", prior.id, prior.state);
  }
  if (prior.state === "failed" || prior.state === "cancelled") {
    throw new TaskReceiptError(409, (request.joinWaitMs !== undefined ? "The matching call" : "The reviewed retry") + " already ended in '" + prior.state + "' state (receipt " + prior.id + ")", prior.id, prior.state);
  }
  throw new TaskReceiptError(409, "A call with idempotencyKey '" + request.idempotencyKey + "' is already in flight (receipt " + prior.id + ")", prior.id, prior.state);
}

const followCallSchema = callSchema.omit({ approveDestructive: true, retryOf: true, forceRetryUnknown: true })
  .required({ joinWaitMs: true, idempotencyKey: true });

/** Read only the selected attempt. This path has no dispatcher, admission or key lookup. */
export async function followCall(registry: PackageRegistry, store: ReceiptStore, selection: CallJoinSelection,
  body: CallRequest, signal: AbortSignal, readOnlyPath?: string): Promise<CallResult> {
  const request = parseRequest(followCallSchema, body);
  let target: ReturnType<typeof callTarget>;
  try {
    await registry.refresh();
    signal.throwIfAborted();
    target = callTarget(registry, request);
  } catch (error) {
    signal.throwIfAborted();
    throw new TaskReceiptError(error instanceof DaemonRequestError ? error.status : 503,
      errorMessage(error), selection.receiptId);
  }
  if (target.requestFingerprint !== selection.requestFingerprint || target.protocol !== selection.protocol ||
      target.pkg.sessionStrategy !== selection.sessionStrategy) {
    throw new TaskReceiptError(409, "Call arguments, protocol or capability changed since this receipt was selected", selection.receiptId);
  }
  const prior = await store.waitForExecution({
    id: selection.receiptId, packageId: target.pkg.id, capabilityId: target.capability.id, protocol: selection.writerProtocol,
    dryRun: Boolean(request.dryRun), idempotencyKey: request.idempotencyKey, requestFingerprint: target.requestFingerprint,
    createdAt: selection.createdAt, state: selection.state,
  }, request.joinWaitMs, signal, readOnlyPath);
  return existingCallResult(registry, request, !readOnlyPath && store.sessionOnly, prior, target.currentPackage, true, signal);
}

export function callCapability(registry: PackageRegistry, dispatcher: DriverDispatcher, guard: SafetyGuard,
  request: CallRequest, context?: DriverExecutionContext, receiptStore?: ReceiptStore, onAdmission?: AdmissionObserver): Promise<CallResult>;
export function callCapability(registry: PackageRegistry, dispatcher: DriverDispatcher, guard: SafetyGuard,
  request: CallRequest, context: DriverExecutionContext, receiptStore: ReceiptStore, selectJoin: true): Promise<CallResult | { joinReceipt: CallJoinSelection }>;
export async function callCapability(registry: PackageRegistry, dispatcher: DriverDispatcher, guard: SafetyGuard,
  request: CallRequest, context: DriverExecutionContext = {}, receiptStore?: ReceiptStore, observe?: true | AdmissionObserver): Promise<CallResult | { joinReceipt: CallJoinSelection }> {
  request = parseRequest(callSchema, request);
  const onAdmission = typeof observe === "function" ? observe : undefined;
  if (registry.needsRefresh) await registry.refresh();
  if (request.forceRetryUnknown && !request.idempotencyKey) throw new DaemonRequestError(400, "forceRetryUnknown requires an idempotency key");
  if (request.retryOf !== undefined && !request.idempotencyKey) throw new DaemonRequestError(400, "retryOf requires an idempotency key");
  if (request.joinWaitMs !== undefined && !request.idempotencyKey) throw new DaemonRequestError(400, "joinWaitMs requires an idempotency key");
  const { protocol, pkg, capability, fingerprint, requestFingerprint, currentPackage, resolvePackage } = callTarget(registry, request, !!onAdmission);
  if (onAdmission && (!receiptStore || receiptStore.sessionOnly)) throw new DaemonRequestError(503, "An admission reference requires persistent task receipts");
  if (request.idempotencyKey && !receiptStore) throw new DaemonRequestError(503, "Idempotent calls require a receipt store");
  if (request.retainResult && (!receiptStore || receiptStore.sessionOnly)) throw new DaemonRequestError(503, "Saving a call result requires a persistent receipt store");
  let claim: ReturnType<ReceiptStore["claim"]> | undefined;
  try {
    claim = await receiptStore?.reserveExecution({
      packageId: pkg.id, capabilityId: capability.id, protocol, dryRun: request.dryRun,
      idempotencyKey: request.idempotencyKey, requestFingerprint, retainResult: request.retainResult, durable: !!onAdmission,
    }, request.forceRetryUnknown, request.retryOf, context.signal, async () => {
      await registry.refresh(); context.signal?.throwIfAborted();
      if (!currentPackage()) throw new DaemonRequestError(409, "Capability changed while waiting to reserve a task receipt");
    }, request.joinWaitMs !== undefined);
  } catch (error) {
    context.signal?.throwIfAborted();
    if (error instanceof DaemonRequestError) throw error;
    throw new DaemonRequestError(503, "Could not reserve a task receipt: " + errorMessage(error));
  }
  if (claim && !claim.created) {
    let prior = claim.receipt, joined = false;
    context.signal?.throwIfAborted();
    if (prior.requestFingerprint && prior.requestFingerprint !== requestFingerprint) {
      throw new TaskReceiptError(409, "Idempotency key '" + request.idempotencyKey + "' was already used with different arguments or capability definition", prior.id, prior.state);
    }
    if (onAdmission) {
      if (!prior.requestFingerprint) throw new TaskReceiptError(409, "The original receipt has no request fingerprint for handoff", prior.id, prior.state);
      onAdmission(receiptReference({ ...prior, idempotencyKey: request.idempotencyKey }), "matched");
    }
    if (request.joinWaitMs !== undefined) {
      if (!prior.requestFingerprint) throw new TaskReceiptError(409, "The original receipt has no request fingerprint for joining", prior.id, prior.state);
      if (prior.state === "accepted" || prior.state === "dispatched") {
        if (observe === true) return { joinReceipt: {
          version: 1, receiptId: prior.id, createdAt: prior.createdAt, state: prior.state, writerProtocol: prior.protocol,
          protocol, sessionStrategy: pkg.sessionStrategy, requestFingerprint: prior.requestFingerprint,
        } };
        prior = await receiptStore!.waitForExecution(prior, request.joinWaitMs, context.signal ?? AbortSignal.any([])); joined = true;
      }
    }
    const result = await existingCallResult(registry, request, Boolean(receiptStore?.sessionOnly), prior, currentPackage, joined, context.signal);
    if (receiptStore?.locationUnavailable) throw new TaskReceiptError(503, "The selected receipt's original database is no longer at its opened path", prior.id, prior.state, undefined, true);
    return result;
  }

  const receipt = claim?.receipt;
  const dispatch = receipt && receiptStore?.prepareDispatch(receipt, request.retainResult || !!onAdmission);
  let resultRetained: boolean | undefined;
  let dispatchedWrite = false;
  const recordOutcome = async (outcome: ReceiptOutcome) => {
    if (!receipt || !receiptStore) return;
    try {
      const phase = dispatch?.confirmed ? "dispatched" : "accepted";
      if (request.retainResult) resultRetained = await receiptStore.finishExecution(receipt, phase, outcome, { waitForWriter: true, reportRetention: true });
      else await receiptStore.finishExecution(receipt, phase, outcome, { waitForWriter: true, durable: !!onAdmission });
    } catch (error) {
      throw new TaskReceiptError(503, "Could not record " + outcome.state + " for task receipt " + receipt.id + ": " + errorMessage(error), receipt.id,
        undefined, undefined, receiptStore.locationUnavailable || undefined);
    }
  };
  let state: ReceiptOutcome["state"] | undefined;
  const classifyOutcome = (result: DriverExecutionResult): ReceiptOutcome["state"] => result.ok ? "completed" :
    dispatchedWrite || result.errorKind === "job_unknown" ? "unknown" : result.errorKind === "cancelled" ? "cancelled" : "failed";
  try {
    if (onAdmission && receipt) {
      context.signal?.throwIfAborted(); receiptStore!.verifyLocation();
      onAdmission(receiptReference(receipt), "created");
    }
    const result = await guard.execute({
      packageId: pkg.id, capability, args: request.args ?? {}, protocol, dryRun: request.dryRun,
      approveOnce: request.approveDestructive, signal: context.signal, isCurrent: () => !!currentPackage(), receiptId: receipt?.id,
      classifyOutcome,
      async onOutcome(result, observed) {
        state = observed ?? classifyOutcome(result);
        await recordOutcome({ state, errorKind: result.errorKind, error: result.error, durationMs: result.durationMs,
          ...(state === "completed" && (request.idempotencyKey || request.retainResult) ? { cachedResult: result } : {}) });
      },
    }, async args => {
      const current = currentPackage();
      if (!current) throw new Error("Capability changed while the call was pending; retry against the current package");
      return dispatcher.executeCapability(current, capability.id, args, { ...context, resolvePackage, dryRun: request.dryRun,
        async beforeDriverStart(entry) {
          await context.beforeDriverStart?.(entry);
          entry.signal.throwIfAborted();
          if (registry.needsRefresh || entry.sessionStage || entry.queued || (!request.dryRun && entry.safetyLevel !== "read-only")) await registry.refresh();
          entry.signal.throwIfAborted();
          if (!currentPackage()) throw new Error("Capability changed while the call was pending; refresh its definition");
          receiptStore?.verifyLocation();
          if (entry.sessionStage === "connect") return;
          if (dispatch && !dispatch.confirmed) {
            await dispatch.confirm(entry.signal, async () => {
              await registry.refresh(); entry.signal.throwIfAborted();
              if (!currentPackage()) throw new Error("Capability changed while waiting to dispatch the receipt");
            });
            entry.signal.throwIfAborted();
            if (!currentPackage()) throw new Error("Capability changed while the call was pending; refresh its definition");
            receiptStore?.verifyLocation();
          }
          if (!request.dryRun && entry.safetyLevel !== "read-only") dispatchedWrite = true;
        },
        async onJobAccepted(job) {
          if (receipt && receiptStore) await receiptStore.recordAcceptedJob(receipt.id, job);
          await context.onJobAccepted?.(job);
        },
        onJobMonitor: (receipt && receiptStore) || context.onJobMonitor ? async monitor => {
          const retain = receipt && receiptStore && await receiptStore.captureJobMonitor(receipt, jobRootRevision(pkg.id, pkg.sessionStrategy, fingerprint), monitor);
          const notified = await context.onJobMonitor?.(monitor);
          return async observation => {
            await retain?.(observation);
            await notified?.(observation);
          };
        } : undefined,
      });
    });
    return receipt ? { ...result, receiptId: receipt.id, receiptState: state, ...(receiptStore?.sessionOnly && { receiptStorage: "session" }),
      ...(receiptStore?.locationUnavailable && { receiptStoreUnavailable: true }),
      ...(resultRetained !== undefined && { resultRetained }) } : result;
  } catch (error) {
    if (state !== undefined) {
      if (receipt && error instanceof AuditPersistenceError) throw new TaskReceiptError(error.status, error.message, receipt.id, state, error.auditId,
        receiptStore?.locationUnavailable || undefined);
      throw error;
    }
    const cancelled = Boolean(context.signal?.aborted);
    const observed = dispatchedWrite ? "unknown" : cancelled ? "cancelled" : "failed";
    await recordOutcome({
      state: observed,
      errorKind: cancelled ? "cancelled" : "execution_failed",
      error: errorMessage(error),
    });
    if (receipt && error instanceof AuditAdmissionError) throw new TaskReceiptError(error.status, error.message, receipt.id, observed, undefined,
      receiptStore?.locationUnavailable || undefined);
    throw error;
  }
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
      case "cli": pkg = await ingestCli(job.binary, { ...common, entryFile: job.entryFile, discoverSubcommands: job.discoverSubcommands }); break;
      case "mcp": pkg = await ingestMcp({ ...common, transport: job.transport, endpoint: job.endpoint, args: job.args, env: job.env }); break;
      case "acp": pkg = await ingestAcp({ ...common, command: job.command, args: job.args }); break;
      case "openapi": {
        const source = await openApiSource(job.fileOrUrl, common.cwd, signal);
        pkg = ingestOpenApi(source, job.baseUrl, /^https?:\/\//i.test(job.fileOrUrl) ? job.fileOrUrl : undefined);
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
    throw new DaemonRequestError(422, `This ConnectHub template requires ${template.platform === "darwin" ? "macOS" : "Windows"}`);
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

export function exportPackage(registry: PackageRegistry, value: ExportRequest, signal?: AbortSignal) {
  const { packageId, outDir, target } = parseRequest(exportSchema, value);
  return exportStandalonePackage(requirePackage(registry, packageId), { outDir, target, bundlePackages: registry.list(), signal });
}

export function recoverToolkit(value: unknown, signal?: AbortSignal, cwd = process.cwd()) {
  const { sourceDir, outDir, exact } = parseRequest(toolkitRecoverySchema, value);
  return recoverStandaloneToolkit(resolve(cwd, sourceDir), { outDir: outDir && resolve(cwd, outDir), exact, signal });
}

async function verifiedSource(path: string, expected: string | undefined, signal?: AbortSignal) {
  const snapshot = await readVerifiedToolkitCatalog(path, signal).catch(error => {
    signal?.throwIfAborted();
    throw new DaemonRequestError(422, errorMessage(error));
  });
  if (expected !== undefined && expected !== snapshot.toolkitRevision) throw new DaemonRequestError(412, "Toolkit changed since preview");
  return snapshot;
}

export async function importToolkit(registry: PackageRegistry, value: unknown, signal?: AbortSignal, cwd = process.cwd()) {
  const request = parseRequest(toolkitImportSchema, value);
  const { integrity, packages, toolkitRevision } = await verifiedSource(resolve(cwd, request.sourceDir), request.expectedToolkitRevision, signal);
  const registration = await registry.registerBatch(packages, { preview: !request.apply, expectedCatalogRevision: request.expectedCatalogRevision,
    source: { rootId: integrity.packageId, toolkitRevision }, signal });
  return { ...registration, integrity, toolkitRevision };
}

export function uninstallToolkit(registry: PackageRegistry, value: unknown, signal?: AbortSignal) {
  const { installationId, apply, expectedPlanRevision } = parseRequest(toolkitRemovalSchema, value);
  return registry.uninstallToolkit(installationId, { apply, expectedPlanRevision, signal });
}

export function backupInstallation(registry: PackageRegistry, value: unknown, signal?: AbortSignal, cwd = process.cwd()) {
  const { installationId, outDir } = parseRequest(membershipBackupSchema, value);
  return registry.backupToolkitInstallation(installationId, resolve(cwd, outDir), signal);
}

export async function verifyInstallation(registry: PackageRegistry, value: unknown, signal?: AbortSignal, cwd = process.cwd()) {
  const { installationId, sourceDir, backupFile, repair, expectedPlanRevision } = parseRequest(installationVerificationSchema, value);
  const options = { repair, expectedPlanRevision, signal, backupFile: backupFile && resolve(cwd, backupFile) };
  if (!sourceDir) return registry.verifyToolkitInstallation(installationId, options);
  if (repair && expectedPlanRevision) {
    // A retry identifies an already committed transaction before trying to open the original directory again.
    const committed = await registry.replayInstallationRepair(installationId, expectedPlanRevision, signal);
    if (committed) return committed;
  }
  const installation = await registry.getToolkitInstallation(installationId, signal);
  let snapshot: Awaited<ReturnType<typeof verifiedSource>>;
  try {
    snapshot = await verifiedSource(resolve(cwd, sourceDir), undefined, signal);
    if (snapshot.toolkitRevision !== installation.toolkitRevision) {
      throw new DaemonRequestError(expectedPlanRevision === undefined ? 409 : 412, "Original toolkit manifest does not match this installation");
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (repair && expectedPlanRevision) {
      // Another writer can commit and the source can move between the first receipt lookup and this file read.
      const committed = await registry.replayInstallationRepair(installationId, expectedPlanRevision, signal, true);
      if (committed) return committed;
    }
    throw error;
  }
  const { integrity, toolkitRevision, packages } = snapshot;
  return registry.verifyToolkitInstallation(installationId, { ...options, original: { source: { rootId: integrity.packageId, toolkitRevision }, packages } });
}

export async function upgradeToolkit(registry: PackageRegistry, value: unknown, signal?: AbortSignal, cwd = process.cwd()) {
  const { installationId, sourceDir, apply, expectedPlanRevision, expectedToolkitRevision, keepPrevious } = parseRequest(toolkitUpgradeSchema, value);
  if (!sourceDir || expectedPlanRevision !== undefined || expectedToolkitRevision !== undefined) {
    const previous = await registry.findToolkitUpgrade(installationId, signal);
    if (previous) {
      if (expectedPlanRevision !== undefined && expectedPlanRevision !== previous.planRevision) throw new DaemonRequestError(412, "Committed upgrade has a different plan revision");
      if (expectedToolkitRevision !== undefined && expectedToolkitRevision !== previous.toolkitRevision) throw new DaemonRequestError(412, "Committed upgrade has a different toolkit revision");
      if (keepPrevious && !previous.rollbackPoint) throw new DaemonRequestError(412, "Committed upgrade did not retain the previous definitions");
      return previous;
    }
    if (!sourceDir) throw new DaemonRequestError(404, "No committed upgrade receipt for installation " + installationId);
  }
  const { integrity, packages, toolkitRevision } = await verifiedSource(resolve(cwd, sourceDir), expectedToolkitRevision, signal);
  return registry.upgradeBatch(installationId, packages, { rootId: integrity.packageId, toolkitRevision }, { apply, expectedPlanRevision, keepPrevious, signal });
}

export async function rollbackToolkit(registry: PackageRegistry, value: unknown, signal?: AbortSignal, cwd = process.cwd()) {
  const { installationId, sourceDir, ...conditions } = parseRequest(toolkitUpgradeSchema, value);
  const options = { ...conditions, signal };
  if (!sourceDir) return registry.rollbackToolkit(installationId, undefined, options);
  if (conditions.expectedPlanRevision !== undefined || conditions.expectedToolkitRevision !== undefined) {
    const previous = await registry.findToolkitUpgrade(installationId, signal);
    if (previous) return registry.rollbackToolkit(installationId, undefined, options);
  }
  const { integrity, toolkitRevision, packages } = await verifiedSource(resolve(cwd, sourceDir), conditions.expectedToolkitRevision, signal);
  return registry.rollbackToolkit(installationId, { source: { rootId: integrity.packageId, toolkitRevision }, packages }, options);
}
