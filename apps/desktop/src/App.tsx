import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Activity, AlertCircle, Boxes, ChevronRight, FileJson2, FlaskConical, FolderOpen, GitBranch, ListChecks, Monitor, Moon, RefreshCw, ScanLine, Search, ShieldAlert, ShieldCheck, Sun, Terminal, Unplug } from "lucide-react";
import type { ConnectPackage } from "@everything-connect/ir";
import { CommandMenu } from "./CommandMenu.js";
import { DeconstructLabView, type LabShortcut } from "./DeconstructLabView.js";
import { MobiusMark } from "./MobiusMark.js";
import { PackageMatrixView, PackageOverlay, useMatrixActions, type PackageDialog } from "./PackageMatrixView.js";
import { ApprovalDecision, PlaygroundAuditView, type PlaySelection } from "./PlaygroundAuditView.js";
import { useTheme } from "./theme.js";
import { TopologyMeshView } from "./TopologyMeshView.js";
import { Badge } from "./ui.js";
import { useStudio } from "./useStudio.js";

const tabs = [
  { id: "map", icon: GitBranch, title: "协议星图拓扑", short: "拓扑", description: "查看已注册来源、ConnectIR 路由和各协议出口。" },
  { id: "lab", icon: ScanLine, title: "拆解与导入实验室", short: "导入", description: "拆解本机应用，或导入 CLI、MCP、ACP 与 OpenAPI。" },
  { id: "packages", icon: Boxes, title: "连接包与转换矩阵", short: "连接包", description: "浏览注册表、核验连接包并配置协议暴露与宿主接入。" },
  { id: "play", icon: FlaskConical, title: "实时调试与安全审计台", short: "调试审计", description: "预演能力调用，查看审批队列与调用审计。" },
] as const;
type Tab = (typeof tabs)[number]["id"];

const themes = [
  { id: "light", label: "浅色", command: "浅色纸面", icon: Sun },
  { id: "dark", label: "深色", command: "深色碳黑", icon: Moon },
  { id: "system", label: "系统", command: "跟随系统", icon: Monitor },
] as const;
const commandShortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl+K";

function trackSpotlight(event: PointerEvent<HTMLElement>) {
  if (event.pointerType !== "mouse") return;
  const card = (event.target as Element).closest<HTMLElement>(".package-card, .hub-card, .probe-card");
  if (!card) return;
  const { left, top } = card.getBoundingClientRect();
  card.style.setProperty("--spot-x", `${event.clientX - left}px`);
  card.style.setProperty("--spot-y", `${event.clientY - top}px`);
}

