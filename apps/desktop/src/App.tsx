import { useEffect, useRef, useState, type PointerEvent } from "react";
import {
  Activity, AlertCircle, ArrowRight, Boxes, ChevronRight, FlaskConical, FolderOpen,
  LayoutDashboard, ListChecks, Microscope, Monitor, Moon, RefreshCw, Search, ShieldAlert, ShieldCheck, Sparkles, Sun,
} from "lucide-react";
import type { ConnectPackage } from "@everything-connect/ir";
import { AuditCenterView, type AuditSection } from "./AuditCenterView.js";
import { CommandMenu } from "./CommandMenu.js";
import { ConnectHomeView, type ConnectShortcut } from "./ConnectHomeView.js";
import { DeconstructLabView } from "./DeconstructLabView.js";
import { MobiusMark } from "./MobiusMark.js";
import { OverviewView } from "./OverviewView.js";
import {
  PackageMatrixView, PackageOverlay, useMatrixActions,
  type DetailSection, type PackageDialog, type PackageFocus,
} from "./PackageMatrixView.js";
import { HostLinker } from "./Phase3PackageTools.js";
import { PlaygroundView, type PlaySelection } from "./PlaygroundAuditView.js";
import { ReceiptInspector, type ReceiptTarget } from "./ReceiptInspector.js";
import { clearReceiptAddress, receiptAtAddress, receiptInFragment } from "./receipt-location.js";
import { StatusMenu } from "./StatusMenu.js";
import { useTheme } from "./theme.js";
import { DialogSurface } from "./ui.js";
import { useStudio } from "./useStudio.js";

const tabs = [
  { id: "overview", group: "", icon: LayoutDashboard, title: "总览", short: "总览", description: "工作台全局运行指标、连接拓扑、待审批与近期协议活动。" },
  { id: "connect", group: "连接", icon: Sparkles, title: "开始连接", short: "新建", description: "三步把应用、命令行或接口转为标准协议并接入你的 Agent。" },
  { id: "packages", group: "连接", icon: Boxes, title: "我的连接", short: "连接", description: "管理已接入的应用、自由开关四协议并一键接入或导出。" },
  { id: "play", group: "运行", icon: FlaskConical, title: "能力试调", short: "试调", description: "选择连接包能力并在线预演或执行调用，查看匹配证据。" },
  { id: "audit", group: "运行", icon: ShieldCheck, title: "审批与审计", short: "审计", description: "处理高危操作审批队列、筛选调用审计流与查验任务回执。" },
  { id: "lab", group: "工具", icon: Microscope, title: "拆解实验室", short: "实验室", description: "四级探测诊断 · CDP 实时流量录制 · 自举拆解 MCP · 专家工具。" },
] as const;
type Tab = (typeof tabs)[number]["id"];
const navGroups = ["", "连接", "运行", "工具"] as const;

const themes = [
  { id: "light", label: "浅色", command: "浅色纸面", icon: Sun },
  { id: "dark", label: "深色", command: "深色碳黑", icon: Moon },
  { id: "system", label: "系统", command: "跟随系统", icon: Monitor },
] as const;
const commandShortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl+K";

const spotCards = ".stepper-item, .method-card, .pick-card, .protocol-card, .agent-pick-card, .hub-card, .probe-card, .connected-item, .hero-card, .mesh-node, .overview-stat";

function trackSpotlight(event: PointerEvent<HTMLElement>) {
  if (event.pointerType !== "mouse") return;
  const card = (event.target as Element).closest<HTMLElement>(spotCards);
  if (!card) return;
  const { left, top } = card.getBoundingClientRect();
  card.style.setProperty("--spot-x", `${event.clientX - left}px`);
  card.style.setProperty("--spot-y", `${event.clientY - top}px`);
}

function dialogToSection(kind: PackageDialog["kind"]): DetailSection {
  if (kind === "clients") return "clients";
  if (kind === "skill" || kind === "tools" || kind === "openapi") return "docs";
  if (kind === "export") return "export";
  return "capabilities";
}

