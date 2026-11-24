import { useEffect, useRef, useState, type PointerEvent } from "react";
import {
  Activity, AlertCircle, Boxes, ChevronRight, FileJson2, FlaskConical, FolderOpen, GitBranch,
  ListChecks, Monitor, Moon, RefreshCw, Search, ShieldAlert, ShieldCheck, Sparkles, Sun, Terminal, Unplug,
} from "lucide-react";
import type { ConnectPackage } from "@everything-connect/ir";
import { CommandMenu } from "./CommandMenu.js";
import { ConnectHomeView } from "./ConnectHomeView.js";
import { DeconstructLabView, type LabShortcut } from "./DeconstructLabView.js";
import { MobiusMark } from "./MobiusMark.js";
import { PackageMatrixView, PackageOverlay, useMatrixActions, type PackageDialog } from "./PackageMatrixView.js";
import { HostLinker } from "./Phase3PackageTools.js";
import { ApprovalDecision, PlaygroundAuditView, type PlaySelection } from "./PlaygroundAuditView.js";
import { useTheme } from "./theme.js";
import { TopologyMeshView } from "./TopologyMeshView.js";
import { Badge } from "./ui.js";
import { useStudio } from "./useStudio.js";

const tabs = [
  { id: "connect", icon: Sparkles, title: "开始连接", short: "连接", description: "三步把应用、命令行或接口转为标准协议并接入你的 Agent。" },
  { id: "packages", icon: Boxes, title: "我的连接", short: "连接包", description: "管理已接入的应用、自由开关四协议并一键接入或导出。" },
  { id: "play", icon: FlaskConical, title: "在线试调与审批", short: "试调", description: "在线试运行任意能力、审批高危变更并查看调用审计。" },
  { id: "map", icon: GitBranch, title: "星图与高级工具", short: "星图", description: "查看实时四向协议拓扑、完整四级拆解诊断与 CDP 抓包。" },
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
  const card = (event.target as Element).closest<HTMLElement>(".package-card, .hub-card, .probe-card, .quick-hub-card, .protocol-card");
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
  const [tab, setTab] = useState<Tab>("connect");
  const [showFullLab, setShowFullLab] = useState(false);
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
  function quick(kind: LabShortcut["kind"]) { setShortcut({ kind, nonce: ++nonce.current }); navigate("connect"); }
  function play(packageId: string, capabilityId?: string) { setDialog(undefined); select({ packageId, capabilityId }); navigate("play"); }

  return (
    <div className={`shell ${window.ecDesktop ? "electron-shell" : ""}`}>
      <aside className="rail">
        <div className="brand">
          <span className="brand-mark"><MobiusMark size={26} flowing={studio.liveCalls.length > 0} /></span>
          <div><strong lang="en">EverythingConnect</strong><small>v0.5 · 万物直连</small></div>
        </div>
        <nav className="navigation" aria-label="工作台视图">
          <span className="nav-label">工作区</span>
          {tabs.map(({ id, icon: Icon, title, short }, i) => (
            <button
              key={id}
              className={`nav-item ${id === tab ? "current" : ""}`}
              aria-label={title}
              aria-current={id === tab ? "page" : undefined}
              onClick={() => navigate(id)}
            >
              <Icon size={18} />
              <span className="nav-full">{title}</span>
              <span className="nav-short">{short}</span>
              {id === "packages" && studio.packages.length > 0
                ? <small className="nav-count">{studio.packages.length}</small>
                : id === "play" && studio.pending.length > 0
                  ? <small className="nav-count alert">{studio.pending.length}</small>
                  : <small>{`0${i + 1}`}</small>}
            </button>
          ))}
        </nav>
        <div className="rail-footer">
          <div className="row">
            <span className="rail-terminal"><Terminal size={16} /></span>
            <span>
              <strong>本机网关</strong>
              <small>{studio.health ? `在线 · ${studio.packages.length} 个应用` : "正在连接…"}</small>
            </span>
          </div>
          <span className={`rail-dot ${studio.health ? "online" : ""}`} />
        </div>
      </aside>

      <div className="workspace">
        <header className="statusbar topbar">
          <div className="workspace-status">
            <span>工作台</span><ChevronRight size={13} /><currentTab.icon size={15} /><strong>{currentTab.title}</strong>
          </div>
          <div className="topbar-tools">
            <button
              className="button quiet command-trigger"
              title={`搜索与命令 (${commandShortcut})`}
              aria-label="搜索与命令"
              aria-haspopup="dialog"
              aria-keyshortcuts="Meta+K Control+K"
              onClick={() => setCommandOpen(true)}
            >
              <Search size={16} /><span>搜索与命令</span><kbd>{commandShortcut}</kbd>
            </button>
            <div className="segments theme-switch" role="group" aria-label="外观">
              {themes.map(({ id, icon: Icon, label }) => (
                <button type="button" key={id} aria-label={label} title={label} aria-pressed={theme === id} onClick={() => setTheme(id)}>
                  <Icon size={15} />
                </button>
              ))}
            </div>
            <button
              className="icon-button quiet status-refresh"
              title="刷新本机应用与权限状态"
              aria-label="刷新本机应用与权限状态"
              onClick={() => void studio.reloadApps()}
              disabled={studio.appsLoading}
            >
              <RefreshCw size={15} />
            </button>
          </div>
          <div className="status-indicators">
            <Badge dot tone={studio.health && studio.ws === "online" ? "mint" : "amber"}>
              {studio.health ? (studio.ws === "online" ? "网关实时在线" : "网关在线") : "守护进程未连接"}
            </Badge>
            {studio.running?.accessibilityTrusted === false && (
              <Badge tone="amber"><ShieldCheck size={14} />辅助功能未授权（拆解 UI 控件需授权）</Badge>
            )}
            {studio.running?.accessibilityTrusted === true && (
              <Badge tone="mint"><ShieldCheck size={14} />辅助功能已就绪</Badge>
            )}
            {studio.health?.mcpEndpoint && (
              <Badge tone="violet">
                <Unplug size={13} />
                <span className="mcp-text" title={studio.health.mcpEndpoint}>MCP <code>{studio.health.mcpEndpoint.replace(/^https?:\/\//, "")}</code></span>
              </Badge>
            )}
            {studio.health?.openapiEndpoint && (
              <Badge tone="cyan">
                <FileJson2 size={13} />
                <span title={studio.health.openapiEndpoint + "/openapi.json"}>OpenAPI <code>{new URL(studio.health.openapiEndpoint).host}</code></span>
              </Badge>
            )}
          </div>
        </header>

        <main className="workspace-scroll" ref={main} onPointerMove={trackSpotlight}>
          <div className="workspace-content">
            {studio.problem && (
              <div className="connection-error" role="alert">
                <AlertCircle size={18} />
                <span>{studio.problem}</span>
                <button className="button compact" onClick={() => void studio.reloadPackages()}>重试</button>
              </div>
            )}
            {studio.pending.length > 0 && (
              <section className="approval-banner" aria-label="高危操作待审批">
                <header className="section-title" role="alert"><ShieldAlert size={19} /><h2>高危操作待审批</h2><Badge tone="amber">{studio.pending.length}</Badge></header>
                <div className="approval-banner-list">{studio.pending.map(item => <ApprovalDecision key={item.id} item={item} decide={studio.decide} />)}</div>
              </section>
            )}

            <div hidden={tab !== "connect"}>
              <ConnectHomeView
                studio={studio}
                shortcut={shortcut}
                openPackage={open}
                play={play}
                openHostLinker={() => matrix.setShowHost(true)}
                goPackages={() => navigate("packages")}
              />
            </div>

            <div hidden={tab !== "packages"}>
              <PackageMatrixView
                studio={studio}
                matrix={matrix}
                open={open}
                play={play}
                goLab={() => navigate("connect")}
                importGit={() => quick("git")}
              />
            </div>

            <div hidden={tab !== "play"}>
              <PlaygroundAuditView
                studio={studio}
                selection={selection}
                select={select}
                goLab={() => navigate("connect")}
                goMatrix={() => navigate("packages")}
              />
            </div>

            <div hidden={tab !== "map"}>
              <TopologyMeshView
                studio={studio}
                inspect={inspect}
                goLab={() => navigate("connect")}
                git={() => quick("git")}
                mac={() => quick("mac")}
                goMatrix={() => navigate("packages")}
              />
              <section className="surface advanced-lab-drawer">
                <details className="details" open={showFullLab || undefined} onToggle={event => setShowFullLab(event.currentTarget.open)}>
                  <summary className="advanced-lab-summary">
                    <span>展开完整高阶拆解实验室（四级探测诊断 · CDP 实时流量录制 · 自举拆解 MCP）</span>
                    <Badge>专家工具</Badge>
                  </summary>
                  <div className="advanced-lab-body">
                    <DeconstructLabView studio={studio} shortcut={shortcut} inspect={inspect} embedded />
                  </div>
                </details>
              </section>
            </div>
          </div>
        </main>
      </div>

      {viewed && dialog && (
        <PackageOverlay
          key={`${dialog.packageId}:${dialog.kind}:${dialog.capabilityId ?? ""}`}
          pkg={viewed}
          allPackages={studio.packages}
          state={dialog}
          close={() => setDialog(undefined)}
          play={play}
          save={studio.savePackage}
        />
      )}
      {matrix.showHost && <HostLinker packages={studio.packages} close={() => matrix.setShowHost(false)} />}
      {commandOpen && (
        <CommandMenu
          studio={studio}
          close={() => setCommandOpen(false)}
          inspect={(packageId, capabilityId) => open({ packageId, capabilityId, kind: "inspect" })}
          play={play}
          views={tabs.map(({ id, title, icon, description }, index) => ({
            id, icon, description, label: `0${index + 1} ${title}`, run: () => navigate(id),
          }))}
          actions={[
            { id: "hosts", label: "一键写入项目宿主配置", icon: FolderOpen, description: "把已连接的应用批量写入 Antigravity / Cursor / Claude / Zed 项目配置。",
              disabled: !matrix.enabled, run: () => matrix.setShowHost(true) },
            { id: "doctor", label: "全部体检", icon: Activity, description: "检查所有连接包的能力绑定与证据状态。",
              disabled: !matrix.enabled || matrix.checking, run: () => { navigate("packages"); void matrix.checkAll(); } },
            { id: "verify", label: "全部契约预演", icon: ListChecks,
              description: matrix.liveReadOnly ? "预演全部连接包，并按当前「实跑只读」设置执行只读能力。" : "预演全部连接包的能力契约，不实跑只读能力。",
              disabled: !matrix.enabled || matrix.verifyingAll, run: () => { navigate("packages"); void matrix.verifyAll(); } },
            ...themes.map(({ id, command, icon }) => ({
              id, label: `外观：${command}`, icon, keywords: id,
              description: id === "system" ? "跟随系统外观设置。" : `切换至${command}外观。`, run: () => setTheme(id),
            })),
          ]}
        />
      )}
    </div>
  );
}
