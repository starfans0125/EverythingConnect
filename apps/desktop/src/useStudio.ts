import { useCallback, useEffect, useRef, useState } from "react";
import type { AuditListItem, DaemonEvent, DaemonHealth, HubInstallRequest, RunningAppsResult } from "@everything-connect/daemon";
import type { ApprovalHeader } from "@everything-connect/daemon/audit-view";
import type { ConnectPackage } from "@everything-connect/ir";
import { api, ApiError, convertTarget, deconstruct, doctor, doctorPackage, enableToolkit, installHubTemplate as installTemplate,
  listHubTemplates, message, nativeControl, readPackageSnapshot, route, runBuiltinTool, synthesizeCdpTraffic, togglePackageProtocol, toolkitCatalog, unpackTarget, updatePackage, verify, verifyPackage, type AuditFilter, type StudioCatalog } from "./api.js";
import { createAuditRefresh, getAuditEntry, getAuditOverview } from "./studio-audit.js";

type Pending = ApprovalHeader & { key?: string; args?: Record<string, unknown>; readProblem?: string };
export type CallEvent = Extract<DaemonEvent, { type: "call:started" | "call:finished" }>;
export type ProbeEvent = Extract<DaemonEvent, { type: "deconstruct:progress" }>;
export type Studio = ReturnType<typeof useStudio>;

