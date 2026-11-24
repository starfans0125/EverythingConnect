import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowRight, Box, Boxes, Clipboard, Compass, Database, FileText, Folder, GitBranch, LoaderCircle, NotebookPen, Plug2, Radio, RefreshCw, Square } from "lucide-react";
import type { CdpTrafficPreview } from "@everything-connect/daemon";
import type { BinaryData, ElectronData, ElectronFinding, ProbeReport, SystemData } from "@everything-connect/deconstructor";
import type { ConnectPackage } from "@everything-connect/ir";
import type { HubTemplate, HubTemplateId } from "@everything-connect/transpilers";
import { message } from "./api.js";
import { Badge } from "./ui.js";
import type { Studio } from "./useStudio.js";

const templateLabels = {
  "macos-notes": { icon: NotebookPen, name: "备忘录", summary: "列出、搜索与创建备忘录" },
  "macos-finder": { icon: Folder, name: "访达", summary: "读取所选项目与常用文件夹" },
  "macos-clipboard-notify": { icon: Clipboard, name: "剪贴板与通知", summary: "读写文本剪贴板，发送本机通知" },
  "macos-safari-tabs": { icon: Compass, name: "Safari 标签页", summary: "浏览已打开的标签页，打开网址" },
  "git-essentials": { icon: GitBranch, name: "Git 基础操作", summary: "查看仓库状态、提交、变更和分支" },
  "sqlite-explorer": { icon: Database, name: "SQLite 浏览器", summary: "只读查看本机数据库的表与数据行" },
  "obsidian-vault": { icon: NotebookPen, name: "Obsidian 笔记库", summary: "搜索、读取和写入本机 Markdown 笔记" },
  "blender-headless": { icon: Box, name: "Blender 无界面模式", summary: "查看场景并渲染单帧 PNG" },
  "libreoffice-headless": { icon: FileText, name: "LibreOffice 无界面模式", summary: "使用隔离的配置转换文档" },
  "chrome-tabs": { icon: Compass, name: "Chrome 标签页", summary: "浏览已打开的标签页，打开网址" },
} satisfies Record<HubTemplateId, { icon: typeof Boxes; name: string; summary: string }>;
const templateFields = {
  dbPath: { label: "数据库路径", placeholder: "/path/to/data.sqlite" },
  cwd: { label: "Git 仓库目录", placeholder: "/path/to/repo" },
  vaultDir: { label: "Obsidian 笔记库目录", placeholder: "/path/to/vault" },
};

function TemplateCard({ template, studio, inspect }: { template: HubTemplate; studio: Studio; inspect: (pkg: ConnectPackage) => void }) {
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { icon: Icon, name, summary } = templateLabels[template.id];
  const field = (Object.keys(templateFields) as (keyof typeof templateFields)[]).find(key => template.parameters.includes(key));
  const existing = studio.packages.find(pkg => pkg.id === template.id);

  async function install(event: FormEvent) {
    event.preventDefault();
    if (busy || !studio.ready || (field && !path.trim())) return;
    setError(""); setBusy(true);
    try { await studio.installHubTemplate({ templateId: template.id, ...(field && { [field]: path.trim() }) }); }
    catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }

  return <article className="surface hub-card">
    <div className="row spread"><div className="section-title"><Icon size={17} /><h3>{name}</h3></div>{template.platform && <Badge>macOS</Badge>}</div>
    <p className="muted">{summary}</p>
    <form className="form hub-card-form" onSubmit={event => void install(event)}>
      {field && !existing && <label className="field">{templateFields[field].label}
        <input required value={path} onChange={event => setPath(event.target.value)} spellCheck={false}
          placeholder={templateFields[field].placeholder} />
      </label>}
      {existing ? <button type="button" className="button compact" onClick={() => inspect(existing)}><ArrowRight size={15} />查看连接包</button> :
        <button className="button compact" disabled={busy || !studio.ready || Boolean(field && !path.trim())}>
          {busy ? <LoaderCircle size={15} className="spin" /> : <Plug2 size={15} />}{busy ? "正在接入" : "一键安装接入"}
        </button>}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  </article>;
}