export default function App() {
  const studio = useStudio();
  const matrix = useMatrixActions(studio);
  const [theme, setTheme] = useTheme();
  const [commandOpen, setCommandOpen] = useState(false);
  const [linkedReceipt, setLinkedReceipt] = useState<Awaited<ReturnType<typeof receiptAtAddress>>>();
  const [invalidReceiptLink, setInvalidReceiptLink] = useState<string>();
  const linkedId = typeof linkedReceipt === "string" ? linkedReceipt : linkedReceipt?.receipt.id;
  const [tab, setTab] = useState<Tab>(() => receiptInFragment(window.location.hash) ? "audit" : "overview");
  const [auditSection, setAuditSection] = useState<AuditSection>(() => receiptInFragment(window.location.hash) ? "receipts" : "approvals");
  const [visited, setVisited] = useState<ReadonlySet<Tab>>(() => new Set([tab]));
  const [dialog, setDialog] = useState<PackageDialog>();
  const [draft, setDraft] = useState<ConnectPackage>();
  const [selection, select] = useState<PlaySelection>();
  const [shortcut, setShortcut] = useState<ConnectShortcut>();
  const [receiptTarget, setReceiptTarget] = useState<{ target?: ReceiptTarget; nonce: number }>();
  const [packageFocus, setPackageFocus] = useState<PackageFocus>();
  const nonce = useRef(0);
  const autoLanded = useRef(false);
  const userNavigated = useRef(false);
  const main = useRef<HTMLElement>(null);
  const viewed = dialog && (studio.packages.find(pkg => pkg.id === dialog.packageId) ?? (draft?.id === dialog.packageId ? draft : undefined));
  const currentTab = tabs.find(view => view.id === tab)!;

  useEffect(() => {
    if (!studio.ready || autoLanded.current) return;
    autoLanded.current = true;
    if (!userNavigated.current && !receiptInFragment(window.location.hash) && studio.packages.length === 0) {
      setVisited(previous => previous.has("connect") ? previous : new Set([...previous, "connect"]));
      setTab("connect");
    }
  }, [studio.ready, studio.packages.length]);

  useEffect(() => {
    let version = 0;
    const followAddress = async () => {
      const current = ++version;
      let selection: Awaited<ReturnType<typeof receiptAtAddress>>;
      try { selection = await receiptAtAddress(); }
      catch {
        if (current === version) { setLinkedReceipt(undefined); setInvalidReceiptLink(receiptInFragment(window.location.hash)); }
        return;
      }
      if (current !== version) return;
      setInvalidReceiptLink(undefined); setLinkedReceipt(selection);
      if (selection) {
        setVisited(previous => previous.has("audit") ? previous : new Set([...previous, "audit"]));
        setAuditSection("receipts");
        setTab("audit");
      }
    };
    void followAddress();
    window.addEventListener("hashchange", followAddress);
    return () => { version++; window.removeEventListener("hashchange", followAddress); };
  }, []);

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

  function navigate(next: Tab) {
    userNavigated.current = true;
    setVisited(previous => previous.has(next) ? previous : new Set([...previous, next]));
    setTab(next); main.current?.scrollTo({ top: 0 });
  }
  function goAudit(section: AuditSection) {
    setAuditSection(section);
    navigate("audit");
  }
  function showReceipt(target?: ReceiptTarget) {
    setReceiptTarget({ target, nonce: ++nonce.current });
    goAudit("receipts");
  }
  function focusPackage(packageId: string, section: DetailSection = "capabilities", capabilityId?: string) {
    setPackageFocus({ packageId, section, capabilityId, nonce: ++nonce.current });
    navigate("packages");
  }
  function open(value: PackageDialog) {
    if (value.kind === "edit") {
      setDraft(studio.packages.find(pkg => pkg.id === value.packageId));
      setDialog(value);
      return;
    }
    if (studio.packages.some(pkg => pkg.id === value.packageId)) {
      focusPackage(value.packageId, dialogToSection(value.kind), value.capabilityId);
      return;
    }
    setDraft(undefined);
    setDialog(value);
  }
  function inspect(pkg: ConnectPackage) {
    if (studio.packages.some(item => item.id === pkg.id)) {
      focusPackage(pkg.id, "capabilities");
      return;
    }
    setDraft(pkg);
    setDialog({ packageId: pkg.id, kind: "inspect" });
  }
  function quick(kind: ConnectShortcut["kind"]) { setShortcut({ kind, nonce: ++nonce.current }); navigate("connect"); }
  function play(packageId: string, capabilityId?: string) { setDialog(undefined); select({ packageId, capabilityId }); navigate("play"); }

  return (
    <div className={`shell ${window.ecDesktop ? "electron-shell" : ""}`}>
      <aside className="rail">
        <div className="brand">
          <span className="brand-mark"><MobiusMark size={30} flowing={studio.liveCalls.length > 0} /></span>
          <strong lang="en">EverythingConnect</strong>
        </div>
        <nav className="navigation" aria-label="工作台视图">
          {navGroups.map(group => (
            <div className="nav-group" key={group || "root"}>
              {group && <span className="nav-label">{group}</span>}
              {tabs.filter(item => item.group === group).map(({ id, icon: Icon, title, short }) => (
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
                    : id === "audit" && studio.pending.length > 0
                      ? <small className="nav-count alert">{studio.pending.length}</small>
                      : null}
                </button>
              ))}
            </div>
          ))}
        </nav>
      </aside>

      <div className="workspace">
        <header className="statusbar topbar">
          <div className="workspace-status">
            <span>工作台</span><ChevronRight size={13} /><currentTab.icon size={15} /><strong>{currentTab.title}</strong>
          </div>
          <div className="topbar-tools">
            <StatusMenu studio={studio} />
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
              <RefreshCw size={15} className={studio.appsLoading ? "spin" : ""} />
            </button>
          </div>
        </header>

        <div className="global-strips">
          {studio.problem && (
            <div className="global-strip red" role="alert">
              <AlertCircle size={15} />
              <span title={studio.problem}>{studio.problem}</span>
              <button type="button" className="button compact" onClick={() => void studio.reloadPackages()}>重试</button>
            </div>
          )}
          {studio.pending.length > 0 && tab !== "overview" && tab !== "audit" && (
            <div className="global-strip amber" role="status">
              <ShieldAlert size={15} />
              <span>{studio.pending.length} 项高危操作待审批</span>
              <button type="button" className="button compact" onClick={() => goAudit("approvals")}>
                去处理 <ArrowRight size={14} />
              </button>
            </div>
          )}
        </div>

        <main className="workspace-scroll" ref={main} onPointerMove={trackSpotlight}>
          <div className="workspace-content">
            <div hidden={tab !== "overview"} className="view-enter">
              <OverviewView
                studio={studio}
                inspect={inspect}
                go={next => navigate(next)}
                goAudit={goAudit}
                git={() => quick("git")}
                mac={() => quick("mac")}
              />
            </div>

            <div hidden={tab !== "connect"} className="view-enter">
              <ConnectHomeView
                studio={studio}
                shortcut={shortcut}
                openPackage={open}
                play={play}
                openHostLinker={() => matrix.setShowHost(true)}
                goPackages={() => navigate("packages")}
              />
            </div>

            {visited.has("packages") && <div hidden={tab !== "packages"} className="view-enter">
              <PackageMatrixView
                studio={studio}
                matrix={matrix}
                edit={packageId => open({ packageId, kind: "edit" })}
                play={play}
                goLab={() => navigate("connect")}
                importGit={() => quick("git")}
                focus={packageFocus}
              />
            </div>}

            {visited.has("play") && <div hidden={tab !== "play"} className="view-enter">
              <PlaygroundView
                studio={studio}
                selection={selection}
                select={select}
                goLab={() => navigate("connect")}
                goMatrix={() => navigate("packages")}
                showInPackages={(packageId, capabilityId) => focusPackage(packageId, "capabilities", capabilityId)}
                openReceipts={() => showReceipt()}
              />
            </div>}

            {visited.has("audit") && <div hidden={tab !== "audit"} className="view-enter">
              <AuditCenterView
                studio={studio}
                section={auditSection}
                setSection={setAuditSection}
                receiptTarget={receiptTarget}
                showReceipt={showReceipt}
              />
            </div>}

            {visited.has("lab") && <div hidden={tab !== "lab"} className="view-enter">
              <DeconstructLabView studio={studio} inspect={inspect} />
            </div>}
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
      {invalidReceiptLink && <DialogSurface title="任务回执" close={() => {
        clearReceiptAddress(invalidReceiptLink); setInvalidReceiptLink(undefined);
      }}><p className="error" role="alert">此标签页无法核对原回执引用，请从原调用重新打开。</p></DialogSurface>}
      {linkedReceipt && linkedId && <ReceiptInspector key={linkedId} initial={linkedReceipt} close={() => {
        clearReceiptAddress(linkedId);
        setLinkedReceipt(undefined);
      }} />}
      {commandOpen && (
        <CommandMenu
          studio={studio}
          close={() => setCommandOpen(false)}
          inspect={(packageId, capabilityId) => {
            if (studio.packages.some(item => item.id === packageId)) focusPackage(packageId, "capabilities", capabilityId);
            else open({ packageId, capabilityId, kind: "inspect" });
          }}
          play={play}
          views={tabs.map(({ id, group, title, icon, description }) => ({
            id, icon, description, label: `${group ? group + " · " : ""}${title}`, run: () => navigate(id),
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
