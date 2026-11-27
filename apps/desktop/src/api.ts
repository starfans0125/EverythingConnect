import type { ApplyHostLinksRequest, AuditFilter, AuditSnapshot, CatalogSyncResult, CdpPreviewRequest, CdpTrafficPreview,
  ConvertRequest, ConvertResult, DaemonClient, DeconstructRequest, DoctorReport, EnableToolkitRequest, HostLinksRequest, HubInstallRequest,
  NativeControlRequest, NativeControlResponse, PackageVerificationReport, RunBuiltinToolRequest, UnpackRequest, UnpackResult, VerifyReport } from "@everything-connect/daemon";
import type { DeconstructResult, PackageHealthReport } from "@everything-connect/deconstructor";
import type { ConnectPackage } from "@everything-connect/ir";
import type { HostProjectLinkPlan, HostProjectLinkResult, HubTemplate, LocalToolchainReport } from "@everything-connect/transpilers";
import type { DesktopBridge } from "../electron/bridge.js";

declare global { interface Window { ecDesktop?: DesktopBridge } }

export type { AuditSnapshot, AuditFilter };
export type CallResult = Awaited<ReturnType<DaemonClient["call"]>>;
export type ExportResult = Awaited<ReturnType<DaemonClient["export"]>>;

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly affectedInstallationId?: string, readonly receiptId?: string, readonly serverMessage?: string,
    readonly receiptStoreUnavailable?: true) { super(message); }
}

interface ApiOptions { method?: string; body?: unknown; text?: boolean; signal?: AbortSignal;
  toolkitOperation?: string; keepalive?: boolean; joinHeader?: string; receiptRequestId?: string }

export async function apiResponse(path: string, options: ApiOptions = {}): Promise<Response> {
  const response = await fetch("/api/" + path, {
    method: options.method ?? "GET", signal: options.signal, credentials: "same-origin", cache: "no-store",
    keepalive: options.keepalive,
    headers: { ...(options.body !== undefined && { "Content-Type": "application/json" }),
      ...(options.toolkitOperation && { "X-EC-Toolkit-Operation": options.toolkitOperation }),
      ...(options.joinHeader && { "X-EC-Call-Join": options.joinHeader }),
      ...(options.receiptRequestId && { "X-EC-Receipt-Request": options.receiptRequestId }) },
    ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    throw new ApiError(response.status, response.status === 401 ? "Studio 会话未连接或已失效，请重新从终端或桌面应用打开。" :
      problem?.error ? `请求失败：${problem.error}` : `请求失败（HTTP ${response.status}）`,
      typeof problem?.affectedInstallationId === "string" ? problem.affectedInstallationId : undefined,
      typeof problem?.receiptId === "string" ? problem.receiptId : undefined, typeof problem?.error === "string" ? problem.error : undefined,
      problem?.receiptStoreUnavailable === true ? true : undefined);
  }
  return response;
}

export async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const response = await apiResponse(path, options);
  return (options.text ? await response.text() : await response.json()) as T;
}
export const route = (section: string, id: string) => `${section}/${encodeURIComponent(id)}`;
export interface StudioCatalog { packages: ConnectPackage[]; revision?: string }

export async function readPackageSnapshot(previous: StudioCatalog): Promise<StudioCatalog> {
  const path = "catalog/sync" + (previous.revision ? "?since=" + encodeURIComponent(previous.revision) : "");
  let result: CatalogSyncResult;
  try { result = await api<CatalogSyncResult>(path); }
  catch (error) {
    if (error instanceof ApiError && error.status === 404) return { packages: await api<ConnectPackage[]>("packages") };
    throw error;
  }
  if (result.mode === "unchanged" && result.revision === previous.revision) return previous;
  if (result.mode === "delta" && result.baseRevision === previous.revision) {
    const packages = new Map(previous.packages.map(pkg => [pkg.id, pkg]));
    for (const id of result.removed) packages.delete(id);
    for (const pkg of result.packages) packages.set(pkg.id, pkg);
    return { revision: result.revision, packages: [...packages.keys()].sort().map(id => packages.get(id)!) };
  }
  if (result.mode !== "full") result = await api<CatalogSyncResult>("catalog/sync");
  if (result.mode !== "full") throw new Error("未能取得完整的连接包目录。");
  return { revision: result.revision, packages: result.packages };
}
export const message = (error: unknown) => error instanceof Error ? error.message : "操作未完成";
export const json = (value: unknown) => JSON.stringify(value ?? null, null, 2);