export function ConnectHubPanel({ studio, inspect }: { studio: Studio; inspect: (pkg: ConnectPackage) => void }) {
  const [templates, setTemplates] = useState<HubTemplate[]>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const { ready, listHubTemplates } = studio;
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    void listHubTemplates(controller.signal).then(items => {
      if (!controller.signal.aborted) { setTemplates(items); setError(""); }
    }).catch(error => { if (!controller.signal.aborted) setError(message(error)); });
    return () => controller.abort();
  }, [ready, revision, listHubTemplates]);
  return <section className="phase2-section" aria-labelledby="hub-heading">
    <header className="section-head probe-heading"><div className="section-title"><Boxes size={18} /><h2 id="hub-heading">ConnectHub 精选连接模板舱</h2></div>
      {templates && <Badge tone="cyan">{templates.length} 个模板</Badge>}</header>
    {error && <div className="row wrap" role="alert"><p className="error">{error}</p><button className="button compact" onClick={() => { setError(""); setRevision(value => value + 1); }}><RefreshCw size={15} />重试</button></div>}
    {!templates && !error && <p className="muted" role="status">{ready ? "正在读取模板…" : "等待本机守护进程连接"}</p>}
    {templates && <div className="hub-grid">{templates.map(template => <TemplateCard key={template.id} template={template} studio={studio} inspect={inspect} />)}</div>}
  </section>;
}

export function CdpPreviewPanel({ studio }: { studio: Studio }) {
  const [port, setPort] = useState("9222");
  const [duration, setDuration] = useState("5000");
  const [preview, setPreview] = useState<CdpTrafficPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => active.current?.abort(), []);

  async function capture(event: FormEvent) {
    event.preventDefault();
    if (active.current || !studio.ready) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true); setPreview(undefined); setError("");
    try { setPreview(await studio.synthesizeCdpTraffic({ port: Number(port), durationMs: Number(duration) }, controller.signal)); }
    catch (error) { if (!controller.signal.aborted) setError(message(error)); }
    finally { active.current = undefined; setBusy(false); }
  }

  return <section className="phase2-section" aria-labelledby="cdp-heading">
    <header className="section-head probe-heading"><div className="section-title"><Radio size={18} /><h2 id="cdp-heading">CDP 实时流量预览</h2></div><Badge tone="mint">只读 · 本机开发页</Badge></header>
    <form className="cdp-form" onSubmit={event => void capture(event)}>
      <label className="field">CDP 端口<input type="number" min={1} max={65535} required disabled={busy} value={port} onChange={event => setPort(event.target.value)} /></label>
      <label className="field">录制时长（毫秒）<input type="number" min={1} max={30000} required disabled={busy} value={duration} onChange={event => setDuration(event.target.value)} /></label>
      <div className="row wrap"><button className="button primary" disabled={busy || !studio.ready}>{busy ? <LoaderCircle size={16} className="spin" /> : <Radio size={16} />}{busy ? "正在录制" : "录制并预览 HTTP 路由"}</button>
        {busy && <button className="button" type="button" onClick={() => active.current?.abort()}><Square size={15} />取消</button>}</div>
    </form>
    {error && <p className="error cdp-feedback" role="alert">{error}</p>}
    {preview && <div className="cdp-feedback"><p className="row wrap" role="status"><Badge tone="cyan">{preview.traceCount} 条请求</Badge><span className="muted">{preview.operations.length ? "仅显示路由结构" : "未观察到同源 HTTP 请求"}</span></p>
      {preview.operations.length > 0 && <ul className="route-list">{preview.operations.map(({ method, pathTemplate, count }) =>
        <li key={method + " " + pathTemplate}><Badge>{method}</Badge><code>{pathTemplate}</code><span className="mono" aria-label={`${count} 条请求`}>{count}</span></li>)}</ul>}
    </div>}
  </section>;
}

function Metadata({ label, values }: { label: string; values: readonly string[] }) {
  return <details className="details"><summary>{label}（{values.length}）</summary>
    {values.length ? <ul className="lab-metadata">{values.map((value, index) => <li key={`${value}:${index}`}><code>{value}</code></li>)}</ul> : <p className="muted">无记录</p>}
  </details>;
}

