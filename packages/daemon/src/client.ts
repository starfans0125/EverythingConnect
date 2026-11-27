import { maxDaemonEventBytes } from "./notifications.js";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { on } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, type RawData } from "ws";
import { synthesizeCapabilityInput, type PackageHealthReport, type PackageVerificationReport } from "@everything-connect/deconstructor";
import { DriverDispatcher, untilAborted, type DriverLoadReport, type DriverExecutionContext } from "@everything-connect/drivers";
import { canonicalJson, errorMessage, sha256Hex, type ConnectPackage } from "@everything-connect/ir";
import {
  exportOpenApiSpec, exportSkillMarkdown, exportToolsManualMarkdown, listHubTemplates,
  type HostProjectLinkPlan, type HostProjectLinkResult, type HubTemplate,
} from "@everything-connect/transpilers";
import { generateClientConfigs, type ClientConfigOptions } from "./client-configs.js";
import { processExists, readDiscovery, socketPath, type DiscoveryRecord } from "./discovery.js";
import { maxRequestBytes, parseJsonBytes } from "./http.js";
import { boundedReceiptLimit, readReceiptHistoryWhenAvailable, ReceiptStore, sqliteBusy, type ReceiptHistoryQuery, type ReceiptKey, type TaskReceipt, type TaskReceiptState } from "./receipt-store.js";
import { receiptWaitHeader, waitForTerminalReceipt } from "./receipt-wait.js";
import { matchesReceiptView, receiptIdentity, type ReceiptIdentity, type ReceiptReference } from "./receipt-identity.js";
import { receiptReferenceSchema } from "./receipt-reference-schema.js";
import { studioReceiptFragment } from "./studio-receipt.js";
import { acknowledgedCall, callJoinHeader, encodeCallJoin, observedCallRequest } from "./call-join.js";
import { callReceiptHeader, callReceiptMediaType, readCallReceiptStream } from "./call-receipt.js";
import { maxReceiptWaitSlice, waitForCallResult, waitForRecordedOutcome } from "./client-receipt-wait.js";
import type { JobHistoryQuery, JobHistoryPage } from "./receipt-job-history.js";
import type { JobHandleQuery, JobHandlePage } from "./receipt-handle-history.js";
import { readHistoryWitness, type JobHistoryWitness } from "./job-history-page.js";
import { TaskReceiptError } from "./request-error.js";
import { observeJobSchema, observeRecordedJob, type ObservedJob, type ObserveJobRequest } from "./observe-job.js";
import { readAuditHistory, readAuditSummaries } from "./audit-store.js";
import { auditCompactionSchema, auditCompactSelection, auditStorageSchema, type AuditCompaction, type AuditCompactSelection, type AuditDatabase, type AuditStorage } from "./audit-space.js";
import { auditListItem, mergeAuditOverview, mergeAuditSnapshot, selectedAudit, summarizeAuditSnapshot } from "./audit-history.js";
import { matchesAuditDetail, matchesAuditOverview, matchesAuditSnapshot, type AuditDetail, type AuditOverview, type AuditSelection } from "./audit-view.js";
import { installationIdPattern, type InstallationPageQuery } from "./toolkit-installations.js";
import { catalogRevision, DaemonRequestError, hasCode, PackageRegistry, type CatalogSyncResult, type ProtocolExposure, type QuarantinedPackage, type StateOptions, type UpdateOptions } from "./registry.js";
import {
  applyHostLinks, auditFilterSchema, auditSelectionSchema, callCapability, callSchema, deconstructPackage, doctorPackage, doctorPackages, exportPackage, followCall,
  getKernelStatus, getRunningApps, importToolkit, ingestPackage, parseRequest, planHostLinks, receiptKeySchema, receiptStateSchema, recoverToolkit, requirePackage, rollbackToolkit, uninstallToolkit, upgradeToolkit, validateExposures, verifyPackage, verifyPackages,
  backupInstallation, verifyInstallation, type MembershipBackupRequest, type InstallationVerificationRequest, type ApplyHostLinksRequest, type DoctorReport, type HostLinksRequest, type KernelStatus,
  type CallRequest, type CallResult, type CdpPreviewRequest, type CdpTrafficPreview, type DeconstructRequest, type ExportRequest,
  type HubInstallRequest, type IngestRequest, type ToolkitImportRequest, type ToolkitRemovalRequest, type ToolkitUpgradeRequest, type ToolkitRollbackRequest, type ToolkitRecoveryRequest, type VerifyReport, type VerifyRequest,
} from "./runtime.js";
import { convertSoftware, type ConvertRequest, type ConvertResult } from "./convert.js";
import {
  executeNativeControl, unpackSoftware,
  type NativeControlRequest, type NativeControlResponse, type UnpackRequest, type UnpackResult,
} from "./unpack.js";
import {
  enableBuiltinToolkit, getToolkitCatalog, runBuiltinTool,
  type EnableToolkitRequest, type RunBuiltinToolRequest,
} from "./toolkit.js";
import { SafetyGuard, type AuditFilter, type AuditSnapshot, type DestructivePolicy } from "./safety-guard.js";
import type { DaemonEvent, DaemonHealth } from "./server.js";

export interface DaemonClientOptions extends StateOptions {
  auditDbPath?: string;
  /** Retain original local fallback calls, including their inputs, across process exits. */
  persistLocalAudit?: boolean;
  fallback?: boolean;
  preferSocket?: boolean;
  requestTimeoutMs?: number;
  destructivePolicy?: DestructivePolicy;
  cliLaunch?: ClientConfigOptions["cliLaunch"];
  driverContext?: Pick<DriverExecutionContext, "axProbeBinaryPath" | "visionOcrBinaryPath" | "cwd" | "timeoutMs">;
}

export type DaemonReadiness = { status: "online"; health: DaemonHealth } | { status: "offline" | "starting" | "unresponsive" };
export interface JoinedCallReceipt { receiptId: string; receiptState: "accepted" | "dispatched" }
export interface ReceiptLookupOptions { signal?: AbortSignal; availableJobs?: boolean; includeResult?: boolean; expected?: ReceiptIdentity }
export type ReceiptSelector = string | ReceiptKey | ReceiptReference;
const isReference = (selector: ReceiptSelector): selector is ReceiptReference => typeof selector === "object" && selector !== null && "format" in selector;

function daemonEvent(data: RawData): DaemonEvent {
  const bytes = Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  const value = parseJsonBytes(bytes);
  if (!value || typeof value !== "object" || !("type" in value) || typeof value.type !== "string" || !value.type ||
      !("timestamp" in value) || typeof value.timestamp !== "string") throw new Error("Invalid event envelope");
  return value as DaemonEvent;
}

export class DaemonUnavailableError extends Error {
  constructor(cause?: unknown) { super("EverythingConnect daemon is not running", { cause }); }
}
class DaemonStartingError extends DaemonRequestError {}

function interruptedReceiptRead(error: unknown): boolean {
  return error instanceof DaemonUnavailableError || error instanceof DaemonStartingError || hasCode(error, "ECONNRESET", "EPIPE", "ERR_STREAM_PREMATURE_CLOSE") ||
    (error instanceof DaemonRequestError && error.status === 503 && error.message === "Daemon is shutting down");
}