export const listHubTemplates = (signal?: AbortSignal) => api<HubTemplate[]>("hub/templates", { signal });
export const installHubTemplate = (body: HubInstallRequest, signal?: AbortSignal) =>
  api<ConnectPackage>("hub/install", { method: "POST", body, signal });
export const deconstruct = (body: DeconstructRequest, signal?: AbortSignal) =>
  api<DeconstructResult>("deconstruct", { method: "POST", body, signal });
export const convertTarget = (body: ConvertRequest, signal?: AbortSignal) =>
  api<ConvertResult>("convert", { method: "POST", body, signal });
export const unpackTarget = (body: UnpackRequest, signal?: AbortSignal) =>
  api<UnpackResult>("unpack", { method: "POST", body, signal });
export const nativeControl = (body: NativeControlRequest, signal?: AbortSignal) =>
  api<NativeControlResponse>("native-control", { method: "POST", body, signal });
export const toolkitCatalog = (signal?: AbortSignal) =>
  api<LocalToolchainReport>("tools/catalog", { signal });
export const enableToolkit = (body: EnableToolkitRequest, signal?: AbortSignal) =>
  api<ConnectPackage>("tools/enable", { method: "POST", body, signal });
export const runBuiltinTool = (body: RunBuiltinToolRequest, signal?: AbortSignal) =>
  api<unknown>("tools/run", { method: "POST", body, signal });
export const synthesizeCdpTraffic = (body: CdpPreviewRequest, signal?: AbortSignal) =>
  api<CdpTrafficPreview>("cdp/synthesize", { method: "POST", body, signal });
export const updatePackage = (id: string, body: unknown, expectedRevision: string) =>
  api<ConnectPackage>(route("packages", id) + "/if-current?expectedRevision=" + encodeURIComponent(expectedRevision), { method: "PUT", body });
export async function togglePackageProtocol(pkg: ConnectPackage, protocol: keyof ConnectPackage["exposedProtocols"]): Promise<ConnectPackage> {
  const revision = await jsonDigest(pkg);
  return api<ConnectPackage>(route("packages", pkg.id) + "/protocols/if-current?expectedRevision=" + revision,
    { method: "PATCH", body: { [protocol]: !Boolean(pkg.exposedProtocols[protocol]) } });
}
export const doctor = () => api<DoctorReport>("doctor");
export const doctorPackage = (id: string) => api<PackageHealthReport>(route("doctor", id));
export const verify = (liveReadOnly?: boolean) => api<VerifyReport>("verify", { method: "POST", body: { liveReadOnly } });
export const verifyPackage = (id: string, liveReadOnly?: boolean) =>
  api<PackageVerificationReport>(route("verify", id), { method: "POST", body: { liveReadOnly } });
export const planHostLinks = (body: HostLinksRequest) =>
  api<HostProjectLinkPlan>("host-links/plan", { method: "POST", body });
export const applyHostLinks = (body: ApplyHostLinksRequest) =>
  api<HostProjectLinkResult>("host-links/apply", { method: "POST", body });
export async function textDigest(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}
export const jsonDigest = (value: unknown) => textDigest(JSON.stringify(value));
export function auditPath(path: string, filter: AuditFilter) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) if (value !== undefined) query.set(key, String(value));
  return path + (query.size ? "?" + query : "");
}

export async function copyText(value: string): Promise<void> {
  if (window.ecDesktop) await window.ecDesktop.copyText(value);
  else if (navigator.clipboard) await navigator.clipboard.writeText(value);
  else throw new Error("浏览器未开放剪贴板访问，请直接选择并复制文本。");
}
