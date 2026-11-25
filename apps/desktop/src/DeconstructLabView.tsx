import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import { AppWindow, ArrowRight, AudioLines, Binary, FileCode2, FolderOpen, Layers3, LoaderCircle, Plug2, RefreshCw, ScanLine, Terminal, Upload } from "lucide-react";
import type { ClientConfigs, DeconstructRequest, IngestRequest, RunningAppsResult } from "@everything-connect/daemon";
import type { BinaryData, DeconstructResult } from "@everything-connect/deconstructor";
import type { ConnectPackage } from "@everything-connect/ir";
import { api, json, message } from "./api.js";
import { CdpPreviewPanel, ConnectHubPanel, LabProbeDetails } from "./Phase2LabPanels.js";
import { L4AutomationDetails } from "./Phase3PackageTools.js";
import { Badge, CopyButton, EvidenceList, PageHead } from "./ui.js";
import type { Studio } from "./useStudio.js";

export type LabShortcut = { kind: "git" | "mac"; nonce: number };
const layers = [
  { id: "L1-SYSTEM", label: "系统集成", detail: "Info.plist · URL Scheme · AppleScript", icon: Layers3, tone: "cyan" },
  { id: "L2-ELECTRON", label: "Electron 桥接", detail: "ASAR · AST / IPC · Bridge", icon: Binary, tone: "violet" },
  { id: "L3-UI-AX", label: "原生界面", detail: "Swift AXUIElement · 控件树", icon: ScanLine, tone: "mint" },
  { id: "L4-BINARY", label: "二进制指纹", detail: "Mach-O · 框架与符号", icon: AudioLines, tone: "amber" },
] as const;
const statuses: Record<string, string> = { running: "探测中", ok: "完成", partial: "部分可用", skipped: "已跳过", error: "探测失败", "permission-denied": "未授权", "not-running": "应用未运行" };
const kinds = ["cli", "mcp", "acp", "openapi"] as const;
const kindLabels = { cli: "CLI", mcp: "MCP", acp: "ACP", openapi: "OpenAPI" } as const;
type RunningApp = RunningAppsResult["apps"][number];
const appPaths = { notes: "/System/Applications/Notes.app", finder: "/System/Library/CoreServices/Finder.app" };

function argv(value: string): string[] {
  if (!value.trim()) return [];
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || !parsed.every(item => typeof item === "string")) throw new Error("启动参数必须是 JSON 字符串数组。");
  return parsed;
}

