import { useRef, useState } from "react";
import { Activity, AlertCircle, Boxes, FileJson2, FlaskConical, GitBranch, Radio, ScanLine, ShieldAlert, ShieldCheck, Terminal, Unplug } from "lucide-react";
import type { ConnectPackage } from "@everything-connect/ir";
import { DeconstructLabView, type LabShortcut } from "./DeconstructLabView.js";
import { PackageMatrixView, PackageOverlay, type PackageDialog } from "./PackageMatrixView.js";
import { ApprovalDecision, PlaygroundAuditView, type PlaySelection } from "./PlaygroundAuditView.js";
import { TopologyMeshView } from "./TopologyMeshView.js";
import { Badge } from "./ui.js";
import { useStudio } from "./useStudio.js";

const tabs = [
  { id: "map", icon: GitBranch, title: "协议星图拓扑", short: "拓扑" },
  { id: "lab", icon: ScanLine, title: "拆解与导入实验室", short: "导入" },
  { id: "packages", icon: Boxes, title: "连接包与转换矩阵", short: "连接包" },
  { id: "play", icon: FlaskConical, title: "实时调试与安全审计台", short: "调试审计" },
] as const;
type Tab = (typeof tabs)[number]["id"];

export default function App() {
  const studio = useStudio();
  const [tab, setTab] = useState<Tab>("map");
  const [dialog, setDialog] = useState<PackageDialog>();
  const [draft, setDraft] = useState<ConnectPackage>();
  const [selection, select] = useState<PlaySelection>();
  const [shortcut, setShortcut] = useState<LabShortcut>();
  const nonce = useRef(0);
  const main = useRef<HTMLElement>(null);
  const viewed = dialog && (studio.packages.find(pkg => pkg.id === dialog.packageId) ?? (draft?.id === dialog.packageId ? draft : undefined));

  function navigate(next: Tab) { setTab(next); main.current?.scrollTo({ top: 0 }); }
  function open(value: PackageDialog) { setDraft(undefined); setDialog(value); }
  function inspect(pkg: ConnectPackage) { setDraft(pkg); setDialog({ packageId: pkg.id, kind: "inspect" }); }
  function quick(kind: LabShortcut["kind"]) { setShortcut({ kind, nonce: ++nonce.current }); navigate("lab"); }
  function play(packageId: string, capabilityId: string) { setDialog(undefined); select({ packageId, capabilityId }); navigate("play"); }

  return <div className={`shell ${window.ecDesktop ? "electron-shell" : ""}`}>
    <aside className="rail">
      <div className="brand"><img src="/mark.svg" width="36" height="36" alt="" /><div><strong>EverythingConnect</strong><small>本地工作台</small></div></div>
      <nav className="navigation" aria-label="工作台视图"><span className="nav-label">工作区</span>{tabs.map(({ id, icon: Icon, title, short }, i) => <button key={id} className={`nav-item ${id === tab ? "current" : ""}`} aria-label={title} aria-current={id === tab ? "page" : undefined} onClick={() => navigate(id)}>
        <Icon size={18} /><span className="nav-full">{title}</span><span className="nav-short">{short}</span><small>{`0${i + 1}`}</small></button>)}</nav>
      <div className="rail-footer"><div className="row"><span className="rail-terminal"><Terminal size={16} /></span><span><strong>本机网关</strong><small>{studio.health ? `PID ${studio.health.pid}` : "未连接"}</small></span></div><span className={`rail-dot ${studio.health ? "online" : ""}`} /></div>
    </aside>
    <div className="workspace">
      <header className="statusbar"><div className="workspace-status"><Radio size={17} />工作台</div><div className="status-indicators">
        <Badge dot tone={studio.health ? "mint" : "amber"}>{studio.health ? "守护进程在线" : "守护进程未连接"}</Badge>
        <Badge dot tone={studio.ws === "online" ? "cyan" : ""}>{studio.ws === "online" ? "WebSocket 在线" : studio.ws === "connecting" ? "WebSocket 连接中" : "WebSocket 离线"}</Badge>
        <Badge tone={studio.running?.accessibilityTrusted === true ? "mint" : studio.running?.accessibilityTrusted === false ? "amber" : ""}><ShieldCheck size={14} />{studio.running?.accessibilityTrusted === true ? "辅助功能已授权" : studio.running?.accessibilityTrusted === false ? "辅助功能未授权" : "辅助功能状态未知"}</Badge>
        <Badge tone={studio.health?.mcpEndpoint ? "violet" : ""}><Unplug size={14} /><span className="mcp-text" title={studio.health?.mcpEndpoint}>{studio.health?.mcpEndpoint ? <>MCP <code>{studio.health.mcpEndpoint.replace(/^https?:\/\//, "")}</code></> : "MCP HTTP 未启用"}</span></Badge>
        {studio.health?.openapiEndpoint && <Badge tone="amber"><FileJson2 size={14} /><span title={studio.health.openapiEndpoint + "/openapi.json"}>OpenAPI <code>{new URL(studio.health.openapiEndpoint).host}</code></span></Badge>}
        <button className="icon-button status-refresh" title="刷新辅助功能状态" aria-label="刷新辅助功能状态" onClick={() => void studio.reloadApps()} disabled={studio.appsLoading}><Activity size={16} /></button>
      </div></header>
      <main className="workspace-scroll" ref={main}><div className="workspace-content">
        {studio.problem && <div className="connection-error" role="alert"><AlertCircle size={18} /><span>{studio.problem}</span><button className="button compact" onClick={() => void studio.reloadPackages()}>重试</button></div>}
        {studio.pending.length > 0 && <section className="approval-banner" aria-label="高危操作待审批"><header className="section-title" role="alert"><ShieldAlert size={19} /><h2>高危操作待审批</h2><Badge tone="red">{studio.pending.length}</Badge></header><div className="approval-banner-list">{studio.pending.map(item => <ApprovalDecision key={item.id} item={item} decide={studio.decide} />)}</div></section>}
        <div hidden={tab !== "map"}><TopologyMeshView studio={studio} inspect={inspect} goLab={() => navigate("lab")} git={() => quick("git")} mac={() => quick("mac")} goMatrix={() => navigate("packages")} /></div>
        <div hidden={tab !== "lab"}><DeconstructLabView studio={studio} shortcut={shortcut} inspect={inspect} /></div>
        <div hidden={tab !== "packages"}><PackageMatrixView studio={studio} open={open} goLab={() => navigate("lab")} importGit={() => quick("git")} /></div>
        <div hidden={tab !== "play"}><PlaygroundAuditView studio={studio} selection={selection} select={select} goLab={() => navigate("lab")} goMatrix={() => navigate("packages")} /></div>
      </div></main>
    </div>
    {viewed && dialog && <PackageOverlay key={`${dialog.packageId}:${dialog.kind}:${dialog.capabilityId ?? ""}`} pkg={viewed} allPackages={studio.packages} state={dialog} close={() => setDialog(undefined)} play={play} save={studio.savePackage} />}
  </div>;
}