export function useStudio() {
  const [health, setHealth] = useState<DaemonHealth>();
  const [catalog, setCatalog] = useState<StudioCatalog>({ packages: [] });
  const catalogRef = useRef(catalog);
  const packages = catalog.packages;
  const [ready, setReady] = useState(false);
  const [problem, setProblem] = useState("");
  const [ws, setWs] = useState<"connecting" | "online" | "offline">("connecting");
  const [running, setRunning] = useState<RunningAppsResult>();
  const [appsError, setAppsError] = useState("");
  const [appsLoading, setAppsLoading] = useState(false);
  const [audit, setAudit] = useState<AuditListItem[]>([]);
  const [auditFilter, setAuditFilter] = useState<AuditFilter>({});
  const [auditError, setAuditError] = useState("");
  const [auditLoading, setAuditLoading] = useState(true);
  const [pending, setPending] = useState<Pending[]>([]);
  const [liveCalls, setLiveCalls] = useState<CallEvent[]>([]);
  const [lastCall, setLastCall] = useState<CallEvent>();
  const [probes, setProbes] = useState<ProbeEvent[]>([]);
  const approvalReads = useRef(new Map<string, { controller: AbortController; args?: Record<string, unknown> }>());
  const filterRef = useRef(auditFilter);
  const packagesVersion = useRef(0);
  const runningVersion = useRef(0);

  const reloadPackages = useCallback(async () => {
    const version = ++packagesVersion.current;
    try {
      const result = await readPackageSnapshot(catalogRef.current);
      if (version === packagesVersion.current) { catalogRef.current = result; setCatalog(result); setReady(true); setProblem(""); }
    } catch (error) {
      if (version === packagesVersion.current) { setReady(false); setProblem(message(error)); }
    }
  }, []);
  const [auditRefresh] = useState(() => createAuditRefresh(async (filter, signal, changedApprovals) => {
    try {
      const snapshot = await getAuditOverview(filter, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      if (!signal.aborted) {
        const changed = new Set(changedApprovals);
        setAudit(changed.size ? snapshot.entries.filter(item => item.status !== "pending-approval" || !changed.has(item.id)) : snapshot.entries);
        const revisions = new Map(snapshot.entries.filter(e => e.status === "pending-approval").map(e => [e.id, e.entryRevision]));
        const keep = new Set<string>();
        // WebSocket decisions received during this read supersede its headers for those IDs.
        const pending = snapshot.pendingApprovals.filter(header => !changed.has(header.id)).map(header => {
          const entryRevision = revisions.get(header.id), key = JSON.stringify([header.id, header.receiptId, header.packageId, header.capabilityId, header.createdAt, entryRevision]);
          keep.add(key);
          const existing = approvalReads.current.get(key);
          if (existing) return { ...header, key, args: existing.args };
          const read: { controller: AbortController; args?: Record<string, unknown> } = { controller: new AbortController() };
          approvalReads.current.set(key, read);
          void getAuditEntry({ auditId: header.id, receiptId: header.receiptId, packageId: header.packageId, capabilityId: header.capabilityId,
            status: "pending-approval", entryRevision }, read.controller.signal).then(entry => {
            if (read.controller.signal.aborted) return;
            if (entry.timestamp !== header.createdAt) throw new Error("审批创建时间与审计不匹配。");
            read.args = entry.args;
            setPending(items => items.map(item => item.key === key ? { ...item, args: entry.args } : item));
          }).catch(error => {
            if (read.controller.signal.aborted) return;
            approvalReads.current.delete(key);
            setPending(items => items.map(item => item.key === key ? { ...item, args: undefined, readProblem: message(error) } : item));
          });
          return { ...header, key };
        });
        for (const [key, read] of approvalReads.current) if (!keep.has(key)) { read.controller.abort(); approvalReads.current.delete(key); }
        setPending(items => changed.size ? [...pending, ...items.filter(item => changed.has(item.id))] : pending);
        setAuditError("");
      }
    } catch (error) {
      if (!signal.aborted) {
        const changed = new Set(changedApprovals);
        setAudit([]); setPending(items => items.filter(item => changed.has(item.id))); setAuditError(message(error));
        for (const read of approvalReads.current.values()) read.controller.abort();
        approvalReads.current.clear();
      }
    } finally {
      if (!signal.aborted) setAuditLoading(false);
    }
  }));
  const reloadAudit = useCallback(() => auditRefresh.reload(filterRef.current), [auditRefresh]);
  const changeAuditFilter = useCallback((filter: AuditFilter) => {
    filterRef.current = filter;
    setAuditFilter(filter);
    setAudit([]);
    setAuditError("");
    setAuditLoading(true);
    void reloadAudit();
  }, [reloadAudit]);
  const reloadApps = useCallback(async () => {
    const version = ++runningVersion.current;
    setAppsLoading(true);
    try {
      const next = await api<RunningAppsResult>("system/running-apps");
      if (version === runningVersion.current) { setRunning(next); setAppsError(next.errors.join("\n")); }
    } catch (error) {
      if (version === runningVersion.current) { setRunning(undefined); setAppsError(message(error)); }
    } finally { if (version === runningVersion.current) setAppsLoading(false); }
  }, []);
  const reloadHealth = useCallback(async () => { setHealth(await api<DaemonHealth>("health").catch(() => undefined)); }, []);
  const installHubTemplate = useCallback(async (request: HubInstallRequest) => {
    const pkg = await installTemplate(request);
    await Promise.all([reloadPackages(), reloadHealth()]);
    return pkg;
  }, [reloadPackages, reloadHealth]);
  const savePackage = useCallback(async (id: string, value: unknown, expectedRevision: string) => {
    const pkg = await updatePackage(id, value, expectedRevision);
    await reloadPackages();
    return pkg;
  }, [reloadPackages]);
  const toggleProtocol = useCallback(async (pkg: ConnectPackage, protocol: keyof ConnectPackage["exposedProtocols"]) => {
    try { await togglePackageProtocol(pkg, protocol); }
    catch (error) {
      if (error instanceof ApiError && error.status === 412) throw new Error("连接包版本已变化。请核对当前设置后再切换协议。");
      throw error;
    } finally { await reloadPackages(); }
  }, [reloadPackages]);
  const decide = useCallback(async (id: string, approve: boolean) => {
    try {
      await api(route("approvals", id), { method: "POST", body: { approve } });
      auditRefresh.approvalChanged(id);
      setPending(current => current.filter(item => item.id !== id));
    } catch (error) { if (!(error instanceof ApiError && error.status === 404)) throw error; }
    finally { void reloadAudit(); }
  }, [auditRefresh, reloadAudit]);

  useEffect(() => { void reloadApps(); }, [reloadApps]);
  useEffect(() => {
    let closed = false;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let delay = 800;
    const sync = () => { void reloadHealth(); void reloadPackages(); void reloadAudit(); };
    let catalogTimer: ReturnType<typeof setTimeout> | undefined;
    const syncCatalogSoon = () => {
      if (catalogTimer !== undefined) return;
      catalogTimer = setTimeout(() => { catalogTimer = undefined; void reloadPackages(); void reloadHealth(); }, 25);
    };
    let auditTimer: ReturnType<typeof setTimeout> | undefined;
    const syncAuditSoon = () => {
      if (auditTimer !== undefined) return;
      auditTimer = setTimeout(() => { auditTimer = undefined; void reloadAudit(); }, 70);
    };
    const receive = (event: DaemonEvent) => {
      switch (event.type) {
        case "registry:observation":
        case "package:updated": syncCatalogSoon(); break;
        case "call:started":
          setLiveCalls(calls => [event, ...calls.filter(call => call.id !== event.id)].slice(0, 50));
          setLastCall(event);
          break;
        case "call:finished":
          setLiveCalls(calls => calls.filter(call => call.id !== event.id));
          setLastCall(event);
          syncAuditSoon();
          break;
        case "audit:updated": syncAuditSoon(); break;
        case "approval:pending":
          auditRefresh.approvalChanged(event.id);
          setPending(items => items.some(item => item.id === event.id) ? items : [...items, event]);
          syncAuditSoon();
          break;
        case "approval:resolved":
          auditRefresh.approvalChanged(event.id);
          setPending(items => items.filter(item => item.id !== event.id));
          syncAuditSoon();
          break;
        case "deconstruct:progress":
          setProbes(items => [...items, event].slice(-100));
          break;
      }
    };
    const connect = () => {
      if (closed) return;
      const url = new URL("/ws", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(url);
      socket.onopen = () => { if (!closed) { delay = 800; setWs("online"); sync(); } };
      socket.onmessage = event => {
        if (closed) return;
        try { receive(JSON.parse(event.data) as DaemonEvent); } catch { /* Ignore malformed events. */ }
      };
      socket.onclose = () => {
        if (closed) return;
        setWs("offline"); setLiveCalls([]); setLastCall(undefined);
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 12_000);
      };
    };
    sync(); connect();
    const poll = setInterval(() => { if (socket?.readyState !== WebSocket.OPEN) sync(); else void reloadHealth(); }, 6_000);
    return () => {
      closed = true; auditRefresh.cancel();
      for (const read of approvalReads.current.values()) read.controller.abort();
      approvalReads.current.clear();
      clearInterval(poll); clearTimeout(timer); clearTimeout(auditTimer); clearTimeout(catalogTimer); socket?.close();
    };
  }, [auditRefresh, reloadAudit, reloadHealth, reloadPackages]);
  return { health, packages, catalogRevision: catalog.revision, ready, problem, ws, running, appsLoading, appsError, audit, auditFilter, auditError, auditLoading,
    pending, liveCalls, lastCall, probes, changeAuditFilter, reloadApps, reloadAudit, reloadPackages, savePackage, toggleProtocol,
    doctor, doctorPackage, verify, verifyPackage, deconstruct, convertTarget, unpackTarget, nativeControl, toolkitCatalog, enableToolkit, runBuiltinTool, listHubTemplates, installHubTemplate, synthesizeCdpTraffic, decide };
}