export function LabProbeDetails({ report }: { report: ProbeReport }) {
  if (report.layer === "L1-SYSTEM") {
    const data = report.data as SystemData | null | undefined;
    const entitlements = data?.entitlements;
    return <>
      {entitlements && <><details className="details"><summary>签名权限（Entitlements）</summary>
        <dl className="lab-attributes"><dt>应用沙盒</dt><dd>{entitlements.sandboxed ? "已声明" : "未声明"}</dd>
          <dt>网络客户端</dt><dd>{entitlements.network.client ? "已声明" : "未声明"}</dd>
          <dt>网络服务端</dt><dd>{entitlements.network.server ? "已声明" : "未声明"}</dd></dl>
      </details><Metadata label="XPC 服务" values={entitlements.xpcServices} /><Metadata label="App Groups" values={entitlements.applicationGroups} /></>}
      {data?.sqliteDatabases?.map(db => <details className="details" key={db.dbPath}>
        <summary>SQLite 表结构（{db.tables.length}{db.truncated ? "+" : ""}）</summary>
        <p className="break-text"><code>{db.dbPath}</code></p>
        <div className="lab-metadata">{db.tables.map(table => <dl className="lab-columns" key={table.name}><dt><code>{table.name}</code></dt>
          {table.columns.map(column => <dd key={column.name}><code>{column.name}</code><span className="muted">{column.type}{column.primaryKeyOrder > 0 ? " · 主键" : ""}</span></dd>)}</dl>)}</div>
      </details>)}
      {data?.plistFiles?.map(file => <details className="details" key={file.plistPath}>
        <summary>Plist 结构（{file.entryCount}{file.truncated ? "+" : ""}）</summary>
        <p className="row wrap break-text"><code>{file.plistPath}</code><Badge>{file.format}</Badge></p>
        {file.entries.length > 0 && <ul className="lab-metadata">{file.entries.map(({ keyPath, valueType }) =>
          <li className="break-text" key={keyPath}><code>{keyPath}</code><span className="muted"> · {valueType}</span></li>)}</ul>}
      </details>)}
    </>;
  }
  if (report.layer === "L2-ELECTRON") {
    const data = report.data as ElectronData | null | undefined;
    const findings = data?.findings ?? [];
    const handlers = findings.filter(item => item.kind === "ipc-handle" || item.kind === "ipc-on");
    const bridgeMethods = findings.flatMap(bridge => (bridge.methods ?? []).map(method => ({ bridge, method })));
    if (!bridgeMethods.length && !handlers.length) return null;
    const byChannel = new Map<string, ElectronFinding | null>();
    for (const handler of handlers) if (handler.confidence >= 0.9) {
      const key = handler.kind + ":" + handler.name;
      byChannel.set(key, byChannel.has(key) ? null : handler);
    }
    return <details className="details"><summary>Electron 桥接与 IPC 签名</summary>
      <ul className="lab-metadata">
        {bridgeMethods.map(({ bridge, method }, index) => {
          const kind = method.ipcMode === "send" ? "ipc-on" : "ipc-handle";
          const handler = method.ipcChannel && byChannel.get(kind + ":" + method.ipcChannel);
          const params = [...(method.params ?? []), ...(method.restParam ? ["..." + method.restParam] : [])];
          return <li className="break-text" key={index}><code>{bridge.name}.{method.name}({params.join(", ")})</code>
            {method.ipcChannel && <span className="muted"> → {method.ipcMode}: <code>{method.ipcChannel}</code>
              {handler && <> · <code>{handler.file}:{handler.line}</code></>}</span>}
          </li>;
        })}
        {handlers.map((handler, index) => <li className="break-text" key={"ipc:" + index}>
          <code>ipcMain.{handler.kind === "ipc-handle" ? "handle" : "on"}: {handler.name}{handler.params && `(${handler.params.join(", ")})`}</code>
          <span className="muted"> · <code>{handler.file}:{handler.line}</code></span>
        </li>)}
      </ul>
    </details>;
  }
  if (report.layer !== "L4-BINARY") return null;
  const data = report.data as BinaryData | null | undefined;
  if (!data || (!data.objc && !data.exportedSymbols.length)) return null;
  return <>{data.objc && <><Metadata label="Objective-C 类" values={data.objc.classes} />
    <Metadata label="Objective-C Selector" values={data.objc.selectors} /></>}
    <Metadata label="已导出符号" values={data.exportedSymbols} />
  </>;
}