export function DeconstructLabView({ studio, shortcut, inspect, embedded = false }: { studio: Studio; shortcut?: LabShortcut; inspect: (pkg: ConnectPackage) => void; embedded?: boolean }) {
  const [path, setPath] = useState("");
  const [pid, setPid] = useState<number>();
  const [cdp, setCdp] = useState("");
  const [sqlite, setSqlite] = useState("");
  const [plist, setPlist] = useState("");
  const [showApps, setShowApps] = useState(false);
  const [showCdp, setShowCdp] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [job, setJob] = useState("");
  const [result, setResult] = useState<DeconstructResult>();
  const [registered, setRegistered] = useState<ConnectPackage>();
  const [probing, setProbing] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [probeError, setProbeError] = useState("");
  const [config, setConfig] = useState<string>();
  const [controlConfig, setControlConfig] = useState<string>();
  const [configError, setConfigError] = useState("");
  const [kind, setKind] = useState<IngestRequest["kind"]>("cli");
  const [source, setSource] = useState("");
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [args, setArgs] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState("");
  const [imported, setImported] = useState<ConnectPackage>();
  const handled = useRef(0);
  const progress = studio.probes.filter(event => event.id === job);
  const { running, reloadPackages } = studio;

  useEffect(() => {
    if (!studio.ready) return;
    const controller = new AbortController();
    void api<ClientConfigs>("client-configs?all=true", { signal: controller.signal }).then(configs => {
      setConfig(json(configs.deconstructor)); setControlConfig(json(configs.controlMcp.stdio)); setConfigError("");
    }).catch(error => { if (!controller.signal.aborted) setConfigError(message(error)); });
    return () => controller.abort();
  }, [studio.ready]);

  function chooseApp(app: RunningApp) {
    if (!app.bundlePath) return;
    setPath(app.bundlePath); setPid(app.pid); setShowApps(false); setProbeError("");
  }

  async function deconstruct(target: string, processId?: number, port?: number, sqlitePaths?: string[], plistPaths?: string[]) {
    const requestId = crypto.randomUUID();
    const body: DeconstructRequest = { appPath: target, pid: processId, cdpPort: port, requestId, sqlitePaths, plistPaths };
    setJob(requestId); setResult(undefined); setRegistered(undefined); setProbeError(""); setProbing(true);
    try { setResult(await studio.deconstruct(body)); }
    catch (error) { setProbeError(message(error)); }
    finally { setProbing(false); }
  }

  async function ingest(body: IngestRequest) {
    setImporting(true); setImportError(""); setImported(undefined);
    try { setImported(await api<ConnectPackage>("ingest", { method: "POST", body: { ...body, register: true } })); void reloadPackages(); }
    catch (error) { setImportError(message(error)); }
    finally { setImporting(false); }
  }

  function importGit() {
    setKind("cli"); setSource("git"); setImportError("");
    const existing = studio.packages.find(pkg => pkg.id === "git");
    if (existing) setImported(existing);
    else void ingest({ kind: "cli", binary: "git", discoverSubcommands: false });
  }

  useEffect(() => {
    if (!shortcut || shortcut.nonce === handled.current || !studio.ready) return;
    if (shortcut.kind === "git" && importing || shortcut.kind === "mac" && probing) return;
    handled.current = shortcut.nonce;
    if (shortcut.kind === "git") importGit();
    else {
      const app = running?.apps.find(item => item.bundleId === "com.apple.Notes" && item.bundlePath);
      const target = app?.bundlePath ?? appPaths.notes;
      setPath(target); setPid(app?.pid); setCdp(""); setSqlite(""); setPlist(""); void deconstruct(target, app?.pid);
    }
  }, [shortcut, running, importing, probing, studio.ready]);

  async function pick(openApi = false) {
    const fail = openApi ? setImportError : setProbeError;
    try {
      const selected = await window.ecDesktop?.pickAppOrFile();
      if (selected) applyPath(selected, openApi);
    } catch (error) { fail(message(error)); }
  }

  function applyPath(value: string, openApi = false) {
    if (openApi || /\.(ya?ml|json)$/i.test(value)) { setKind("openapi"); setSource(value); setImportError(""); }
    else if (/\.plist$/i.test(value)) {
      const paths = new Set(plist.split(/\r?\n/).map(path => path.trim()).filter(Boolean));
      paths.add(value);
      if (paths.size > 16) { setProbeError("最多可附加 16 个 Plist 配置文件。"); return; }
      setPlist([...paths].join("\n")); setProbeError("");
    } else { setPath(value); setPid(undefined); setProbeError(""); }
  }

  function drop(event: DragEvent, openApi = false) {
    event.preventDefault(); setDragging(false);
    try {
      const file = event.dataTransfer.files[0];
      const value = file ? window.ecDesktop?.getDroppedFilePath(file) : event.dataTransfer.getData("text/plain").trim();
      if (!value) throw new Error("浏览器无法读取拖入文件的本机路径，请粘贴绝对路径或从运行中应用点选。");
      applyPath(value, openApi);
    } catch (error) { (openApi ? setImportError : setProbeError)(message(error)); }
  }

  function submitImport(event: FormEvent) {
    event.preventDefault();
    const value = source.trim();
    if (!value) return;
    try {
      switch (kind) {
        case "cli": void ingest({ kind, binary: value }); break;
        case "mcp": void ingest({ kind, transport, endpoint: value, ...(transport === "stdio" ? { args: argv(args) } : {}) }); break;
        case "acp": void ingest({ kind, command: value, args: argv(args) }); break;
        case "openapi": void ingest({ kind, fileOrUrl: value, baseUrl: baseUrl.trim() || undefined }); break;
      }
    } catch (error) { setImportError(message(error)); }
  }

  async function register() {
    if (!result) return;
    setRegistering(true); setProbeError("");
    try { setRegistered(await api<ConnectPackage>("packages", { method: "POST", body: result.draftPackage })); void reloadPackages(); }
    catch (error) { setProbeError(message(error)); }
    finally { setRegistering(false); }
  }

  const inputLabel = kind === "cli" ? "可执行文件" : kind === "acp" ? "启动命令" : kind === "openapi" ? "规范文件或 URL" : transport === "http" ? "HTTP 端点" : "启动命令";
  return <>
    {!embedded && <PageHead index="04" eyebrow="高级实验室" title="拆解与导入实验室" actions={<Badge tone="cyan" dot>{window.ecDesktop ? "桌面文件接入" : "本机路径接入"}</Badge>} />}
    <ConnectHubPanel studio={studio} inspect={inspect} />
    <div className="lab-grid">
      <section className="surface tool-panel"><header className="section-head"><div className="section-title"><ScanLine size={18} /><h2>闭源软件四级拆解舱</h2></div><Badge>L1–L4</Badge></header>
        <form className="tool-body form" onSubmit={event => {
          event.preventDefault();
          const databases = [...new Set(sqlite.split(/\r?\n/).map(value => value.trim()).filter(Boolean))];
          if (databases.length > 16) { setProbeError("最多可附加 16 个 SQLite 数据库。"); return; }
          const plists = [...new Set(plist.split(/\r?\n/).map(value => value.trim()).filter(Boolean))];
          if (plists.length > 16) { setProbeError("最多可附加 16 个 Plist 配置文件。"); return; }
          if (path.trim()) void deconstruct(path.trim(), pid, showCdp && cdp ? Number(cdp) : undefined,
            databases.length ? databases : undefined, plists.length ? plists : undefined);
        }}>
          <div className={`dropzone ${dragging ? "dragging" : ""}`} onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={dropEvent => drop(dropEvent)}>
            <span className="drop-icon"><Upload size={22} /></span><strong>{window.ecDesktop ? "拖入 .app / .asar" : "输入本机应用或 ASAR 路径"}</strong>
            <div className="row wrap">{window.ecDesktop && <button className="button compact" type="button" onClick={() => void pick()}><FolderOpen size={15} />选择文件</button>}
              <button className="button compact" type="button" aria-expanded={showApps} onClick={() => { if (!showApps) void studio.reloadApps(); setShowApps(!showApps); }}><AppWindow size={15} />本机运行中应用</button></div>
          </div>
          {showApps && <div className="app-picker"><div className="row spread"><strong>本机运行中应用</strong><button type="button" className="icon-button" title="刷新应用列表" aria-label="刷新应用列表" onClick={() => void studio.reloadApps()} disabled={studio.appsLoading}><RefreshCw size={15} className={studio.appsLoading ? "spin" : ""} /></button></div>
            {studio.appsError && <p className="warning compact-text" title={studio.appsError}>无法完整读取应用列表或辅助功能状态。</p>}
            {running?.apps.some(app => app.bundlePath) ? <div className="app-results">{running.apps.filter(app => app.bundlePath).map(app => <button type="button" key={app.pid} className="list-choice" onClick={() => chooseApp(app)} title={app.bundlePath}><AppWindow size={15} /><span>{app.name}<small>{app.bundleId}</small></span><code>{app.pid}</code></button>)}</div> : <p className="muted">{studio.appsLoading ? "正在读取应用列表…" : "未找到带有路径的运行中应用。"}</p>}
          </div>}
          <label className="field">应用路径 <input value={path} onChange={event => { setPath(event.target.value); setPid(undefined); }} required placeholder="/Applications/应用.app" spellCheck={false} /></label>
          <label className="field">附加 SQLite 数据库路径（选填）<textarea rows={2} value={sqlite} onChange={event => setSqlite(event.target.value)} placeholder="/path/to/data.sqlite" spellCheck={false} /></label>
          <label className="field">附加 Plist 配置文件路径（选填）<textarea rows={2} value={plist} onChange={event => setPlist(event.target.value)} placeholder="/path/to/settings.plist" spellCheck={false} /></label>
          <div className="row wrap"><button className="button text-button compact" type="button" onClick={() => applyPath(appPaths.notes)}>备忘录</button><button className="button text-button compact" type="button" onClick={() => applyPath(appPaths.finder)}>访达</button>{pid && <Badge>PID {pid}</Badge>}<button className="button text-button compact" type="button" onClick={() => setShowCdp(!showCdp)} aria-expanded={showCdp}>CDP 设置</button></div>
          {showCdp && <label className="field">本机 CDP 端口（选填）<input type="number" min={1} max={65535} value={cdp} onChange={event => setCdp(event.target.value)} /></label>}
          <div className="row wrap"><button className="button primary" disabled={probing || !path.trim() || !studio.ready}>{probing ? <LoaderCircle size={16} className="spin" /> : <ScanLine size={16} />}{probing ? "拆解进行中" : "开始四级拆解"}</button>
            {controlConfig && <CopyButton value={controlConfig} label="复制主控转换 MCP 配置（ec mcp）" />}
            {config ? <CopyButton value={config} label="复制只读拆解 MCP 配置" /> : <button type="button" className="button" disabled title={configError || undefined}><Plug2 size={16} />复制拆解 MCP 配置</button>}
          </div>
          {controlConfig && <details className="details"><summary><img className="agent-icon" src="/agents/claude.svg" width={16} height={16} alt="" /><img className="agent-icon" src="/agents/cursor.svg" width={16} height={16} alt="" /><img className="agent-icon" src="/agents/antigravity.svg" width={16} height={16} alt="" />让外部 Agent 直接调用 ec 转换并原生操控其他软件（Control MCP）</summary><pre>{controlConfig}</pre></details>}
          {config && <details className="details"><summary>只读底层拆解器 MCP 配置（ec deconstruct-mcp）</summary><pre>{config}</pre></details>}
          {probeError && <p className="error" role="alert">{probeError}</p>}
        </form>
      </section>
      <section className="surface tool-panel"><header className="section-head"><div className="section-title"><Plug2 size={18} /><h2>既有协议导入舱</h2></div><Badge>L0</Badge></header>
        <form className="tool-body form" onSubmit={submitImport} onDragOver={event => { if (kind === "openapi") event.preventDefault(); }} onDrop={event => { if (kind === "openapi") drop(event, true); }}>
          <div className="segments" aria-label="来源协议">{kinds.map(value => <button type="button" className={kind === value ? "selected" : ""} aria-pressed={kind === value} key={value} onClick={() => { setKind(value); setSource(""); setImportError(""); }} disabled={importing}>{kindLabels[value]}</button>)}</div>
          {kind === "mcp" && <label className="field">传输方式<select value={transport} onChange={event => { setTransport(event.target.value as typeof transport); setSource(""); }}><option value="stdio">stdio</option><option value="http">HTTP</option></select></label>}
          <label className="field">{inputLabel}<input required value={source} onChange={event => setSource(event.target.value)} placeholder={kind === "openapi" ? "/本机路径/openapi.yaml" : kind === "mcp" && transport === "http" ? "http://127.0.0.1:43901/mcp" : kind === "cli" ? "例如 git" : "可执行文件的绝对路径"} spellCheck={false} /></label>
          {kind === "openapi" && <><label className="field">覆盖基础 URL（选填）<input type="url" value={baseUrl} onChange={event => setBaseUrl(event.target.value)} /></label>{window.ecDesktop && <button className="button" type="button" onClick={() => void pick(true)}><FolderOpen size={15} />选择 OpenAPI 文件</button>}</>}
          {(kind === "acp" || (kind === "mcp" && transport === "stdio")) && <label className="field">启动参数（JSON 数组，选填）<textarea rows={3} value={args} onChange={event => setArgs(event.target.value)} placeholder='["--stdio"]' spellCheck={false} /></label>}
          <button className="button primary" disabled={importing || !source.trim() || !studio.ready}>{importing ? <LoaderCircle size={16} className="spin" /> : <ArrowRight size={16} />}{importing ? "正在导入" : "导入并注册"}</button>
          {importError && <p className="error" role="alert">{importError}</p>}
          {imported && <button type="button" className="list-choice success-choice" onClick={() => inspect(imported)}><FileCode2 size={17} /><span>{imported.name}<small>已注册 · {imported.capabilities.length} 项能力</small></span><ArrowRight size={15} /></button>}
          {!imported && !importing && kind === "cli" && <button type="button" className="button text-button" disabled={!studio.ready} onClick={importGit}><Terminal size={16} />导入本机 Git CLI</button>}
        </form>
      </section>
    </div>
    <div className="section-head probe-heading"><div className="section-title"><AudioLines size={18} /><h2>四级探测记录</h2></div>{result && <Badge tone="cyan">{result.report.target.name} · {result.report.capabilityCount} 项能力</Badge>}</div>
    <div className="probe-grid">{layers.map(({ id, label, detail, icon: Icon, tone }, index) => {
      const report = result?.report.probes.find(item => item.layer === id);
      const event = [...progress].reverse().find(item => item.stage === "probe" && item.layer === id);
      const live = event?.stage === "probe" ? event : undefined;
      const state = report?.status ?? live?.status;
      const caps = report?.capabilities ?? live?.summary?.capabilities ?? [];
      return <article className={`probe-card surface ${tone} ${state === "running" ? "probing" : ""}`} key={id}>
        <header><span className="node-icon"><Icon size={18} /></span><div><span className="eyebrow">L{index + 1}</span><h3>{label}</h3></div><Badge tone={state === "ok" ? "mint" : state === "error" ? "red" : state === "running" ? "cyan" : ""}>{state ? statuses[state] : "待探测"}</Badge></header>
        <p className="muted">{detail}</p>{state && state !== "running" && <p className="mono">{report?.capabilities.length ?? live?.summary?.count ?? 0} 项能力</p>}
        {report?.diagnostics.length ? <details className="details"><summary>探测诊断（{report.diagnostics.length}）</summary><ul>{report.diagnostics.map((line, i) => <li key={i}>{line}</li>)}</ul></details> : null}
        {report && <LabProbeDetails report={report} />}
        {id === "L4-BINARY" && report?.data != null && <L4AutomationDetails data={report.data as BinaryData} />}
        {caps.length > 0 && <div className="probe-evidence">{caps.map((cap, i) => <details className="details" key={`${cap.id}:${i}`} open={i === 0 || undefined}><summary>{cap.name}</summary><EvidenceList evidence={cap.evidence} /></details>)}</div>}
      </article>;
    })}</div>
    {result && <div className="row wrap lab-result"><Badge tone={registered ? "mint" : "cyan"}>{registered ? "已注册" : "ConnectIR 草稿"}</Badge><span className="mono">{result.draftPackage.id}</span>{registered ? <button className="button" onClick={() => inspect(registered)}><ArrowRight size={16} />查看连接包</button> : <button className="button primary" onClick={() => void register()} disabled={registering}><Plug2 size={16} />{registering ? "正在注册" : "注册至统一网关"}</button>}</div>}
    <CdpPreviewPanel studio={studio} />
  </>;
}