function retryableReceiptRead(error: unknown): boolean {
  return interruptedReceiptRead(error) || (error instanceof Error &&
    (error.name === "TimeoutError" || (hasCode(error, "ABORT_ERR") && error.cause instanceof Error && error.cause.name === "TimeoutError")));
}

interface RemoteRequest {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  text?: boolean;
  joinHeader?: string;
  admission?: { id: string; call: CallRequest; announce: (reference: ReceiptReference) => void; expectedFingerprint?: string };
  onStatus?: (status: number, headers: IncomingHttpHeaders, port: number) => void;
}
const idPath = (section: string, id: string) => "/api/" + section + "/" + encodeURIComponent(id);
const revisionQuery = ({ expectedRevision }: UpdateOptions) => expectedRevision === undefined ? "" : "?expectedRevision=" + encodeURIComponent(expectedRevision);
function conditionalMutation(path: string, options: UpdateOptions): string {
  // An older daemon must reject a guarded mutation rather than ignoring a new query parameter.
  return options.expectedRevision === undefined ? path : path + "/if-current" + revisionQuery(options);
}

export class DaemonClient {
  readonly registry: PackageRegistry;
  private readonly guard: SafetyGuard;
  private readonly receiptStore = new ReceiptStore();
  private readonly dispatcher = new DriverDispatcher();
  private readonly stop = new AbortController();
  private readonly sockets = new Map<WebSocket, Promise<void>>();
  private closing?: Promise<void>;
  private readonly timeout: number;

  constructor(private readonly options: DaemonClientOptions = {}) {
    this.registry = new PackageRegistry({ ...options, validateSnapshot: validateExposures });
    this.guard = new SafetyGuard({ destructivePolicy: options.destructivePolicy, interactive: false,
      auditDbPath: options.persistLocalAudit ? this.localAuditPath : undefined, deferAuditOpen: true });
    this.timeout = options.requestTimeoutMs ?? 720_000;
    if (!Number.isSafeInteger(this.timeout) || this.timeout < 1 || this.timeout > 2_147_483_647) throw new Error("Invalid client request timeout");
  }

  get stateDir(): string { return this.registry.stateDir; }
  private get localAuditPath(): string { return this.options.auditDbPath ?? join(this.stateDir, "audit.sqlite"); }

  private getSignal(signal?: AbortSignal): AbortSignal {
    return AbortSignal.any([this.stop.signal, ...(signal ? [signal] : [])]);
  }

  private async ensureLocalReceiptStore(requirePersistent: boolean, signal: AbortSignal): Promise<ReceiptStore> {
    let waited = false;
    try { waited = await this.receiptStore.openWhenAvailable(join(this.stateDir, "receipts.sqlite"), { signal }); }
    catch (error) {
      signal.throwIfAborted();
      if (error instanceof DaemonRequestError) throw error;
      if (requirePersistent || sqliteBusy(error)) throw new DaemonRequestError(503, "Persistent task receipts unavailable: " + errorMessage(error));
    }
    if (waited) await this.registry.refresh();
    signal.throwIfAborted();
    return this.receiptStore;
  }

  private async readLocalReceipts(query: ReceiptHistoryQuery, busyTimeoutMs: number, signal: AbortSignal): Promise<TaskReceipt[]> {
    try { return await readReceiptHistoryWhenAvailable(join(this.stateDir, "receipts.sqlite"), query, signal, busyTimeoutMs); }
    catch (error) {
      signal.throwIfAborted();
      if (error instanceof DaemonRequestError) throw error;
      throw new DaemonRequestError(503, "Persistent task receipts unavailable: " + errorMessage(error));
    }
  }

  private async connection(): Promise<DiscoveryRecord & { port: number }> {
    const record = await readDiscovery(this.stateDir);
    if (!record || !processExists(record.pid)) throw new DaemonUnavailableError();
    if (!record.port) {
      throw new DaemonStartingError(503, "Daemon is starting; try again shortly");
    }
    return { ...record, port: record.port };
  }