export default function App() {
  const studio = useStudio();
  const matrix = useMatrixActions(studio);
  const [theme, setTheme] = useTheme();
  const [commandOpen, setCommandOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("map");
  const [dialog, setDialog] = useState<PackageDialog>();
  const [draft, setDraft] = useState<ConnectPackage>();
  const [selection, select] = useState<PlaySelection>();
  const [shortcut, setShortcut] = useState<LabShortcut>();
  const nonce = useRef(0);
  const main = useRef<HTMLElement>(null);
  const viewed = dialog && (studio.packages.find(pkg => pkg.id === dialog.packageId) ?? (draft?.id === dialog.packageId ? draft : undefined));
  const currentTab = tabs.find(view => view.id === tab)!;

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey ||
          !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
      if (document.querySelector("dialog[open]:not(.command-menu)")) return;
      event.preventDefault();
      setCommandOpen(open => !open);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  function navigate(next: Tab) { setTab(next); main.current?.scrollTo({ top: 0 }); }
  function open(value: PackageDialog) { setDraft(undefined); setDialog(value); }
  function inspect(pkg: ConnectPackage) { setDraft(pkg); setDialog({ packageId: pkg.id, kind: "inspect" }); }
  function quick(kind: LabShortcut["kind"]) { setShortcut({ kind, nonce: ++nonce.current }); navigate("lab"); }
  function play(packageId: string, capabilityId: string) { setDialog(undefined); select({ packageId, capabilityId }); navigate("play"); }

  return <div className={`shell ${window.ecDesktop ? "electron-shell" : ""}`}>
    <aside className="rail">
      <div className="brand"><span className="brand-mark"><MobiusMark flowing={studio.liveCalls.length > 0} /></span><div><strong lang="en">EverythingConnect</strong><small>v0.5</small></div></div>
      <nav className="navigation" aria-label="工作台视图"><span className="nav-label">工作区</span>{tabs.map(({ id, icon: Icon, title, short }, i) => <button key={id} className={`nav-item ${id === tab ? "current" : ""}`} aria-label={title} aria-current={id === tab ? "page" : undefined} onClick={() => navigate(id)}>
        <Icon size={18} /><span className="nav-full">{title}</span><span className="nav-short">{short}</span><small>{`0${i + 1}`}</small></button>)}</nav>
      <div className="rail-footer"><div className="row"><span className="rail-terminal"><Terminal size={16} /></span><span><strong>本机网关</strong><small>{studio.health ? `PID ${studio.health.pid}` : "未连接"}</small></span></div><span className={`rail-dot ${studio.health ? "online" : ""}`} /></div>
    </aside>
    <div className="workspace">
      <header className="statusbar topbar">
        <div className="workspace-status"><span>工作台</span><ChevronRight size={13} /><currentTab.icon size={15} /><strong>{currentTab.title}</strong></div>
        <div className="topbar-tools">
          <button className="button quiet command-trigger" title={`搜索与命令 (${commandShortcut})`} aria-label="搜索与命令" aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K" onClick={() => setCommandOpen(true)}>
            <Search size={16} /><span>搜索与命令</span><kbd>{commandShortcut}</kbd></button>
          <div className="segments theme-switch" role="group" aria-label="外观">{themes.map(({ id, icon: Icon, label }) =>
            <button type="button" key={id} aria-label={label} title={label} aria-pressed={theme === id} onClick={() => setTheme(id)}><Icon size={15} /></button>)}</div>
          <button className="icon-button quiet status-refresh" title="刷新辅助功能状态" aria-label="刷新辅助功能状态" onClick={() => void studio.reloadApps()} disabled={studio.appsLoading}><RefreshCw size={15} /></button>
        </div>
        <div className="status-indicators">
        <Badge dot tone={studio.health ? "mint" : "amber"}>{studio.health ? "守护进程在线" : "守护进程未连接"}</Badge>
        <Badge dot tone={studio.ws === "online" ? "cyan" : ""}>{studio.ws === "online" ? "WebSocket 在线" : studio.ws === "connecting" ? "WebSocket 连接中" : "WebSocket 离线"}</Badge>
        <Badge tone={studio.running?.accessibilityTrusted === true ? "mint" : studio.running?.accessibilityTrusted === false ? "amber" : ""}><ShieldCheck size={14} />{studio.running?.accessibilityTrusted === true ? "辅助功能已授权" : studio.running?.accessibilityTrusted === false ? "辅助功能未授权" : "辅助功能状态未知"}</Badge>
        <Badge tone={studio.health?.mcpEndpoint ? "violet" : ""}><Unplug size={14} /><span className="mcp-text" title={studio.health?.mcpEndpoint}>{studio.health?.mcpEndpoint ? <>MCP <code>{studio.health.mcpEndpoint.replace(/^https?:\/\//, "")}</code></> : "MCP HTTP 未启用"}</span></Badge>
        <Badge tone={studio.health?.openapiEndpoint ? "cyan" : ""}><FileJson2 size={14} /><span title={studio.health?.openapiEndpoint && studio.health.openapiEndpoint + "/openapi.json"}>{studio.health?.openapiEndpoint ? <>OpenAPI <code>{new URL(studio.health.openapiEndpoint).host}</code></> : "OpenAPI 未启用"}</span></Badge>
      </div></header>
      <main className="workspace-scroll" ref={main} onPointerMove={trackSpotlight}><div className="workspace-content">
        {studio.problem && <div className="connection-error" role="alert"><AlertCircle size={18} /><span>{studio.problem}</span><button className="button compact" onClick={() => void studio.reloadPackages()}>重试</button></div>}
        {studio.pending.length > 0 && <section className="approval-banner" aria-label="高危操作待审批"><header className="section-title" role="alert"><ShieldAlert size={19} /><h2>高危操作待审批</h2><Badge tone="amber">{studio.pending.length}</Badge></header><div className="approval-banner-list">{studio.pending.map(item => <ApprovalDecision key={item.id} item={item} decide={studio.decide} />)}</div></section>}
        <div hidden={tab !== "map"}><TopologyMeshView studio={studio} inspect={inspect} goLab={() => navigate("lab")} git={() => quick("git")} mac={() => quick("mac")} goMatrix={() => navigate("packages")} /></div>
        <div hidden={tab !== "lab"}><DeconstructLabView studio={studio} shortcut={shortcut} inspect={inspect} /></div>
        <div hidden={tab !== "packages"}><PackageMatrixView studio={studio} matrix={matrix} open={open} goLab={() => navigate("lab")} importGit={() => quick("git")} /></div>
        <div hidden={tab !== "play"}><PlaygroundAuditView studio={studio} selection={selection} select={select} goLab={() => navigate("lab")} goMatrix={() => navigate("packages")} /></div>
      </div></main>
    </div>
    {viewed && dialog && <PackageOverlay key={`${dialog.packageId}:${dialog.kind}:${dialog.capabilityId ?? ""}`} pkg={viewed} allPackages={studio.packages} state={dialog} close={() => setDialog(undefined)} play={play} save={studio.savePackage} />}
    {commandOpen && <CommandMenu studio={studio} close={() => setCommandOpen(false)}
      inspect={(packageId, capabilityId) => open({ packageId, capabilityId, kind: "inspect" })} play={play}
      views={tabs.map(({ id, title, icon, description }, index) => ({ id, icon, description, label: `0${index + 1} ${title}`, run: () => navigate(id) }))}
      actions={[
        { id: "doctor", label: "全部体检", icon: Activity, description: "检查所有连接包的能力绑定与证据状态。", disabled: !matrix.enabled || matrix.checking,
          run: () => { navigate("packages"); void matrix.checkAll(); } },
        { id: "verify", label: "全部契约预演", icon: ListChecks, description: matrix.liveReadOnly ? "预演全部连接包，并按当前「实跑只读」设置执行只读能力。" : "预演全部连接包的能力契约，不实跑只读能力。",
          disabled: !matrix.enabled || matrix.verifyingAll, run: () => { navigate("packages"); void matrix.verifyAll(); } },
        { id: "hosts", label: "项目宿主配置", icon: FolderOpen, description: "为目标项目生成宿主配置与变更预览。", disabled: !matrix.enabled,
          run: () => { navigate("packages"); matrix.setShowHost(true); } },
        ...themes.map(({ id, command, icon }) => ({ id, label: `外观：${command}`, icon, keywords: id,
          description: id === "system" ? "跟随系统外观设置。" : `切换至${command}外观。`, run: () => setTheme(id) })),
      ]} />}
  </div>;
}
