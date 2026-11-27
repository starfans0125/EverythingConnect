import { maxDaemonEventBytes, notifyObservers } from "./notifications.js";
import { timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { lstat, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { synthesizeCapabilityInput } from "@everything-connect/deconstructor";
import { DriverDispatcher, untilAborted, type DriverDispatcherOptions, type DriverExecutionContext, type DriverLoad } from "@everything-connect/drivers";
import { errorMessage } from "@everything-connect/ir";
import {
  exportOpenApiSpec, exportSkillMarkdown, exportToolsManualMarkdown,
  listHubTemplates, McpGatewayServer, OpenApiGatewayServer,
} from "@everything-connect/transpilers";
import { generateClientConfigs, type ClientConfigOptions } from "./client-configs.js";
import { claimDiscovery, newToken, socketPath } from "./discovery.js";
import { closeServer, listen, requestJson, resolveStudioRoot, respond, serveStatic } from "./http.js";
import { callJoinHeader, decodeCallJoin } from "./call-join.js";
import { callReceiptHeader, callReceiptMediaType } from "./call-receipt.js";
import { ReceiptStore, sqliteBusy, type TaskReceipt } from "./receipt-store.js";
import { receiptWaitHeader } from "./receipt-wait.js";
import { receiptIdentitySchema, receiptReferenceSchema } from "./receipt-reference-schema.js";
import { selectedAudit } from "./audit-history.js";
import { auditCompactSelection } from "./audit-space.js";
import { studioReceiptFragment } from "./studio-receipt.js";
import type { JobWaitLoad } from "./receipt-job-watch.js";
import type { ReceiptWriteLoad } from "./receipt-write-wait.js";
import { TaskReceiptError } from "./request-error.js";
import { observeRecordedJob } from "./observe-job.js";
import { ToolkitOperations } from "./toolkit-operations.js";
import { DaemonRequestError, hasCode, PackageRegistry, packageRevision, type RegistryChange, type StateOptions } from "./registry.js";
import { watchPackageRegistry } from "./registry-watcher.js";
import {
  applyHostLinks, applyHostLinksSchema, auditFilterSchema, auditSelectionSchema, callCapability, callSchema, cdpPreviewSchema, deconstructPackage,
  deconstructSchema, doctorPackage, doctorPackages, exportPackage, exportSchema, exposureSchema, getKernelStatus, hostLinksSchema, planHostLinks,
  fingerprintCapability, followCall, getRunningApps, hubInstallSchema, ingestPackage, ingestSchema, installHubTemplate, parseRequest,
  backupInstallation, verifyInstallation,
  importToolkit, previewCdpTraffic, receiptKeySchema, receiptStateSchema, recoverToolkit, requirePackage, rollbackToolkit, uninstallToolkit, upgradeToolkit, validateExposures, verifyPackage, verifyPackages, verifyRequestSchema, type CallRequest, type CallResult, type DeconstructProgress,
} from "./runtime.js";
import { convertSchema, convertSoftware } from "./convert.js";
import { executeNativeControl, nativeControlSchema, unpackSchema, unpackSoftware } from "./unpack.js";
import { enableBuiltinToolkit, enableToolkitSchema, getToolkitCatalog, runBuiltinTool, runBuiltinToolSchema } from "./toolkit.js";
import { SafetyGuard, type SafetyEvents, type SafetyGuardOptions } from "./safety-guard.js";

const toolkitRoutes = new Map<string, (registry: PackageRegistry, body: unknown, signal?: AbortSignal) => Promise<unknown>>([
  ["/api/export", (registry, body, signal) => exportPackage(registry, parseRequest(exportSchema, body), signal)],
  ["/api/toolkits/recover", (_registry, body, signal) => recoverToolkit(body, signal)],
  ["/api/toolkits/import", importToolkit],
  ["/api/toolkits/uninstall", uninstallToolkit],
  ["/api/toolkits/upgrade", upgradeToolkit],
  ["/api/toolkits/rollback", rollbackToolkit],
  ["/api/toolkits/verify-installation", verifyInstallation],
  ["/api/toolkits/backup-membership", backupInstallation],
]);

export interface DaemonOptions extends StateOptions, SafetyGuardOptions {
  port?: number;
  unixSocket?: boolean;
  mcp?: boolean | { port?: number };
  openapi?: boolean | { port?: number; bearerToken?: string };
  studioDistDir?: string;
  cliLaunch?: ClientConfigOptions["cliLaunch"];
  driverContext?: Pick<DriverExecutionContext, "axProbeBinaryPath" | "visionOcrBinaryPath" | "cwd" | "timeoutMs">;
  driverLimits?: DriverDispatcherOptions;
}
export interface DaemonHealth {
  ok: true;
  pid: number;
  uptimeMs: number;
  packageCount: number;
  quarantinedCount: number;
  registryObservation?: PackageRegistry["observation"];
  activeApprovals: number;
  eventSubscribers?: number;
  eventObserverIssue?: { type: DaemonEvent["type"]; count: number; lastAt: string };
  driverLoad?: DriverLoad;
  resultCache?: ReturnType<DriverDispatcher["getResultCacheStats"]>;
  jobWaitLoad?: JobWaitLoad;
  receiptWriteLoad?: ReceiptWriteLoad;
  callJoinLoad?: ReturnType<ReceiptStore["getCallJoinLoad"]>;
  receiptWaitLoad?: ReturnType<ReceiptStore["getHistoryWaitLoad"]>;
  callReceiptVersion?: 1;
  jobHistoryIndexIssue?: string;
  mcpEndpoint?: string;
  openapiEndpoint?: string;
}

export type DaemonEvent =
  { type: "package:updated"; timestamp: string } & Omit<RegistryChange, "package"> |
  { type: "registry:observation"; timestamp: string; observation: PackageRegistry["observation"] } |
  { type: "deconstruct:progress"; timestamp: string } & DeconstructProgress |
  { [K in keyof SafetyEvents]: { type: K; timestamp: string } & SafetyEvents[K][0] }[keyof SafetyEvents];

const approvalSchema = z.strictObject({ approve: z.boolean() });
const receiptWaitMs = z.number().int().min(1).max(2_147_483_647);
const pinnedHistoryQuery = z.strictObject({
  expected: receiptIdentitySchema,
  waitMs: receiptWaitMs, includeResult: z.boolean().optional(), availableJobs: z.boolean().optional(),
});
const selectedHistoryQuery = z.strictObject({ reference: receiptReferenceSchema, includeResult: z.boolean().optional(), availableJobs: z.boolean().optional() });
const receiptResultQuery = z.strictObject({ receiptId: z.string().min(1).max(128).optional(), byKey: receiptKeySchema.optional(),
  availableJobs: z.boolean().optional(), waitMs: receiptWaitMs.optional() })
  .refine(query => (query.receiptId !== undefined) !== (query.byKey !== undefined), "Choose a receipt ID or a scoped idempotency key");

function availableJobEvidence(value?: string | null): boolean {
  if (value != null && value !== "false" && value !== "true") throw new DaemonRequestError(400, "availableJobs must be true or false");
  return value === "true";
}
function sendHistoryReceipt(response: ServerResponse, receipt: TaskReceipt): void {
  response.setHeader(receiptWaitHeader, "1");
  respond(response, 200, receipt);
}
const cookieName = "econnect_studio";
function equalsToken(candidate: string | null | undefined, token: string): boolean {
  return !!candidate && /^[a-f0-9]{64}$/.test(candidate) &&
    timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(token, "hex"));
}

async function findStudio(options: DaemonOptions): Promise<string | undefined> {
  if (options.studioDistDir) {
    const root = await resolveStudioRoot(resolve(options.studioDistDir));
    if (!root) throw new Error("Studio directory has no index.html: " + options.studioDistDir);
    return root;
  }
  for (const start of [options.workspaceDir ?? process.cwd(), dirname(fileURLToPath(import.meta.url))]) {
    for (let dir = resolve(start); ; dir = dirname(dir)) {
      const root = await resolveStudioRoot(join(dir, "apps", "desktop", "dist"));
      if (root) return root;
      if (dirname(dir) === dir) break;
    }
  }
}

async function removeStaleSocket(path: string): Promise<void> {
  const entry = await lstat(path).catch(error => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (!entry) return;
  if (!entry.isSocket() || (process.getuid && entry.uid !== process.getuid())) {
    throw new Error("Refusing to replace existing path: " + path);
  }
  await new Promise<void>((done, reject) => {
    const socket = createConnection(path);
    socket.once("error", error => hasCode(error, "ECONNREFUSED", "ENOENT") ? done() : reject(error));
    socket.once("connect", () => { socket.destroy(); reject(new Error("An active server is listening at " + path)); });
    socket.setTimeout(2_000, () => { socket.destroy(); reject(new Error("Could not check existing daemon socket")); });
  });
  const current = await lstat(path).catch(error => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (current?.ino === entry.ino && current.dev === entry.dev) await unlink(path);
}

export class EverythingConnectDaemon extends EventEmitter<{ event: [DaemonEvent] }> {
  readonly registry: PackageRegistry;
  readonly safetyGuard: SafetyGuard;
  readonly receiptStore = new ReceiptStore();
  readonly dispatcher: DriverDispatcher;
  private readonly stop = new AbortController();
  private readonly toolkitOperations = new ToolkitOperations();
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false });
  private readonly jobs = new Set<Promise<void>>();
  private readonly studioSession = newToken();
  private readonly studioTickets = new Map<string, number>();
  private studioRoot?: string;
  private tcp?: Server;
  private unix?: Server;
  private gateway?: McpGatewayServer;
  private openapiGateway?: OpenApiGatewayServer;
  private discovery?: Awaited<ReturnType<typeof claimDiscovery>>;
  private starting?: Promise<this>;
  private closing?: Promise<void>;
  private stopped?: Promise<void>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private jobHistoryIndexIssue?: string;
  private stopRegistryWatcher?: () => Promise<void>;
  private eventObserverIssue?: DaemonHealth["eventObserverIssue"];
  private startedAt = performance.now();
  private boundPort?: number;
  private endpoint?: string;
  private openapiUrl?: string;
  private readonly updateGateways = () => {
    if (this.stop.signal.aborted || (!this.gateway && !this.openapiGateway)) return;
    const packages = this.registry.needsRefresh ? [] : this.registry.list();
    this.gateway?.updatePackages(packages);
    this.openapiGateway?.updatePackages(packages);
  };
  private readonly onCatalogChanged = (deferOwnApprovalsFor?: string) => {
    this.safetyGuard.invalidateStaleApprovals(deferOwnApprovalsFor, deferOwnApprovalsFor === undefined);
    this.updateGateways();
  };
  private readonly onPackageChange = ({ action, packageId }: RegistryChange) => {
    this.broadcast({ type: "package:updated", timestamp: new Date().toISOString(), action, packageId });
  };
  private readonly onObservation = (observation: PackageRegistry["observation"]) => {
    this.updateGateways();
    this.broadcast({ type: "registry:observation", timestamp: new Date().toISOString(), observation });
  };

  constructor(private readonly options: DaemonOptions = {}) {
    super();
    this.dispatcher = new DriverDispatcher(undefined, options.driverLimits);
    this.registry = new PackageRegistry({ ...options, validateSnapshot: validateExposures });
    this.safetyGuard = new SafetyGuard({ ...options, auditDbPath: undefined });
    this.registry.on("catalogChanged", this.onCatalogChanged);
    this.registry.on("observation", this.onObservation);
    this.registry.on("change", this.onPackageChange);
    this.safetyGuard.on("call:started", event => this.broadcast({ type: "call:started", ...event }));
    this.safetyGuard.on("call:finished", event => this.broadcast({ type: "call:finished", ...event }));
    this.safetyGuard.on("audit:updated", event => this.broadcast({ type: "audit:updated", ...event }));
    this.safetyGuard.on("approval:pending", event => this.broadcast({ type: "approval:pending", timestamp: event.createdAt, ...event }));
    this.safetyGuard.on("approval:resolved", event => this.broadcast({ type: "approval:resolved", timestamp: new Date().toISOString(), ...event }));
  }

  get stateDir(): string { return this.registry.stateDir; }
  get port(): number | undefined { return this.boundPort; }
  get url(): string | undefined { return this.port === undefined ? undefined : "http://127.0.0.1:" + this.port; }
  get mcpEndpoint(): string | undefined { return this.endpoint; }
  get openapiEndpoint(): string | undefined { return this.openapiUrl; }
  get studioUrl(): string | undefined { return this.studioRoot && this.url ? this.url + "/" : undefined; }
  get unixSocketPath(): string | undefined { return this.unix?.listening ? socketPath(this.stateDir) : undefined; }

  /** Returns a short-lived, single-use URL; do not log it. */
  createStudioLaunchUrl(receiptId?: string): string | undefined {
    if (!this.studioUrl) return;
    const fragment = receiptId === undefined ? "" : studioReceiptFragment(receiptId);
    const now = Date.now();
    for (const [ticket, expires] of this.studioTickets) if (expires <= now) this.studioTickets.delete(ticket);
    if (this.studioTickets.size >= 32) this.studioTickets.delete(this.studioTickets.keys().next().value!);
    const ticket = newToken();
    this.studioTickets.set(ticket, now + 120_000);
    return this.url + "/api/studio/connect?ticket=" + ticket + fragment;
  }

  health(): DaemonHealth {
    return {
      ok: true, pid: process.pid, uptimeMs: Math.floor(performance.now() - this.startedAt),
      packageCount: this.registry.size, quarantinedCount: this.registry.quarantinedCount,
      registryObservation: this.registry.observation,
      ...(this.eventObserverIssue && { eventObserverIssue: { ...this.eventObserverIssue } }),
      activeApprovals: this.safetyGuard.activeApprovals, eventSubscribers: this.sockets.clients.size, driverLoad: this.dispatcher.getLoad(), resultCache: this.dispatcher.getResultCacheStats(),
      jobWaitLoad: this.receiptStore.getJobWaitLoad(),
      receiptWriteLoad: this.receiptStore.getReceiptWriteLoad(),
      callJoinLoad: this.receiptStore.getCallJoinLoad(),
      receiptWaitLoad: this.receiptStore.getHistoryWaitLoad(),
      ...(!this.receiptStore.sessionOnly && { callReceiptVersion: 1 }),
      ...(this.jobHistoryIndexIssue && { jobHistoryIndexIssue: this.jobHistoryIndexIssue }),
      ...(this.endpoint ? { mcpEndpoint: this.endpoint } : {}),
      ...(this.openapiEndpoint ? { openapiEndpoint: this.openapiEndpoint } : {}),
    };
  }

  private context(signal?: AbortSignal): DriverExecutionContext {
    return {
      ...this.options.driverContext,
      signal: signal ? AbortSignal.any([this.stop.signal, signal]) : this.stop.signal,
    };
  }

  call(request: CallRequest, signal?: AbortSignal): Promise<CallResult> {
    return callCapability(this.registry, this.dispatcher, this.safetyGuard, request, this.context(signal), this.receiptStore);
  }

  private broadcast(event: DaemonEvent): void {
    if (this.sockets.clients.size) {
      const message = JSON.stringify(event), bytes = Buffer.byteLength(message);
      for (const socket of this.sockets.clients) if (socket.readyState === WebSocket.OPEN) {
        if (socket.bufferedAmount + bytes > maxDaemonEventBytes) { socket.terminate(); continue; }
        try { socket.send(message, error => { if (error) socket.terminate(); }); }
        catch { socket.terminate(); }
      }
    }
    notifyObservers(this.rawListeners("event"), this, () => [structuredClone(event)], () => {
      this.eventObserverIssue = { type: event.type, count: (this.eventObserverIssue?.count ?? 0) + 1, lastAt: new Date().toISOString() };
    });
  }

  private acceptableHost(request: IncomingMessage, unix: boolean): boolean {
    const host = unix ? "localhost" : "127.0.0.1:" + this.port;
    const origin = request.headers.origin;
    return request.headers.host === host && (origin === undefined || (!unix && origin === this.url)) &&
      request.headers["sec-fetch-site"] !== "cross-site";
  }

  private authority(request: IncomingMessage, unix: boolean): "control" | "studio" | undefined {
    const authorization = request.headers.authorization;
    if (authorization?.startsWith("Bearer ") && this.discovery && equalsToken(authorization.slice(7), this.discovery.token)) return "control";
    if (unix || !this.studioRoot) return undefined;
    const site = request.headers["sec-fetch-site"];
    if (request.headers.origin !== this.url && site !== "same-origin") return undefined;
    const cookie = request.headers.cookie?.split(";").map(value => value.trim())
      .find(value => value.startsWith(cookieName + "_" + this.port + "="))?.split("=")[1];
    return equalsToken(cookie, this.studioSession) ? "studio" : undefined;
  }

  private controlServer(unix: boolean): Server {
    return createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (request, response) => {
      const active = new AbortController();
      const cancel = () => { if (!response.writableEnded) active.abort(new Error("Caller disconnected")); };
      response.once("close", cancel);
      const job = this.handle(request, response, unix, this.context(active.signal)).catch(error => {
        request.resume();
        if (response.destroyed) return;
        if (this.stop.signal.aborted && error === this.stop.signal.reason) { response.destroy(); return; }
        if (response.headersSent) { response.destroy(); return; }
        const status = error instanceof DaemonRequestError ? error.status : error instanceof URIError ? 400 : 500;
        respond(response, status, { error: errorMessage(error),
          ...(error instanceof TaskReceiptError && { receiptId: error.receiptId, receiptState: error.receiptState, auditId: error.auditId,
            receiptStoreUnavailable: error.receiptStoreUnavailable }),
          ...(error instanceof DaemonRequestError && error.affectedInstallationId && { affectedInstallationId: error.affectedInstallationId }) });
      });
      this.jobs.add(job);
      void job.then(() => { this.jobs.delete(job); response.off("close", cancel); });
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse, unix: boolean, context: DriverExecutionContext): Promise<void> {
    if (!this.acceptableHost(req, unix)) throw new DaemonRequestError(403, "Untrusted Host or Origin");
    if (this.stop.signal.aborted) throw new DaemonRequestError(503, "Daemon is shutting down");
    const uri = req.url;
    if (!uri?.startsWith("/") || uri.startsWith("//") || uri.includes("\\")) throw new DaemonRequestError(400, "Invalid request target");
    const url = new URL(uri, unix ? "http://localhost" : this.url);
    const path = url.pathname, method = req.method;
    if (method === "GET" && path === "/api/health") { respond(res, 200, this.health()); return; }
    if (method === "GET" && path === "/api/studio/connect" && !unix && this.studioRoot) {
      const ticket = url.searchParams.get("ticket");
      if (!ticket || (this.studioTickets.get(ticket) ?? 0) <= Date.now()) {
        throw new DaemonRequestError(403, "Studio launch link is invalid or expired");
      }
      this.studioTickets.delete(ticket);
      res.writeHead(303, {
        Location: "/", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        "Set-Cookie": cookieName + "_" + this.port + "=" + this.studioSession + "; Path=/; HttpOnly; SameSite=Strict",
      });
      res.end();
      return;
    }
    if (!path.startsWith("/api/")) {
      if (!unix && this.studioRoot && await serveStatic(this.studioRoot, req, res, url)) return;
      throw new DaemonRequestError(404, "Not found");
    }
    const auth = this.authority(req, unix);
    if (!auth) throw new DaemonRequestError(401, "Daemon credentials are required");
    if (auth === "studio" && method !== "GET" && req.headers.origin !== this.url) throw new DaemonRequestError(403, "Studio requests require a matching Origin");
    if (method === "GET" && path === "/api/drivers/cache") { respond(res, 200, this.dispatcher.getResultCacheStats()); return; }
    if (method === "POST" && path === "/api/drivers/cache/clear") {
      parseRequest(z.strictObject({}), await requestJson(req, true));
      context.signal?.throwIfAborted();
      const previous = this.dispatcher.getResultCacheStats();
      this.dispatcher.clearResultCache();
      respond(res, 200, { releasedEntries: previous.entries, releasedBytes: previous.bytes,
        invalidatedPendingKeys: previous.pendingKeys, cache: this.dispatcher.getResultCacheStats() }); return;
    }
    if (method === "GET" && path === "/api/drivers/load") {
      const query = parseRequest(z.strictObject({ packageId: z.string().min(1).max(128).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20) }), Object.fromEntries(url.searchParams));
      if (url.searchParams.getAll("packageId").length > 1 || url.searchParams.getAll("limit").length > 1) {
        throw new DaemonRequestError(400, "Repeated driver load query parameter");
      }
      respond(res, 200, this.dispatcher.getLoadReport(query.limit, query.packageId)); return;
    }
    if (this.registry.needsRefresh && method === "GET" &&
        /^\/api\/(?:packages|quarantine|doctor|skills|tools-manual|openapi|client-configs)(?:\/|$)/.test(path)) {
      await this.registry.refresh();
    }
    if (method === "POST" && path === "/api/toolkits/operations") {
      parseRequest(z.strictObject({}), await requestJson(req, true));
      respond(res, 201, this.toolkitOperations.reserve(auth)); return;
    }
    const cancellation = method === "DELETE" && /^\/api\/toolkits\/operations\/([0-9a-f-]{36})$/.exec(path);
    if (cancellation) { respond(res, 200, this.toolkitOperations.cancel(cancellation[1], auth)); return; }
    if (method === "POST" && (path === "/api/audit/storage/compact" || path === "/api/audit/storage/compact/if-current")) {
      const schema = path.endsWith("/if-current") ? auditCompactSelection.required({ ifStoreId: true }) : auditCompactSelection;
      const { database, ifStoreId } = parseRequest(schema, await requestJson(req));
      const result = await this.safetyGuard.compactAudit(this.options.auditDbPath ?? join(this.stateDir, "audit.sqlite"), database, context.signal, ifStoreId);
      respond(res, 200, result); return;
    }
    if (method === "POST" && path === "/api/audit/detail") {
      const selection = parseRequest(auditSelectionSchema, await requestJson(req));
      respond(res, 200, selectedAudit(this.safetyGuard.listAudit({ ...selection, limit: 1 })[0], selection)); return;
    }
    if (method === "POST" && path === "/api/receipts/selected/wait") {
      const { reference, waitMs, ...options } = parseRequest(selectedHistoryQuery.extend({ waitMs: receiptWaitMs }), await requestJson(req));
      const result = await this.receiptStore.waitForHistory(reference.receipt.id, waitMs, context.signal ?? this.stop.signal,
        { ...options, expected: reference.receipt });
      sendHistoryReceipt(res, result); return;
    }
    if (method === "POST" && path === "/api/receipts/selected") {
      const { reference, includeResult, availableJobs } = parseRequest(selectedHistoryQuery, await requestJson(req));
      let receipt: TaskReceipt | undefined;
      try { receipt = this.receiptStore.get(reference.receipt.id, availableJobs, includeResult, true, reference.receipt); }
      catch (error) { if (sqliteBusy(error)) throw new DaemonRequestError(503, "Receipt storage is busy"); throw error; }
      if (!receipt) throw new DaemonRequestError(404, "Unknown selected receipt");
      sendHistoryReceipt(res, receipt); return;
    }
    if (method === "POST" && path === "/api/receipt-wait") {
      const { waitMs, ...query } = parseRequest(pinnedHistoryQuery, await requestJson(req));
      respond(res, 200, await this.receiptStore.waitForHistory(query.expected.id, waitMs, context.signal ?? this.stop.signal, query)); return;
    }
    if (method === "POST" && path === "/api/receipts/result") {
      const query = parseRequest(receiptResultQuery, await requestJson(req)), target = query.receiptId ?? query.byKey!;
      const read = (selector: typeof target) => {
        try { return this.receiptStore.get(selector, query.availableJobs, true, true); }
        catch (error) {
          if (sqliteBusy(error)) throw new DaemonRequestError(503, "Receipt storage is busy");
          throw error;
        }
      };
      context.signal?.throwIfAborted();
      const receipt = query.waitMs === undefined ? read(target) : await this.receiptStore.waitForHistory(target, query.waitMs,
        context.signal ?? this.stop.signal, { availableJobs: query.availableJobs, includeResult: true });
      if (!receipt) throw new DaemonRequestError(404, "Unknown task receipt");
      sendHistoryReceipt(res, receipt); return;
    }
    if (method === "POST" && path === "/api/receipts/recover/if-current") {
      const { reference } = parseRequest(z.strictObject({ reference: receiptReferenceSchema }), await requestJson(req));
      context.signal?.throwIfAborted();
      respond(res, 200, this.receiptStore.recoverReceipt(reference.receipt.id, undefined, reference.receipt)); return;
    }
    if (method === "POST" && path === "/api/receipts/recover") {
      const { receiptId } = parseRequest(z.strictObject({ receiptId: z.string().min(1).max(128) }), await requestJson(req));
      context.signal?.throwIfAborted();
      respond(res, 200, this.receiptStore.recoverReceipt(receiptId)); return;
    }
    if (method === "POST" && path === "/api/jobs/observe") {
      respond(res, 200, await observeRecordedJob(this.registry, this.dispatcher, this.receiptStore, await requestJson(req), context)); return;
    }
    if (method === "POST" && (path === "/api/jobs/search" || path === "/api/jobs/handles")) {
      const query = await requestJson(req, true); context.signal?.throwIfAborted();
      respond(res, 200, path === "/api/jobs/handles" ? this.receiptStore.pageJobHandles(query) : this.receiptStore.pageJobs(query)); return;
    }
    const point = /^\/api\/toolkits\/installations\/([^/]+)\/rollback-point$/.exec(path);
    if (point && method === "GET") { respond(res, 200, await this.registry.getRollbackPoint(point[1], context.signal)); return; }
    if (point && method === "DELETE") { respond(res, 200, await this.registry.discardRollbackPoint(point[1], context.signal)); return; }
    const repairReceipt = method === "GET" && /^\/api\/toolkits\/installations\/([^/]+)\/repair-receipt$/.exec(path);
    if (repairReceipt) {
      respond(res, 200, await this.registry.getInstallationRepair(repairReceipt[1], url.searchParams.get("planRevision") ?? undefined, context.signal)); return;
    }
    if (path === "/api/studio/launch" && method === "POST") {
      if (auth !== "control") throw new DaemonRequestError(403, "Studio launch requires daemon control credentials");
      const url = this.createStudioLaunchUrl();
      if (!url) throw new DaemonRequestError(404, "Studio build is not available on this daemon");
      respond(res, 200, { url }); return;
    }
    if (path === "/api/packages") {
      if (method === "GET") { respond(res, 200, this.registry.list()); return; }
      if (method === "POST") {
        const replace = url.searchParams.get("replace");
        if (replace !== null && replace !== "true" && replace !== "false") throw new DaemonRequestError(400, "replace must be true or false");
        respond(res, 201, await this.registry.register(await requestJson(req), { replace: replace === null ? undefined : replace === "true" }));
        return;
      }
    }
    const parts = /^\/api\/(packages|skills|tools-manual|openapi|approvals|client-configs|doctor|verify|receipts|quarantine)\/([^/]+)(\/protocols)?(\/if-current)?$/.exec(path);
    if (parts) {
      const [, collection, encoded, protocols, guarded] = parts;
      const id = decodeURIComponent(encoded);
      if (guarded && (collection !== "packages" || (protocols ? method !== "PATCH" : !["PUT", "DELETE"].includes(method ?? "")))) {
        throw new DaemonRequestError(404, "Unknown API route or method");
      }
      if (collection === "packages") {
        const options = { expectedRevision: url.searchParams.get("expectedRevision") ?? undefined };
        if (guarded && options.expectedRevision === undefined) throw new DaemonRequestError(400, "A guarded mutation requires expectedRevision");
        if (!protocols && (method === "GET" || method === "PUT")) {
          const pkg = method === "GET" ? requirePackage(this.registry, id) : await this.registry.update(id, await requestJson(req), options);
          res.setHeader("X-EC-Package-Revision", packageRevision(pkg));
          respond(res, 200, pkg); return;
        }
        if (!protocols && method === "DELETE") {
          if (!await this.registry.remove(id, options)) throw new DaemonRequestError(404, "Unknown package: " + id);
          respond(res, 200, { removed: true }); return;
        }
        if (protocols && method === "PATCH") {
          const pkg = await this.registry.setProtocolExposure(id, parseRequest(exposureSchema, await requestJson(req)), options);
          if (!pkg) throw new DaemonRequestError(404, "Unknown package: " + id);
          res.setHeader("X-EC-Package-Revision", packageRevision(pkg));
          respond(res, 200, pkg); return;
        }
      }
      if (!protocols && collection === "quarantine" && method === "DELETE") {
        if (!await this.registry.removeQuarantined(id)) throw new DaemonRequestError(404, "Unknown quarantined file: " + id);
        respond(res, 200, { removed: true }); return;
      }
      if (!protocols && collection === "approvals" && method === "POST") {
        const { approve } = parseRequest(approvalSchema, await requestJson(req));
        if (!this.safetyGuard.resolveApproval(id, approve)) throw new DaemonRequestError(404, "Unknown pending approval");
        respond(res, 200, { resolved: true }); return;
      }
      if (!protocols && collection === "verify" && method === "POST") {
        const body = parseRequest(verifyRequestSchema, await requestJson(req, true));
        respond(res, 200, await verifyPackage(this.registry, id, body, context)); return;
      }
      if (!protocols && method === "GET") {
        if (collection === "doctor") { respond(res, 200, await doctorPackage(this.registry, id, context)); return; }
        if (collection === "skills") { respond(res, 200, exportSkillMarkdown(requirePackage(this.registry, id)), "text/markdown"); return; }
        if (collection === "tools-manual") {
          respond(res, 200, exportToolsManualMarkdown(requirePackage(this.registry, id), {
            sampleSynthesizer: schema => {
              const s = synthesizeCapabilityInput(schema);
              return s.ok ? s.input : undefined;
            },
          }), "text/markdown");
          return;
        }
        if (collection === "openapi") { respond(res, 200, exportOpenApiSpec(requirePackage(this.registry, id))); return; }
        if (collection === "client-configs") { respond(res, 200, this.configs(url.searchParams.get("all") === "true" ? undefined : id)); return; }
        if (collection === "receipts") {
          const receipt = availableJobEvidence(url.searchParams.get("availableJobs")) ? this.receiptStore.get(id, true) : this.receiptStore.get(id);
          if (!receipt) throw new DaemonRequestError(404, "Unknown receipt: " + id);
          sendHistoryReceipt(res, receipt); return;
        }
      }
    }
    if (method === "GET") {
      if (path === "/api/catalog/sync") { respond(res, 200, await this.registry.syncCatalog(url.searchParams.get("since") ?? undefined)); return; }
      if (path === "/api/toolkits/installations") {
        const history = url.searchParams.get("history");
        if (history !== null && history !== "true" && history !== "false") throw new DaemonRequestError(400, "history must be true or false");
        const limit = url.searchParams.get("limit"), cursor = url.searchParams.get("cursor") ?? undefined;
        if (limit !== null || cursor !== undefined) {
          if (limit !== null && !/^[1-9][0-9]{0,2}$/.test(limit)) throw new DaemonRequestError(400, "Invalid installation page size");
          respond(res, 200, await this.registry.pageToolkitInstallations({ history: history === "true", limit: limit === null ? undefined : Number(limit), cursor }, context.signal));
        } else respond(res, 200, await this.registry.listToolkitInstallations(history === "true", context.signal));
        return;
      }
      if (path.startsWith("/api/toolkits/installations/")) {
        respond(res, 200, await this.registry.getToolkitInstallation(path.slice("/api/toolkits/installations/".length), context.signal)); return;
      }
      if (path === "/api/kernel") { respond(res, 200, await getKernelStatus(this.registry, context)); return; }
      if (path === "/api/audit/summary") {
        respond(res, 200, this.safetyGuard.auditOverview(parseRequest(auditFilterSchema, Object.fromEntries(url.searchParams)))); return;
      }
      if (path === "/api/audit/storage") {
        respond(res, 200, this.safetyGuard.auditStorage(this.options.auditDbPath ?? join(this.stateDir, "audit.sqlite"))); return;
      }
      if (path === "/api/quarantine") { respond(res, 200, this.registry.listQuarantined()); return; }
      if (path === "/api/receipt-lookup") {
        const { availableJobs, ...selector } = Object.fromEntries(url.searchParams);
        const key = parseRequest(receiptKeySchema, selector);
        const receipt = availableJobEvidence(availableJobs) ? this.receiptStore.get(key, true) : this.receiptStore.get(key);
        if (!receipt) throw new DaemonRequestError(404, "Unknown receipt for this idempotency key");
        sendHistoryReceipt(res, receipt); return;
      }
      if (path === "/api/receipts") {
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit && /^\d+$/.test(rawLimit) ? Number(rawLimit) : 50;
        const state = parseRequest(receiptStateSchema.optional(), url.searchParams.get("state") ?? undefined);
        respond(res, 200, this.receiptStore.list(limit, state)); return;
      }
      if (path === "/api/hub/templates") { respond(res, 200, listHubTemplates()); return; }
      if (path === "/api/tools/catalog") { respond(res, 200, getToolkitCatalog(context)); return; }
      if (path === "/api/system/running-apps") { respond(res, 200, await getRunningApps(context)); return; }
      if (path === "/api/audit") {
        respond(res, 200, this.safetyGuard.auditSnapshot(parseRequest(auditFilterSchema, Object.fromEntries(url.searchParams)))); return;
      }
      if (path === "/api/doctor") { respond(res, 200, await doctorPackages(this.registry, context, context.signal)); return; }
      if (path === "/api/client-configs" && url.searchParams.get("all") === "true") { respond(res, 200, this.configs()); return; }
    }
    if (method === "POST") {
      if (path === "/api/verify") {
        const body = parseRequest(verifyRequestSchema, await requestJson(req, true));
        respond(res, 200, await verifyPackages(this.registry, body, context)); return;
      }
      if (path === "/api/host-links/plan") {
        const body = parseRequest(hostLinksSchema, await requestJson(req));
        respond(res, 200, planHostLinks(this.registry, body, this.options.cliLaunch)); return;
      }
      if (path === "/api/host-links/apply") {
        const body = parseRequest(applyHostLinksSchema, await requestJson(req));
        context.signal?.throwIfAborted();
        respond(res, 200, applyHostLinks(this.registry, body, this.options.cliLaunch)); return;
      }
      if (path === "/api/hub/install") {
        respond(res, 201, await installHubTemplate(this.registry, parseRequest(hubInstallSchema, await requestJson(req)), context)); return;
      }
      if (path === "/api/cdp/synthesize") {
        respond(res, 200, await previewCdpTraffic(parseRequest(cdpPreviewSchema, await requestJson(req)), context.signal)); return;
      }
      if (path === "/api/call" || path === "/api/call/follow" || path === "/api/call/receipt") {
        const request = parseRequest(callSchema, await requestJson(req));
        if (auth === "studio" && (request.approveDestructive || (request.protocol && !["studio", "http"].includes(request.protocol)))) {
          throw new DaemonRequestError(403, "Studio must resolve a pending approval to confirm a destructive call");
        }
        const body: CallRequest = { ...request, protocol: request.protocol ?? (auth === "studio" ? "studio" : "http") };
        if (path === "/api/call/receipt") {
          const requestId = parseRequest(z.uuidv4(), req.headers[callReceiptHeader]);
          let receiptId: string | undefined;
          try {
            const result = await callCapability(this.registry, this.dispatcher, this.safetyGuard, body, context, this.receiptStore, (reference, source) => {
              context.signal?.throwIfAborted();
              const frame = JSON.stringify({ format: "ec-call-admission/1", requestId, source, reference });
              res.writeHead(200, { "Content-Type": callReceiptMediaType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
              res.write(frame + "\n");
              receiptId = reference.receipt.id;
            });
            res.end(JSON.stringify(result) + "\n");
          } catch (error) {
            if (!receiptId || !res.headersSent) throw error;
            if (!res.destroyed) res.end(JSON.stringify({ callError: { status: error instanceof DaemonRequestError ? error.status : 500,
              message: errorMessage(error), receiptId, ...(error instanceof TaskReceiptError && { receiptId: error.receiptId, receiptState: error.receiptState,
                auditId: error.auditId, receiptStoreUnavailable: error.receiptStoreUnavailable }) } }) + "\n");
          }
          return;
        }
        if (path === "/api/call/follow") {
          const selection = decodeCallJoin(req.headers[callJoinHeader]);
          respond(res, 200, await followCall(this.registry, this.receiptStore, selection, body, context.signal ?? this.stop.signal)); return;
        }
        if (body.joinWaitMs !== undefined && req.headers[callJoinHeader] === "1") {
          const result = await callCapability(this.registry, this.dispatcher, this.safetyGuard, body, context, this.receiptStore, true);
          respond(res, "joinReceipt" in result ? 202 : 200, result); return;
        }
        respond(res, 200, await this.call(body, context.signal)); return;
      }
      if (path === "/api/ingest") { respond(res, 200, await ingestPackage(this.registry, parseRequest(ingestSchema, await requestJson(req)), context)); return; }
      if (path === "/api/convert") {
        const result = await convertSoftware(this.registry, parseRequest(convertSchema, await requestJson(req)), context,
          event => this.broadcast({ type: "deconstruct:progress", timestamp: new Date().toISOString(), ...event }));
        respond(res, 200, result); return;
      }
      if (path === "/api/unpack") {
        const result = await unpackSoftware(this.registry, parseRequest(unpackSchema, await requestJson(req)), context,
          event => this.broadcast({ type: "deconstruct:progress", timestamp: new Date().toISOString(), ...event }));
        respond(res, 200, result); return;
      }
      if (path === "/api/native-control") {
        const request = parseRequest(nativeControlSchema, await requestJson(req));
        if (auth === "studio" && request.approveDestructive) {
          throw new DaemonRequestError(403, "Studio must resolve a pending approval to confirm a destructive call");
        }
        respond(res, 200, await executeNativeControl(this.registry, this.dispatcher, this.safetyGuard, request, context, this.receiptStore)); return;
      }
      if (path === "/api/tools/enable") {
        respond(res, 201, await enableBuiltinToolkit(this.registry, parseRequest(enableToolkitSchema, await requestJson(req)), this.options.cliLaunch)); return;
      }
      if (path === "/api/tools/run") {
        respond(res, 200, await runBuiltinTool(this.registry, parseRequest(runBuiltinToolSchema, await requestJson(req)), context)); return;
      }
      if (path === "/api/deconstruct") {
        const result = await deconstructPackage(this.registry, parseRequest(deconstructSchema, await requestJson(req)), context,
          event => this.broadcast({ type: "deconstruct:progress", timestamp: new Date().toISOString(), ...event }));
        respond(res, 200, result); return;
      }
      const toolkitRoute = toolkitRoutes.get(path);
      if (toolkitRoute) {
        const result = await this.toolkitOperations.run(req.headers["x-ec-toolkit-operation"], auth, context.signal, async signal => {
          const reading = requestJson(req);
          const body = signal ? await untilAborted(reading, signal) : await reading;
          signal?.throwIfAborted();
          return toolkitRoute(this.registry, body, signal);
        });
        respond(res, 200, result); return;
      }
    }
    throw new DaemonRequestError(404, "Unknown API route or method");
  }

  private configs(id?: string) {
    return generateClientConfigs({
      stateDir: this.stateDir, package: id ? requirePackage(this.registry, id) : undefined,
      mcpEndpoint: this.endpoint, openapiEndpoint: this.openapiEndpoint, cliLaunch: this.options.cliLaunch,
    });
  }

  private async open(): Promise<this> {
    this.stop.signal.throwIfAborted();
    this.discovery = await claimDiscovery(this.stateDir);
    this.stopRegistryWatcher = await watchPackageRegistry(this.registry);
    try { await this.registry.loadAll(); }
    catch (error) {
      if (!(error instanceof DaemonRequestError && error.status === 503 && this.registry.needsRefresh)) throw error;
    }
    this.stop.signal.throwIfAborted();
    await this.safetyGuard.openAuditWhenAvailable(this.options.auditDbPath ?? join(this.stateDir, "audit.sqlite"), this.stop.signal);
    await this.receiptStore.openWhenAvailable(join(this.stateDir, "receipts.sqlite"), { signal: this.stop.signal });
    void this.receiptStore.prepareJobHistoryIndexes().catch(() => { this.jobHistoryIndexIssue = "Could not prepare job history indexes"; });
    this.studioRoot = await findStudio(this.options);
    this.stop.signal.throwIfAborted();
    this.tcp = this.controlServer(false);
    await listen(this.tcp, { host: "127.0.0.1", port: this.options.port ?? 43900 });
    const address = this.tcp.address();
    if (!address || typeof address === "string") throw new Error("Unable to bind daemon TCP address");
    this.boundPort = address.port;
    this.tcp.on("upgrade", (request, socket, head) => {
      const auth = this.authority(request, false);
      if (!this.acceptableHost(request, false) || !auth || (auth === "studio" && request.headers.origin !== this.url) ||
        request.url !== "/ws" || this.stop.signal.aborted) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return;
      }
      if (this.sockets.clients.size >= 64) { socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n"); return; }
      this.sockets.handleUpgrade(request, socket, head, client => {
        client.on("error", () => client.terminate());
        client.on("message", () => client.close(1008, "Event stream is receive-only"));
      });
    });
    const outstanding = new WeakSet<WebSocket>();
    this.heartbeat = setInterval(() => {
      for (const client of this.sockets.clients) {
        if (outstanding.has(client)) { client.terminate(); continue; }
        if (client.readyState !== WebSocket.OPEN) continue;
        outstanding.add(client);
        client.once("pong", () => outstanding.delete(client));
        client.ping(undefined, false, error => { if (error) client.terminate(); });
      }
    }, 30_000);
    this.heartbeat.unref();
    if (this.options.unixSocket) {
      if (process.platform === "win32") throw new Error("Unix sockets are not supported on this platform");
      const path = socketPath(this.stateDir);
      if (Buffer.byteLength(path) >= (process.platform === "darwin" ? 104 : 108)) throw new Error("Daemon socket path is too long; select a shorter state directory");
      await removeStaleSocket(path);
      this.unix = this.controlServer(true);
      await listen(this.unix, { path });
    }
    if (this.options.mcp) {
      this.gateway = new McpGatewayServer(this.registry.list(), {
        qualifyToolNames: true, context: this.context(),
        executor: (pkg, capabilityId, args, ctx) => this.call({
          packageId: pkg.id, capabilityId, args, protocol: "mcp", dryRun: ctx.dryRun,
          expectedCapability: fingerprintCapability(pkg.capabilities.find(cap => cap.id === capabilityId)!, pkg, id => this.registry.get(id)),
        }, ctx.signal),
      });
      this.endpoint = (await this.gateway.listen(typeof this.options.mcp === "object" ? this.options.mcp : {})).url;
    }
    if (this.options.openapi) {
      const options = typeof this.options.openapi === "object" ? this.options.openapi : {};
      this.openapiGateway = new OpenApiGatewayServer(this.registry.list(), {
        qualifyOperationNames: true, bearerToken: options.bearerToken, context: this.context(),
        executor: (pkg, capabilityId, args, ctx) => this.call({
          packageId: pkg.id, capabilityId, args, protocol: "openapi", dryRun: ctx.dryRun,
          expectedCapability: fingerprintCapability(pkg.capabilities.find(cap => cap.id === capabilityId)!, pkg, ctx.resolvePackage),
        }, ctx.signal),
      });
      this.openapiUrl = (await this.openapiGateway.listen(options)).url;
    }
    this.startedAt = performance.now();
    await this.discovery.publish(address.port, !!this.unix, this.stop.signal);
    return this;
  }

  start(): Promise<this> {
    if (this.closing) return Promise.reject(new Error("Daemon is closed"));
    return this.starting ??= this.open().catch(async error => { await this.shutdown(); throw error; });
  }

  private shutdown(): Promise<void> {
    return this.stopped ??= (async () => {
      this.stop.abort(new Error("Daemon is shutting down"));
      this.registry.off("catalogChanged", this.onCatalogChanged);
      this.registry.off("observation", this.onObservation);
      this.registry.off("change", this.onPackageChange);
      const audit = this.safetyGuard.close();
      void audit.catch(() => undefined); // Await the settlement below after transport shutdown.
      clearInterval(this.heartbeat);
      await this.stopRegistryWatcher?.();
      for (const client of this.sockets.clients) client.terminate();
      await Promise.allSettled([
        closeServer(this.tcp), closeServer(this.unix), this.gateway?.close(), this.openapiGateway?.close(),
        new Promise<void>(done => this.sockets.close(() => done())),
      ]);
      this.openapiUrl = undefined;
      await Promise.allSettled(this.jobs);
      try { await Promise.all([this.dispatcher.close(), audit]); }
      finally {
        try { this.receiptStore.close(); }
        finally { await this.discovery?.close(); }
      }
    })();
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      this.stop.abort(new Error("Daemon is shutting down"));
      await this.starting?.catch(() => undefined);
      await this.shutdown();
    })();
  }
}