  private async request<T>(path: string, options: RemoteRequest = {}, allowSocket = true): Promise<T> {
    const signal = AbortSignal.any([this.getSignal(options.signal), AbortSignal.timeout(this.timeout)]);
    signal.throwIfAborted();
    const record = await this.connection();
    signal.throwIfAborted();
    const socket = allowSocket && this.options.preferSocket && record.socket;
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    if (body !== undefined && Buffer.byteLength(body) > maxRequestBytes) throw new DaemonRequestError(413, "Request exceeds 8 MiB");
    return new Promise<T>((done, reject) => {
      let connected = false;
      const request = httpRequest({
        method: options.method ?? "GET", path, hostname: socket ? "localhost" : "127.0.0.1", port: record.port,
        socketPath: socket ? socketPath(this.stateDir) : undefined, agent: false, signal,
        headers: {
          Host: socket ? "localhost" : "127.0.0.1:" + record.port,
          Authorization: "Bearer " + record.token,
          ...(options.joinHeader && { [callJoinHeader]: options.joinHeader }),
          ...(options.admission && { [callReceiptHeader]: options.admission.id }),
          ...(body !== undefined ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
        },
      }, response => {
        connected = true;
        if (options.admission && response.statusCode === 200) {
          const { id, call, announce, expectedFingerprint } = options.admission;
          if (response.headers["content-type"]?.split(";")[0] !== callReceiptMediaType) {
            reject(new DaemonRequestError(502, "The daemon did not acknowledge the call receipt stream")); response.destroy(); return;
          }
          void readCallReceiptStream(response, id, call, announce, expectedFingerprint).then(value => done(value as T), error => { reject(error); response.destroy(); });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("error", reject);
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 64 * 1024 * 1024) {
            reject(new Error("Daemon response exceeds 64 MiB"));
            response.destroy();
          } else chunks.push(chunk);
        });
        response.on("end", () => {
          try {
            const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
            const status = response.statusCode ?? 500;
            if (status < 200 || status >= 300) {
              let message = "Daemon request failed (HTTP " + status + ")";
              let affected: string | undefined;
              let receipt: string | undefined;
              let auditId: string | undefined;
              let receiptState: TaskReceiptState | undefined;
              let receiptStoreUnavailable: true | undefined;
              try {
                const data = parseJsonBytes(bytes) as Record<string, unknown> | null;
                if (typeof data?.error === "string") message = data.error;
                if (typeof data?.affectedInstallationId === "string" && installationIdPattern.test(data.affectedInstallationId)) affected = data.affectedInstallationId;
                if (typeof data?.receiptId === "string" && data.receiptId.length > 0 && data.receiptId.length <= 128) {
                  receipt = data.receiptId;
                  receiptState = receiptStateSchema.safeParse(data.receiptState).data;
                  if (data.receiptStoreUnavailable === true) receiptStoreUnavailable = true;
                  if (typeof data.auditId === "string" && data.auditId.length > 0 && data.auditId.length <= 128) auditId = data.auditId;
                }
              } catch { /* No API error body. */ }
              reject(receipt ? new TaskReceiptError(status, message, receipt, receiptState, auditId, receiptStoreUnavailable) : new DaemonRequestError(status, message, affected));
            } else {
              let value: unknown;
              try { value = options.text ? bytes.toString("utf8") : parseJsonBytes(bytes); }
              catch { throw new DaemonRequestError(502, "Daemon returned invalid UTF-8 JSON"); }
              options.onStatus?.(status, response.headers, record.port); done(value as T);
            }
          } catch (error) { reject(error); }
        });
      });
      request.on("socket", socket => {
        if (!socket.connecting) connected = true;
        else socket.once("connect", () => { connected = true; });
      });
      request.on("error", error => {
        reject(!connected && hasCode(error, "ECONNREFUSED", "ENOENT") ? new DaemonUnavailableError(error) : error);
      });
      request.end(body);
    }).catch(error => {
      if (socket && error instanceof DaemonUnavailableError) return this.request<T>(path, options, false);
      throw error;
    });
  }

  private async apply<T>(path: string, options: RemoteRequest, local: () => T | Promise<T>, refreshRegistry = true): Promise<T> {
    try { return await this.request<T>(path, options); }
    catch (error) {
      if (!(error instanceof DaemonUnavailableError) || this.options.fallback === false) throw error;
      this.getSignal(options.signal).throwIfAborted();
      if (refreshRegistry) await this.registry.refresh();
      this.getSignal(options.signal).throwIfAborted();
      return local();
    }
  }

  async health(signal?: AbortSignal): Promise<DaemonHealth | null> {
    try { return await this.request<DaemonHealth>("/api/health", { signal }); }
    catch (error) {
      if (error instanceof DaemonUnavailableError) return null;
      throw error;
    }
  }

  resultCache(signal?: AbortSignal) {
    return this.request<ReturnType<DriverDispatcher["getResultCacheStats"]>>("/api/drivers/cache", { signal });
  }

  clearResultCache(signal?: AbortSignal) {
    return this.request<{ releasedEntries: number; releasedBytes: number; invalidatedPendingKeys: number;
      cache: ReturnType<DriverDispatcher["getResultCacheStats"]> }>("/api/drivers/cache/clear", { method: "POST", body: {}, signal });
  }

  driverLoad(options: { packageId?: string; limit?: number } = {}, signal?: AbortSignal): Promise<DriverLoadReport> {
    const query = new URLSearchParams();
    if (options.packageId !== undefined) query.set("packageId", options.packageId);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    return this.request("/api/drivers/load?" + query, { signal });
  }

  /** Probe the actual daemon without starting a process or opening local storage. */
  async readiness(waitMs = 0, signal?: AbortSignal): Promise<DaemonReadiness> {
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 2_147_483_647) throw new Error("Invalid daemon readiness wait");
    const caller = this.getSignal(signal);
    caller.throwIfAborted();
    const budget = AbortSignal.timeout(waitMs || Math.min(3000, this.timeout));
    const stop = AbortSignal.any([caller, budget]);
    let status: "offline" | "starting" | "unresponsive" = "unresponsive";
    try {
      for (let interval = 25; ; interval = Math.min(250, interval * 2)) {
        status = "unresponsive";
        try {
          const health = await untilAborted(this.health(stop), stop);
          if (health !== null) {
            if (health.ok !== true || !Number.isSafeInteger(health.pid) || health.pid <= 0) throw new DaemonRequestError(502, "Invalid daemon health response");
            return { status: "online", health };
          }
          status = "offline";
        } catch (error) {
          stop.throwIfAborted();
          if (error instanceof DaemonStartingError) status = "starting";
          else if (!hasCode(error, "ECONNRESET", "EPIPE") &&
              !(error instanceof Error && error.cause instanceof Error && error.cause.name === "TimeoutError")) throw error;
        }
        if (!waitMs) return { status };
        await delay(interval, undefined, { signal: stop });
      }
    } catch (error) {
      caller.throwIfAborted();
      if (budget.aborted) return { status };
      throw error;
    }
  }

  async createStudioLaunchUrl(receiptId?: string): Promise<string> {
    const fragment = receiptId === undefined ? "" : studioReceiptFragment(receiptId);
    let port = 0;
    const result = await this.request<{ url: string }>("/api/studio/launch", { method: "POST",
      onStatus: (_status, _headers, activePort) => { port = activePort; } });
    const prefix = "http://127.0.0.1:" + port + "/api/studio/connect?ticket=";
    if (typeof result?.url !== "string" || !result.url.startsWith(prefix) || !/^[0-9a-f]{64}$/.test(result.url.slice(prefix.length))) {
      throw new DaemonRequestError(502, "Invalid Studio launch address");
    }
    return result.url + fragment;
  }

  kernelStatus(signal?: AbortSignal): Promise<KernelStatus> {
    return this.apply("/api/kernel", { signal }, () =>
      getKernelStatus(this.registry, { ...this.options.driverContext, signal: this.getSignal(signal) }));
  }

  quarantinedPackages(): Promise<QuarantinedPackage[]> {
    return this.apply("/api/quarantine", {}, () => this.registry.listQuarantined());
  }

  async removeQuarantined(filename: string): Promise<boolean> {
    try {
      const res = await this.apply(idPath("quarantine", filename), { method: "DELETE" }, async () => ({
        removed: await this.registry.removeQuarantined(filename),
      }));
      return res.removed;
    } catch (error) {
      if (error instanceof DaemonRequestError && error.status === 404) return false;
      throw error;
    }
  }

  async listReceipts(limit = 50, state?: TaskReceiptState, signal?: AbortSignal): Promise<TaskReceipt[]> {
    const query = new URLSearchParams({ limit: String(boundedReceiptLimit(limit)) });
    if (state !== undefined) query.set("state", parseRequest(receiptStateSchema, state));
    return this.apply("/api/receipts?" + query, { signal }, async () => {
      const saved = await this.readLocalReceipts({ limit, state }, 3000, this.getSignal(signal)), session = this.receiptStore.sessionOnly ? this.receiptStore.list(limit, state) : [];
      if (!session.length) return saved;
      const merged = new Map([...saved, ...session].map(r => [r.id, r]));
      return [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)).slice(0, boundedReceiptLimit(limit));
    }, false);
  }

  listJobs(query: JobHistoryQuery = {}, signal?: AbortSignal): Promise<JobHistoryPage> {
    return this.jobPage("/api/jobs/search", query, signal, (store, path, witness) => store.pageJobs(query, path, witness));
  }

  listJobHandles(query: JobHandleQuery = {}, signal?: AbortSignal): Promise<JobHandlePage> {
    return this.jobPage("/api/jobs/handles", query, signal, (store, path, witness) => store.pageJobHandles(query, path, witness));
  }

  private async jobPage<T extends JobHistoryPage | JobHandlePage>(route: string, query: unknown, signal: AbortSignal | undefined,
    read: (store: ReceiptStore, path: string, witness?: JobHistoryWitness) => T): Promise<T> {
    const path = join(this.stateDir, "receipts.sqlite");
    try { return await this.apply<T>(route, { method: "POST", body: query, signal }, () => read(this.receiptStore, path), false); }
    catch (error) {
      if (this.options.fallback === false || !(error instanceof DaemonRequestError) || error.status !== 404 || error.message !== "Unknown API route or method") throw error;
    }
    // Older authenticated daemons can still identify the receipt store using their existing history route.
    let witness: JobHistoryWitness;
    try { witness = readHistoryWitness(await this.request<unknown>("/api/receipts?limit=1", { signal })); }
    catch (error) {
      if (!(error instanceof DaemonUnavailableError)) throw error;
      this.getSignal(signal).throwIfAborted(); return read(this.receiptStore, path);
    }
    this.getSignal(signal).throwIfAborted();
    return { ...read(new ReceiptStore(), path, witness), source: "local-receipts" };
  }

  getReceipt(selector: ReceiptSelector, options?: AbortSignal | ReceiptLookupOptions): Promise<TaskReceipt | undefined> {
    return this.lookupReceipt(selector, options && "aborted" in options ? { signal: options } : options ?? {}, 3000);
  }

  async recoverReceipt(selected: string | ReceiptReference, signal?: AbortSignal): Promise<TaskReceipt> {
    const reference = typeof selected === "string" ? undefined : parseRequest(receiptReferenceSchema, selected);
    const id = typeof selected === "string" ? selected : reference!.receipt.id;
    const path = "/api/receipts/recover" + (reference ? "/if-current" : "");
    try {
      const row = await this.apply<TaskReceipt>(path, { method: "POST", body: reference ? { reference } : { receiptId: id }, signal },
        () => this.receiptStore.recoverReceipt(id, join(this.stateDir, "receipts.sqlite"), reference?.receipt), false);
      if (reference && (!matchesReceiptView(id, row, false, reference.receipt) || row.outcomeSource || row.state === "accepted" || row.state === "dispatched")) {
        throw new TaskReceiptError(502, "Recovery did not confirm the selected primary receipt", id);
      }
      return row;
    } catch (error) {
      if (reference && error instanceof DaemonRequestError && error.status === 404 && error.message === "Unknown API route or method") {
        throw new TaskReceiptError(501, "The running daemon does not support recovery by receipt reference", id);
      }
      throw error;
    }
  }

  async observeJob(body: ObserveJobRequest, signal?: AbortSignal): Promise<ObservedJob> {
    if (body?.waitMs !== undefined && (body.recordedOnly || body.until === "accepted")) {
      const request = parseRequest(observeJobSchema, body);
      return waitForRecordedOutcome(request, request.waitMs!, this.timeout, this.getSignal(signal), (query, stop) => this.observeJobOnce(query, stop), retryableReceiptRead);
    }
    return this.observeJobOnce(body, signal);
  }

  private observeJobOnce(body: ObserveJobRequest, signal?: AbortSignal): Promise<ObservedJob> {
    return this.apply("/api/jobs/observe", { method: "POST", body, signal }, () =>
      observeRecordedJob(this.registry, this.dispatcher, this.receiptStore, body, { ...this.options.driverContext, signal: this.getSignal(signal) }), false);
  }

  private async lookupReceipt(input: ReceiptSelector, { signal, availableJobs = false, includeResult = false, expected }: ReceiptLookupOptions,
    busyTimeoutMs: number, waitSupport?: (enabled: boolean) => void): Promise<TaskReceipt | undefined> {
    let reference: ReceiptReference | undefined, selector: string | ReceiptKey;
    if (isReference(input)) { reference = parseRequest(receiptReferenceSchema, input); selector = reference.receipt.id; }
    else selector = input;
    if (reference && expected && JSON.stringify(receiptIdentity(reference.receipt)) !== JSON.stringify(receiptIdentity(expected))) {
      throw new DaemonRequestError(400, "Conflicting receipt selections");
    }
    const byKey = typeof selector !== "string" ? parseRequest(receiptKeySchema, selector) : undefined;
    const params = new URLSearchParams(byKey);
    if (availableJobs) params.set("availableJobs", "true");
    const path = reference ? "/api/receipts/selected" : includeResult ? "/api/receipts/result" : (typeof selector === "string" ? idPath("receipts", selector) : "/api/receipt-lookup") + (params.size ? "?" + params : "");
    const body = { receiptId: typeof selector === "string" ? selector : undefined, byKey, availableJobs };
    const options: RemoteRequest = reference ? { method: "POST", body: { reference, availableJobs, includeResult }, signal }
      : includeResult ? { method: "POST", body, signal } : { signal };
    if (waitSupport) options.onStatus = (_status, headers) => waitSupport(headers[receiptWaitHeader] === "1");
    try {
      const receipt = await this.apply<TaskReceipt | undefined>(path, options, async () => {
        waitSupport?.(true);
        const local = this.receiptStore.sessionOnly ? this.receiptStore.get(selector, availableJobs, includeResult, true, reference?.receipt) : undefined;
        return local ?? (await this.readLocalReceipts({ ...body, includeResult, expected: reference?.receipt, limit: 1 }, busyTimeoutMs, this.getSignal(signal)))[0];
      }, false);
      if (receipt !== undefined && !matchesReceiptView(selector, receipt, includeResult, reference?.receipt ?? expected)) {
        const id = expected?.id ?? (typeof selector === "string" ? selector : undefined), message = "Received an inconsistent view of the selected receipt";
        throw id ? new TaskReceiptError(502, message, id) : new DaemonRequestError(502, message);
      }
      return receipt;
    } catch (error) {
      if (reference && error instanceof DaemonRequestError && error.status === 404 && error.message === "Unknown API route or method") {
        throw new DaemonRequestError(501, "The running daemon does not support receipt reference reads");
      }
      if (includeResult && error instanceof DaemonRequestError && error.status === 404 && error.message === "Unknown API route or method") {
        throw new DaemonRequestError(501, "The running daemon does not support explicit receipt result reads");
      }
      if (error instanceof DaemonRequestError && error.status === 404) return undefined;
      throw error;
    }
  }

  waitForReceipt(selector: ReceiptSelector, options: { timeoutMs?: number; signal?: AbortSignal; availableJobs?: boolean; includeResult?: boolean } = {}): Promise<TaskReceipt> {
    const reference = isReference(selector) ? parseRequest(receiptReferenceSchema, selector) : undefined;
    let supportsWait = false, rejectedWait = false, unavailable = false;
    let last: TaskReceipt | undefined;
    const read = async (target: string | ReceiptKey, signal: AbortSignal) => {
      try {
        const current = await this.lookupReceipt(reference ?? target, { ...options, signal }, 0, enabled => { supportsWait = enabled; });
        unavailable = false;
        if (current) last = current;
        return current;
      }
      catch (error) {
        if (retryableReceiptRead(error) ||
            (error instanceof DaemonRequestError && error.status === 503 && error.message === "Receipt storage is busy")) {
          unavailable = true; return undefined;
        }
        throw error;
      }
    };
    return waitForTerminalReceipt(isReference(selector) ? selector.receipt.id : selector, options.timeoutMs ?? 30_000, this.getSignal(options.signal), read, (original, signal, remaining) => {
      if (!original || !supportsWait || rejectedWait || original.id.length > 128) return;
      const waitMs = Math.min(remaining, maxReceiptWaitSlice(this.timeout));
      const query = { expected: reference?.receipt ?? receiptIdentity(original), availableJobs: options.availableJobs, includeResult: options.includeResult };
      const path = reference ? "/api/receipts/selected/wait" : "/api/receipt-wait";
      const body = reference ? { reference, waitMs, availableJobs: query.availableJobs, includeResult: query.includeResult } : { ...query, waitMs };
      return this.apply<TaskReceipt>(path, { method: "POST", body, signal },
        () => this.receiptStore.waitForHistory(original.id, waitMs, signal, { ...query, pathIfClosed: join(this.stateDir, "receipts.sqlite") }), false)
        .then(receipt => {
          if (!matchesReceiptView(original.id, receipt, Boolean(options.includeResult), original) || receipt.state === "accepted" || receipt.state === "dispatched") {
            throw new TaskReceiptError(502, "Received an unexpected response for the selected task receipt", original.id);
          }
          unavailable = false; last = receipt; return receipt;
        }).catch(error => {
          signal.throwIfAborted();
          if (error instanceof TaskReceiptError && error.receiptId !== original.id) throw new TaskReceiptError(502, "Received an error for a different receipt", original.id);
          if (error instanceof DaemonRequestError && error.status === 404 && error.message === "Unknown API route or method") {
            rejectedWait = true; return read(original.id, signal);
          }
          if (error instanceof TaskReceiptError && error.status === 408 && (error.receiptState === "accepted" || error.receiptState === "dispatched")) {
            unavailable = false; last = { ...original, state: error.receiptState }; return last;
          }
          if (retryableReceiptRead(error) || (error instanceof DaemonRequestError && error.status === 408)) { unavailable = true; return undefined; }
          if (error instanceof DaemonRequestError && !(error instanceof TaskReceiptError)) throw new TaskReceiptError(error.status, error.message, original.id);
          throw error;
        });
    }).catch(error => {
      this.getSignal(options.signal).throwIfAborted();
      if (error instanceof DaemonRequestError && error.status === 408) {
        const id = reference?.receipt.id ?? last?.id ?? (typeof selector === "string" ? selector : undefined);
        if (unavailable && (reference || last)) {
          const message = "Receipt storage was unavailable at the end of the wait";
          throw id ? new TaskReceiptError(503, message, id, last?.state) : new DaemonRequestError(503, message);
        }
        if (reference && !(error instanceof TaskReceiptError)) throw new TaskReceiptError(408, error.message, reference.receipt.id);
      }
      throw error;
    });
  }

  listPackages(signal?: AbortSignal): Promise<ConnectPackage[]> {
    return this.apply("/api/packages", { signal }, () => this.registry.list());
  }

  async syncCatalog(since?: string, signal?: AbortSignal): Promise<CatalogSyncResult> {
    if (since !== undefined && (typeof since !== "string" || !/^[a-f0-9]{64}$/.test(since))) throw new DaemonRequestError(400, "Expected a SHA-256 catalog revision");
    const path = "/api/catalog/sync" + (since === undefined ? "" : "?since=" + since);
    try { return await this.apply(path, { signal }, () => this.registry.syncCatalog(since), false); }
    catch (error) {
      if (!(error instanceof DaemonRequestError && error.status === 404)) throw error;
      const packages = await this.listPackages(signal), revision = catalogRevision(packages);
      return since === revision ? { mode: "unchanged", revision } : { mode: "full", revision, packages };
    }
  }

  async getPackage(id: string, signal?: AbortSignal): Promise<ConnectPackage | undefined> {
    try { return await this.apply(idPath("packages", id), { signal }, () => requirePackage(this.registry, id)); }
    catch (error) {
      if (error instanceof DaemonRequestError && error.status === 404) return undefined;
      throw error;
    }
  }

  register(pkg: unknown, { replace }: { replace?: boolean } = {}): Promise<ConnectPackage> {
    const path = "/api/packages" + (replace === undefined ? "" : "?replace=" + replace);
    return this.apply(path, { method: "POST", body: pkg }, () => this.registry.register(pkg, { replace }));
  }

  updatePackage(id: string, pkg: unknown, options: UpdateOptions = {}): Promise<ConnectPackage> {
    return this.apply(conditionalMutation(idPath("packages", id), options), { method: "PUT", body: pkg }, () => this.registry.update(id, pkg, options));
  }

  doctor(): Promise<DoctorReport> {
    return this.apply("/api/doctor", {}, () => doctorPackages(this.registry, this.options.driverContext, this.stop.signal));
  }

  doctorPackage(id: string): Promise<PackageHealthReport> {
    return this.apply(idPath("doctor", id), {}, () => doctorPackage(this.registry, id, this.options.driverContext));
  }

  verify(body?: VerifyRequest): Promise<VerifyReport> {
    return this.apply("/api/verify", { method: "POST", body }, () =>
      verifyPackages(this.registry, body, { ...this.options.driverContext, signal: this.stop.signal }));
  }

  verifyPackage(id: string, body?: VerifyRequest): Promise<PackageVerificationReport> {
    return this.apply(idPath("verify", id), { method: "POST", body }, () =>
      verifyPackage(this.registry, id, body, { ...this.options.driverContext, signal: this.stop.signal }));
  }

  planHostLinks(body: HostLinksRequest): Promise<HostProjectLinkPlan> {
    return this.apply("/api/host-links/plan", { method: "POST", body }, () => planHostLinks(this.registry, body, this.options.cliLaunch));
  }

  applyHostLinks(body: ApplyHostLinksRequest): Promise<HostProjectLinkResult> {
    return this.apply("/api/host-links/apply", { method: "POST", body }, () => applyHostLinks(this.registry, body, this.options.cliLaunch));
  }

  setProtocolExposure(id: string, exposure: ProtocolExposure, options: UpdateOptions = {}): Promise<ConnectPackage> {
    return this.apply(conditionalMutation(idPath("packages", id) + "/protocols", options), { method: "PATCH", body: exposure }, async () => {
      const updated = await this.registry.setProtocolExposure(id, exposure, options);
      if (!updated) throw new DaemonRequestError(404, "Unknown package: " + id);
      return updated;
    });
  }

  async remove(id: string, options: UpdateOptions = {}): Promise<boolean> {
    try {
      const result = await this.apply(conditionalMutation(idPath("packages", id), options), { method: "DELETE" }, async () => ({ removed: await this.registry.remove(id, options) }));
      return result.removed;
    } catch (error) {
      if (options.expectedRevision === undefined && error instanceof DaemonRequestError && error.status === 404) return false;
      throw error;
    }
  }

  call(body: CallRequest, signal?: AbortSignal): Promise<CallResult> {
    return this.performCall(body, signal);
  }

  /** Return the committed reference while the original foreground request is still running. */
  callWithReceipt(body: CallRequest, signal?: AbortSignal) {
    let deliver!: (value: ReceiptReference | undefined) => void;
    const receipt = new Promise<ReceiptReference | undefined>(resolve => { deliver = resolve; });
    let selected: ReceiptReference | undefined;
    const announce = (reference: ReceiptReference) => { selected = reference; deliver(structuredClone(reference)); };
    const result = (async () => {
      const request = parseRequest(callSchema, body), id = randomUUID();
      const expectedFingerprint = request.expectedCapability ? sha256Hex(canonicalJson({
        fingerprint: request.expectedCapability, dryRun: !!request.dryRun, args: request.args ?? {},
      })) : undefined;
      try {
        const value = await this.apply<CallResult>("/api/call/receipt", { method: "POST", body: request, signal, admission: { id, call: request, announce, expectedFingerprint } }, async () => {
          const stop = this.getSignal(signal), store = await this.ensureLocalReceiptStore(true, stop);
          return callCapability(this.registry, this.dispatcher, this.guard, request, { ...this.options.driverContext, signal: stop }, store, announce);
        });
        if (!selected || value?.receiptId !== selected.receipt.id) throw new DaemonRequestError(502, "Missing the original admission for this call");
        return value;
      } catch (error) {
        this.getSignal(signal).throwIfAborted();
        if (selected && !(error instanceof TaskReceiptError)) throw new TaskReceiptError(error instanceof DaemonRequestError ? error.status : 503,
          errorMessage(error), selected.receipt.id);
        if (!selected && error instanceof DaemonRequestError && error.status === 404 && error.message === "Unknown API route or method") {
          throw new DaemonRequestError(501, "The running daemon does not support early call receipts");
        }
        throw error;
      }
    })();
    void result.then(() => deliver(undefined), () => deliver(undefined));
    return { receipt, result };
  }

  /** Starts one call. Only an acknowledged match publishes a receipt before the result settles. */
  callWithJoinReceipt(body: CallRequest & { idempotencyKey: string; joinWaitMs: number }, signal?: AbortSignal) {
    let announce!: (notice: JoinedCallReceipt | undefined) => void;
    const joinedReceipt = new Promise<JoinedCallReceipt | undefined>(resolve => { announce = resolve; });
    const result = this.performCall(body, signal, announce);
    void result.then(() => announce(undefined), () => announce(undefined));
    return { joinedReceipt, result };
  }

  private async performCall(body: CallRequest, signal?: AbortSignal, announce?: (notice: JoinedCallReceipt) => void): Promise<CallResult> {
    const joining = body.joinWaitMs !== undefined;
    if (announce && (!joining || !body.idempotencyKey)) throw new DaemonRequestError(400, "A join receipt requires an idempotency key and a wait duration");
    if (joining) body = parseRequest(callSchema, body);
    let selected = false;
    let localStore: ReceiptStore | undefined;
    const response = await this.apply<CallResult | { joinReceipt: unknown }>("/api/call", { method: "POST", body, signal,
      ...(joining && { joinHeader: "1", onStatus: status => { selected = status === 202; } }),
    }, async () => {
      const stop = this.getSignal(signal), store = await this.ensureLocalReceiptStore(body.idempotencyKey !== undefined || body.retainResult === true, stop);
      if (announce) {
        const result = await callCapability(this.registry, this.dispatcher, this.guard, body, { ...this.options.driverContext, signal: stop }, store, true);
        if ("joinReceipt" in result) { selected = true; localStore = store; }
        return result;
      }
      return callCapability(this.registry, this.dispatcher, this.guard, body, { ...this.options.driverContext, signal: stop }, store);
    });
    if (!response || typeof response !== "object") throw new DaemonRequestError(502, "Invalid call response");
    if (!selected && "ok" in response && typeof response.ok === "boolean") return response;
    const selection = acknowledgedCall(selected ? response : undefined, body.protocol ?? "http");
    if (!selection) throw new DaemonRequestError(502, "Invalid call join acknowledgement");
    const follow = observedCallRequest(body);
    announce?.({ receiptId: selection.receiptId, receiptState: selection.state });
    if (localStore) return followCall(this.registry, localStore, selection, follow, this.getSignal(signal));
    const header = encodeCallJoin(selection);
    return waitForCallResult(selection, body.joinWaitMs!, this.timeout, this.getSignal(signal), async (waitMs, stop) => {
      const query = { ...follow, joinWaitMs: waitMs };
      try {
        return await this.apply<CallResult>("/api/call/follow", { method: "POST", joinHeader: header, body: query, signal: stop },
          () => followCall(this.registry, this.receiptStore, selection, query, stop, join(this.stateDir, "receipts.sqlite")), false);
      }
      catch (error) {
        if (error instanceof DaemonRequestError && error.status === 404 && error.message === "Unknown API route or method") {
          throw new DaemonRequestError(501, "The running daemon does not support following this call receipt");
        }
        throw error;
      }
    }, retryableReceiptRead);
  }

  ingest(body: IngestRequest, signal?: AbortSignal) {
    return this.apply("/api/ingest", { method: "POST", body, signal }, () =>
      ingestPackage(this.registry, body, { ...this.options.driverContext, signal: this.getSignal(signal) }));
  }

  deconstruct(body: DeconstructRequest, signal?: AbortSignal) {
    return this.apply("/api/deconstruct", { method: "POST", body, signal }, () =>
      deconstructPackage(this.registry, body, { ...this.options.driverContext, signal: this.getSignal(signal) }));
  }

  convert(body: ConvertRequest, signal?: AbortSignal): Promise<ConvertResult> {
    return this.apply("/api/convert", { method: "POST", body, signal }, () =>
      convertSoftware(this.registry, body, { ...this.options.driverContext, signal: this.getSignal(signal) }));
  }

  unpack(body: UnpackRequest, signal?: AbortSignal): Promise<UnpackResult> {
    return this.apply("/api/unpack", { method: "POST", body, signal }, () =>
      unpackSoftware(this.registry, body, { ...this.options.driverContext, signal: this.getSignal(signal) }));
  }

  nativeControl(body: NativeControlRequest, signal?: AbortSignal): Promise<NativeControlResponse> {
    return this.apply("/api/native-control", { method: "POST", body, signal }, async () => {
      const stop = this.getSignal(signal), store = await this.ensureLocalReceiptStore(false, stop);
      return executeNativeControl(this.registry, this.dispatcher, this.guard, body, { ...this.options.driverContext, signal: stop }, store);
    });
  }

  toolkitCatalog(signal?: AbortSignal) {
    return this.apply("/api/tools/catalog", { signal }, () =>
      getToolkitCatalog({ ...this.options.driverContext, signal: this.getSignal(signal) }));
  }

  enableToolkit(body: EnableToolkitRequest, signal?: AbortSignal): Promise<ConnectPackage> {
    return this.apply("/api/tools/enable", { method: "POST", body, signal }, () =>
      enableBuiltinToolkit(this.registry, body, this.options.cliLaunch));
  }

  runBuiltinTool(body: RunBuiltinToolRequest, signal?: AbortSignal): Promise<unknown> {
    return this.apply("/api/tools/run", { method: "POST", body, signal }, () =>
      runBuiltinTool(this.registry, body, { ...this.options.driverContext, signal: this.getSignal(signal) }));
  }

  async listHubTemplates(signal?: AbortSignal): Promise<HubTemplate[]> {
    try { return await this.request<HubTemplate[]>("/api/hub/templates", { signal }); }
    catch (error) {
      if (!(error instanceof DaemonUnavailableError) || this.options.fallback === false) throw error;
      this.getSignal(signal).throwIfAborted();
      return listHubTemplates();
    }
  }

  installHubTemplate(body: HubInstallRequest, signal?: AbortSignal): Promise<ConnectPackage> {
    return this.request("/api/hub/install", { method: "POST", body, signal });
  }

  synthesizeCdpTraffic(body: CdpPreviewRequest, signal?: AbortSignal): Promise<CdpTrafficPreview> {
    return this.request("/api/cdp/synthesize", { method: "POST", body, signal });
  }

  runningApps() {
    return this.apply("/api/system/running-apps", {}, () => getRunningApps({ ...this.options.driverContext, signal: this.stop.signal }));
  }

  export(body: ExportRequest, signal?: AbortSignal) {
    return this.apply("/api/export", { method: "POST", body, signal }, () => exportPackage(this.registry, body, this.getSignal(signal)));
  }

  recoverToolkit(body: ToolkitRecoveryRequest, signal?: AbortSignal) {
    return this.apply("/api/toolkits/recover", { method: "POST", body, signal }, () => recoverToolkit(body, this.getSignal(signal)), false);
  }

  importToolkit(body: ToolkitImportRequest, signal?: AbortSignal) {
    return this.apply("/api/toolkits/import", { method: "POST", body, signal }, () => importToolkit(this.registry, body, this.getSignal(signal)), false);
  }

  listToolkitInstallations(history = false, signal?: AbortSignal) {
    return this.apply("/api/toolkits/installations" + (history ? "?history=true" : ""), { signal },
      () => this.registry.listToolkitInstallations(history, this.getSignal(signal)), false);
  }

  pageToolkitInstallations(query: InstallationPageQuery = {}, signal?: AbortSignal) {
    const params = new URLSearchParams({ limit: String(query.limit ?? 30) });
    if (query.history !== undefined) params.set("history", String(query.history));
    if (query.cursor !== undefined) params.set("cursor", query.cursor);
    return this.apply("/api/toolkits/installations?" + params, { signal }, () => this.registry.pageToolkitInstallations(query, this.getSignal(signal)), false);
  }

  getToolkitInstallation(id: string, signal?: AbortSignal) {
    return this.apply("/api/toolkits/installations/" + encodeURIComponent(id), { signal }, () => this.registry.getToolkitInstallation(id, this.getSignal(signal)), false);
  }

  backupToolkitInstallation(body: MembershipBackupRequest, signal?: AbortSignal) {
    return this.apply("/api/toolkits/backup-membership", { method: "POST", body, signal }, () => backupInstallation(this.registry, body, this.getSignal(signal)), false);
  }

  verifyToolkitInstallation(body: InstallationVerificationRequest, signal?: AbortSignal) {
    return this.apply("/api/toolkits/verify-installation", { method: "POST", body, signal }, () => verifyInstallation(this.registry, body, this.getSignal(signal)), false);
  }

  getInstallationRepair(id: string, planRevision?: string, signal?: AbortSignal) {
    const suffix = planRevision === undefined ? "" : "?" + new URLSearchParams({ planRevision });
    return this.apply("/api/toolkits/installations/" + encodeURIComponent(id) + "/repair-receipt" + suffix, { signal },
      () => this.registry.getInstallationRepair(id, planRevision, this.getSignal(signal)), false);
  }

  uninstallToolkit(body: ToolkitRemovalRequest, signal?: AbortSignal) {
    return this.apply("/api/toolkits/uninstall", { method: "POST", body, signal }, () => uninstallToolkit(this.registry, body, this.getSignal(signal)), false);
  }

  upgradeToolkit(body: ToolkitUpgradeRequest, signal?: AbortSignal) {
    return this.apply("/api/toolkits/upgrade", { method: "POST", body, signal }, () => upgradeToolkit(this.registry, body, this.getSignal(signal)), false);
  }

  rollbackToolkit(body: ToolkitRollbackRequest, signal?: AbortSignal) {
    return this.apply("/api/toolkits/rollback", { method: "POST", body, signal }, () => rollbackToolkit(this.registry, body, this.getSignal(signal)), false);
  }

  getRollbackPoint(id: string, signal?: AbortSignal) {
    return this.apply("/api/toolkits/installations/" + encodeURIComponent(id) + "/rollback-point", { signal },
      () => this.registry.getRollbackPoint(id, this.getSignal(signal)), false);
  }

  discardRollbackPoint(id: string, signal?: AbortSignal) {
    return this.apply("/api/toolkits/installations/" + encodeURIComponent(id) + "/rollback-point", { method: "DELETE", signal },
      () => this.registry.discardRollbackPoint(id, this.getSignal(signal)), false);
  }

  skill(id: string): Promise<string> {
    return this.apply(idPath("skills", id), { text: true }, () => exportSkillMarkdown(requirePackage(this.registry, id)));
  }

  toolsManual(id: string): Promise<string> {
    return this.apply(idPath("tools-manual", id), { text: true }, () =>
      exportToolsManualMarkdown(requirePackage(this.registry, id), {
        sampleSynthesizer: schema => {
          const s = synthesizeCapabilityInput(schema);
          return s.ok ? s.input : undefined;
        },
      }));
  }

  openApi(id: string) {
    return this.apply(idPath("openapi", id), {}, () => exportOpenApiSpec(requirePackage(this.registry, id)));
  }

  clientConfigs(id?: string) {
    return this.apply(id ? idPath("client-configs", id) : "/api/client-configs?all=true", {}, () => generateClientConfigs({
      stateDir: this.stateDir, package: id ? requirePackage(this.registry, id) : undefined, cliLaunch: this.options.cliLaunch,
    }));
  }

  private auditPath(path: string, filter: AuditFilter): string {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filter)) {
      if (value !== undefined) query.set(key, String(value));
    }
    return path + (query.size ? "?" + query : "");
  }

  private localAudit(filter: AuditFilter): AuditSnapshot {
    const session = this.guard.auditSnapshot(filter);
    if (this.guard.auditPath === this.localAuditPath) return session;
    try {
      return mergeAuditSnapshot(session, readAuditHistory(this.localAuditPath, filter), filter.limit);
    } catch (error) { throw new DaemonRequestError(503, "Cannot read audit history: " + errorMessage(error)); }
  }

  async getAudit(filter: AuditFilter = {}, signal?: AbortSignal): Promise<AuditSnapshot> {
    const checked = parseRequest(auditFilterSchema, filter);
    const snapshot = await this.apply(this.auditPath("/api/audit", checked), { signal }, () => this.localAudit(checked), false);
    if (!matchesAuditSnapshot(snapshot, checked)) throw new DaemonRequestError(502, "Received an inconsistent audit snapshot");
    return snapshot;
  }

  async getAuditStorage(signal?: AbortSignal): Promise<AuditStorage> {
    const view = await this.apply("/api/audit/storage", { signal }, () => this.guard.auditStorage(this.localAuditPath), false);
    const result = auditStorageSchema.safeParse(view);
    if (!result.success) throw new DaemonRequestError(502, "Received inconsistent audit storage measurements");
    return result.data;
  }

  async compactAuditStorage(selected: AuditDatabase | AuditCompactSelection, signal?: AbortSignal): Promise<AuditCompaction> {
    const selection = parseRequest(auditCompactSelection, typeof selected === "string" ? { database: selected } : selected);
    const { database, ifStoreId } = selection;
    const path = "/api/audit/storage/compact" + (ifStoreId ? "/if-current" : "");
    const view = await this.apply(path, { method: "POST", body: selection, signal },
      () => this.guard.compactAudit(this.localAuditPath, database, this.getSignal(signal), ifStoreId), false);
    const checked = auditCompactionSchema.safeParse(view);
    if (!checked.success || checked.data.database !== database || (ifStoreId && checked.data.storeId !== ifStoreId)) {
      throw new DaemonRequestError(502, "Received inconsistent audit compaction measurements");
    }
    return checked.data;
  }

  async getAuditOverview(filter: AuditFilter = {}, options: { signal?: AbortSignal; allowLegacyPayloads?: boolean } = {}): Promise<AuditOverview> {
    const checked = parseRequest(auditFilterSchema, filter);
    let view: AuditOverview;
    try {
      view = await this.apply(this.auditPath("/api/audit/summary", checked), { signal: options.signal }, () => {
        const session = this.guard.auditOverview(checked);
        if (this.guard.auditPath === this.localAuditPath) return session;
        try {
          return mergeAuditOverview(session, readAuditSummaries(this.localAuditPath, checked), checked.limit);
        } catch (error) { throw new DaemonRequestError(503, "Cannot read audit history: " + errorMessage(error)); }
      }, false);
    } catch (error) {
      if (!(error instanceof DaemonRequestError && error.status === 404 && error.message === "Unknown API route or method")) throw error;
      if (!options.allowLegacyPayloads) throw new DaemonRequestError(501, "The running daemon does not support audit summaries");
      view = summarizeAuditSnapshot(await this.getAudit(checked, options.signal), checked);
    }
    if (!matchesAuditOverview(view, checked)) throw new DaemonRequestError(502, "Received an inconsistent audit overview");
    return view;
  }

  async getAuditEntry(selector: string | AuditSelection, signal?: AbortSignal) {
    const selection = parseRequest(auditSelectionSchema, typeof selector === "string" ? { auditId: selector } : selector);
    const { entryRevision: _expected, ...filters } = selection, query = { ...filters, limit: 1 };
    let detail: AuditDetail;
    try {
      detail = await this.apply("/api/audit/detail", { method: "POST", body: selection, signal },
        () => selectedAudit(this.localAudit(query).entries[0], selection), false);
    } catch (error) {
      if (!(error instanceof DaemonRequestError && error.status === 404 && error.message === "Unknown API route or method")) throw error;
      detail = selectedAudit((await this.getAudit(query, signal)).entries[0], selection);
    }
    if (!matchesAuditDetail(detail, selection) || auditListItem(detail.entry).entryRevision !== detail.entryRevision) {
      throw new DaemonRequestError(502, "Received inconsistent details for the selected audit");
    }
    return detail.entry;
  }

  audit(filter?: AuditFilter): Promise<AuditSnapshot> { return this.getAudit(filter); }

  resolveApproval(id: string, approve: boolean): Promise<{ resolved: true }> {
    return this.request(idPath("approvals", id), { method: "POST", body: { approve } });
  }

  private createEventSocket(record: DiscoveryRecord & { port: number }): WebSocket {
    const socket = new WebSocket("ws://127.0.0.1:" + record.port + "/ws", {
      headers: { Authorization: "Bearer " + record.token }, handshakeTimeout: 3_000, maxPayload: maxDaemonEventBytes,
    });
    this.sockets.set(socket, new Promise(resolve => socket.once("close", () => { this.sockets.delete(socket); resolve(); })));
    return socket;
  }

  async connectEvents(onEvent: (event: DaemonEvent) => void): Promise<WebSocket> {
    this.stop.signal.throwIfAborted();
    const record = await this.connection();
    this.stop.signal.throwIfAborted();
    const socket = this.createEventSocket(record);
    const listenerFailed = () => socket.close(1011, "Event listener failed");
    socket.on("message", (data, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (binary) { socket.close(1003, "Expected a text event"); return; }
      let event: DaemonEvent;
      try { event = daemonEvent(data); }
      catch { socket.close(1007, "Invalid daemon event"); return; }
      try { void Promise.resolve(onEvent(event)).catch(listenerFailed); }
      catch { listenerFailed(); }
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.on("error", reject);
      socket.once("close", () => reject(new DaemonUnavailableError()));
    });
    return socket;
  }

  /** Live, ordered events. Breaking the loop closes its socket; a disconnection is never replayed. */
  events(caller?: AbortSignal): AsyncGenerator<DaemonEvent> & AsyncDisposable {
    const lifetime = new AbortController(), returned = new Error("Event iterator returned");
    const signal = AbortSignal.any([this.getSignal(caller), lifetime.signal]);
    const stream = this.readEvents(signal);
    // A native generator queues return() behind a pending next(). Wake an idle socket first.
    return {
      next: (...args) => stream.next(...args).catch(error => {
        if (error === returned) return { done: true as const, value: undefined };
        throw error;
      }),
      return(value) { lifetime.abort(returned); return stream.return(value); },
      throw(error) { lifetime.abort(error); return stream.throw(error); },
      [Symbol.asyncIterator]() { return this; },
      async [Symbol.asyncDispose]() { await this.return(undefined); },
    };
  }

  private async *readEvents(signal: AbortSignal): AsyncGenerator<DaemonEvent> {
    signal.throwIfAborted();
    const record = await untilAborted(this.connection(), signal);
    signal.throwIfAborted();
    const socket = this.createEventSocket(record);
    let closeCode = 1006;
    socket.once("close", code => { closeCode = code; });
    const stop = () => {
      // A cancelled handshake emits an error even if the iterator has already removed its listeners.
      if (socket.readyState === WebSocket.CONNECTING) socket.once("error", () => {});
      socket.terminate();
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      // events.on pauses the underlying ws transport until the consumer catches up.
      for await (const [data, binary] of on(socket, "message", { signal, close: ["close"], highWaterMark: 16, lowWaterMark: 4 })) {
        signal.throwIfAborted();
        if (binary) throw new DaemonRequestError(502, "Expected a text event");
        let event: DaemonEvent;
        try { event = daemonEvent(data); }
        catch { throw new DaemonRequestError(502, "Invalid daemon event"); }
        yield event;
      }
      signal.throwIfAborted();
      if (closeCode !== 1000 && closeCode !== 1001) throw new DaemonRequestError(503, "Daemon event stream disconnected");
    } catch (error) { signal.throwIfAborted(); throw error; }
    finally { signal.removeEventListener("abort", stop); stop(); await this.sockets.get(socket); }
  }

  close(): Promise<void> { return this.closing ??= this.shutdown(); }

  private async shutdown(): Promise<void> {
    const closedSockets = [...this.sockets.values()];
    this.stop.abort(new Error("Daemon client closed"));
    for (const socket of this.sockets.keys()) socket.terminate();
    try {
      const settled = await Promise.allSettled([...closedSockets, this.guard.close(), this.dispatcher.close()]);
      const failure = settled.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
    } finally { this.receiptStore.close(); }
  }
}
