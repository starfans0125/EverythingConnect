import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import {
  AppWindow, ArrowRight, AudioLines, Binary, Box, Boxes, Cable, Check, CheckCircle2, ChevronDown, ChevronRight,
  Clipboard, Compass, Database, FileJson2, FileText, FlaskConical, Folder, FolderOpen, GitBranch, Layers3,
  Link2, LoaderCircle, NotebookPen, Plug2, RefreshCw, ScanLine, SlidersHorizontal, Sparkles, Terminal, Upload,
} from "lucide-react";
import type { ClientConfigs, DeconstructRequest, IngestRequest, RunningAppsResult } from "@everything-connect/daemon";
import type { DeconstructResult } from "@everything-connect/deconstructor";
import type { ConnectPackage } from "@everything-connect/ir";
import type { HubTemplate, HubTemplateId } from "@everything-connect/transpilers";
import { api, json, message, route } from "./api.js";
import type { LabShortcut } from "./DeconstructLabView.js";
import type { PackageDialog } from "./PackageMatrixView.js";
import { Badge, CopyButton, DriverBadge, protocols, safetyLabels, safetyTone, sourceMeta } from "./ui.js";
import type { Studio } from "./useStudio.js";

type WizardStep = 1 | 2 | 3;
type SourceMode = "hub" | "app" | "protocol";
type AgentTarget = "antigravity" | "claudeDesktop" | "cursor" | "zed" | "cli" | "openapi";
type RunningApp = RunningAppsResult["apps"][number];

const templateMeta: Record<HubTemplateId, { icon: typeof Boxes; name: string; summary: string; tag: string }> = {
  "macos-notes": { icon: NotebookPen, name: "macOS 备忘录", summary: "读取、搜索并新建本机备忘录", tag: "即点即连" },
  "macos-finder": { icon: Folder, name: "macOS 访达", summary: "读取选中文件与常用目录", tag: "即点即连" },
  "macos-clipboard-notify": { icon: Clipboard, name: "剪贴板与系统通知", summary: "读写文本剪贴板，弹出本机提醒", tag: "即点即连" },
  "macos-safari-tabs": { icon: Compass, name: "Safari 浏览器", summary: "读取已开标签页并打开新网页", tag: "即点即连" },
  "chrome-tabs": { icon: Compass, name: "Google Chrome", summary: "读取标签页列表并打开网址", tag: "即点即连" },
  "git-essentials": { icon: GitBranch, name: "Git 代码仓库", summary: "查看状态、分支、日志与变更", tag: "需选目录" },
  "obsidian-vault": { icon: NotebookPen, name: "Obsidian 笔记库", summary: "检索、读取与写入 Markdown 笔记", tag: "需选目录" },
  "sqlite-explorer": { icon: Database, name: "SQLite 数据库", summary: "安全只读查询任意本机数据库表", tag: "需选文件" },
  "blender-headless": { icon: Box, name: "Blender 3D 引擎", summary: "无界面查看场景并渲染单帧画面", tag: "创意软件" },
  "libreoffice-headless": { icon: FileText, name: "LibreOffice 文档", summary: "隔离批量转换文档与导出 PDF", tag: "办公软件" },
};

const templateFields = {
  dbPath: { label: "SQLite 数据库路径", placeholder: "/path/to/data.sqlite" },
  cwd: { label: "Git 仓库文件夹路径", placeholder: "/path/to/repo" },
  vaultDir: { label: "Obsidian 笔记库目录", placeholder: "/path/to/vault" },
};

const protocolCards = [
  {
    id: "mcp" as const,
    icon: Plug2,
    title: "MCP 工具服务",
    badge: "最常用",
    tone: "mint" as const,
    summary: "直接接入 Antigravity、Claude Desktop、Cursor、Codex，让模型像调用原生工具一样操作软件。",
  },
  {
    id: "cli" as const,
    icon: Terminal,
    title: "CLI 命令行",
    badge: "通用 Shell",
    tone: "cyan" as const,
    summary: "在终端里直接敲命令调用，也适配所有自带终端能力的 Agent 与自动化脚本。",
  },
  {
    id: "acp" as const,
    icon: Cable,
    title: "ACP 智能体协议",
    badge: "编辑器直连",
    tone: "violet" as const,
    summary: "把应用能力封装成标准 ACP 节点，供 Zed 等原生 ACP 客户端直接挂载对话。",
  },
  {
    id: "openapi" as const,
    icon: FileJson2,
    title: "OpenAPI HTTP 接口",
    badge: "工作流 / API",
    tone: "amber" as const,
    summary: "自动发布本地 OpenAPI 3.1 HTTP 接口，供 Dify、Coze、n8n 或自定义脚本调用。",
  },
];

const agentTargets: Array<{ id: AgentTarget; label: string; icon: string; protocol: (typeof protocols)[number]; guide: string }> = [
  { id: "antigravity", label: "Antigravity", icon: "antigravity", protocol: "mcp", guide: "粘贴到 Antigravity 的 MCP 配置文件（mcp_config.json）保存后即可自由调用全部能力。" },
  { id: "claudeDesktop", label: "Claude Desktop", icon: "claude", protocol: "mcp", guide: "打开 Claude Desktop → 设置 → 开发者 → 编辑配置，粘贴到 claude_desktop_config.json 后重启。" },
  { id: "cursor", label: "Cursor", icon: "cursor", protocol: "mcp", guide: "粘贴到项目根目录 .cursor/mcp.json 或 Cursor 全局 MCP 设置中，刷新工具列表即可生效。" },
  { id: "zed", label: "Zed", icon: "zed", protocol: "acp", guide: "粘贴到 Zed 的 settings.json 的 agent_servers 字段中，即可在 Zed 侧边栏直接唤起。" },
  { id: "cli", label: "CLI 命令行", icon: "cli", protocol: "cli", guide: "直接在任意终端运行，或把命令交给支持终端执行的 Agent（如 Codex / Claude Code / Gemini CLI）。" },
  { id: "openapi", label: "OpenAPI 接口", icon: "openapi", protocol: "openapi", guide: "在 Dify、Coze、n8n 或任意 HTTP 客户端中导入下方 OpenAPI 地址并携带 Bearer 令牌即可调用。" },
];

const probeLayers = [
  { id: "L1-SYSTEM", label: "系统集成", detail: "Info.plist · URL · AppleScript", icon: Layers3 },
  { id: "L2-ELECTRON", label: "Electron 桥接", detail: "ASAR · IPC 通道", icon: Binary },
  { id: "L3-UI-AX", label: "原生界面", detail: "无障碍控件树", icon: ScanLine },
  { id: "L4-BINARY", label: "二进制指纹", detail: "Mach-O 符号", icon: AudioLines },
] as const;

const probeStatuses: Record<string, string> = {
  running: "探测中", ok: "已完成", partial: "部分可用", skipped: "已跳过",
  error: "失败", "permission-denied": "需辅助功能授权", "not-running": "应用未运行",
};

const importKinds = [
  { id: "cli" as const, label: "CLI 命令", placeholder: "例如 git、ffmpeg、gh" },
  { id: "mcp" as const, label: "MCP 服务", placeholder: "启动命令或 HTTP 端点" },
  { id: "acp" as const, label: "ACP 智能体", placeholder: "可执行文件绝对路径" },
  { id: "openapi" as const, label: "OpenAPI 规范", placeholder: "/path/to/openapi.yaml 或 URL" },
];

const quickApps = [
  { label: "备忘录", path: "/System/Applications/Notes.app" },
  { label: "访达", path: "/System/Library/CoreServices/Finder.app" },
];

function parseArgv(value: string): string[] {
  if (!value.trim()) return [];
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || !parsed.every(item => typeof item === "string")) {
    throw new Error("启动参数必须是 JSON 字符串数组，例如 [\"--stdio\"]。");
  }
  return parsed;
}

export function ConnectHomeView({
  studio,
  shortcut,
  openPackage,
  play,
  openHostLinker,
  goPackages,
}: {
  studio: Studio;
  shortcut?: LabShortcut;
  openPackage: (dialog: PackageDialog) => void;
  play: (packageId: string, capabilityId: string) => void;
  openHostLinker: () => void;
  goPackages: () => void;
}) {
  const [step, setStep] = useState<WizardStep>(1);
  const [sourceMode, setSourceMode] = useState<SourceMode>("hub");
  const [selectedPkgId, setSelectedPkgId] = useState<string>("");
  const [notice, setNotice] = useState<string>("");

  // Hub state
  const [templates, setTemplates] = useState<HubTemplate[]>();
  const [hubError, setHubError] = useState("");
  const [hubPaths, setHubPaths] = useState<Record<string, string>>({});
  const [installingId, setInstallingId] = useState<string>("");

  // App deconstruct state
  const [appPath, setAppPath] = useState("");
  const [appPid, setAppPid] = useState<number>();
  const [showRunning, setShowRunning] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [sqlite, setSqlite] = useState("");
  const [plist, setPlist] = useState("");
  const [cdpPort, setCdpPort] = useState("");
  const [dragging, setDragging] = useState(false);
  const [jobId, setJobId] = useState("");
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState("");
  const [probeResult, setProbeResult] = useState<DeconstructResult>();
  const [savingDraft, setSavingDraft] = useState(false);

  // Protocol ingest state
  const [ingestKind, setIngestKind] = useState<IngestRequest["kind"]>("cli");
  const [ingestTransport, setIngestTransport] = useState<"stdio" | "http">("stdio");
  const [ingestSource, setIngestSource] = useState("");
  const [ingestArgs, setIngestArgs] = useState("");
  const [ingestBaseUrl, setIngestBaseUrl] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState("");

  // Step 2 protocol toggle state
  const [toggling, setToggling] = useState<string>("");
  const [toggleError, setToggleError] = useState("");

  // Step 3 agent connect state
  const [agent, setAgent] = useState<AgentTarget>("antigravity");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http">("stdio");
  const [configScope, setConfigScope] = useState<"package" | "all">("package");
  const [configs, setConfigs] = useState<ClientConfigs>();
  const [configError, setConfigError] = useState("");
  const handledShortcut = useRef(0);

  const activePkg = studio.packages.find(pkg => pkg.id === selectedPkgId) ?? studio.packages[0];
  const progressEvents = studio.probes.filter(event => event.id === jobId);

  // Load curated ConnectHub templates
  useEffect(() => {
    if (!studio.ready) return;
    const controller = new AbortController();
    void studio.listHubTemplates(controller.signal)
      .then(items => { if (!controller.signal.aborted) { setTemplates(items); setHubError(""); } })
      .catch(error => { if (!controller.signal.aborted) setHubError(message(error)); });
    return () => controller.abort();
  }, [studio.ready, studio.listHubTemplates]);

  // Keep selectedPkgId valid when packages load
  useEffect(() => {
    if (!selectedPkgId && studio.packages[0]) setSelectedPkgId(studio.packages[0].id);
    else if (selectedPkgId && !studio.packages.some(p => p.id === selectedPkgId)) {
      setSelectedPkgId(studio.packages[0]?.id ?? "");
    }
  }, [selectedPkgId, studio.packages]);

  // Handle shortcuts from Topology / Command Menu
  useEffect(() => {
    if (!shortcut || shortcut.nonce === handledShortcut.current || !studio.ready) return;
    handledShortcut.current = shortcut.nonce;
    setStep(1);
    if (shortcut.kind === "git") {
      setSourceMode("protocol");
      setIngestKind("cli");
      setIngestSource("git");
      const existing = studio.packages.find(pkg => pkg.id === "git" || pkg.id === "git-essentials");
      if (existing) { setSelectedPkgId(existing.id); setStep(2); }
    } else {
      setSourceMode("app");
      const notes = studio.running?.apps.find(item => item.bundleId === "com.apple.Notes" && item.bundlePath);
      setAppPath(notes?.bundlePath ?? quickApps[0].path);
      setAppPid(notes?.pid);
    }
  }, [shortcut, studio.ready, studio.packages, studio.running]);

  // Fetch client configs whenever on Step 3 or package/protocols change
  const activeProtocolKey = activePkg ? JSON.stringify(activePkg.exposedProtocols) : "";
  useEffect(() => {
    if (step !== 3 || !studio.ready) return;
    if (configScope === "package" && !activePkg) { setConfigs(undefined); return; }
    const controller = new AbortController();
    const endpoint = configScope === "all" ? "client-configs?all=true" : route("client-configs", activePkg!.id);
    setConfigError("");
    void api<ClientConfigs>(endpoint, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setConfigs(value); })
      .catch(error => { if (!controller.signal.aborted) setConfigError(message(error)); });
    return () => controller.abort();
  }, [step, studio.ready, configScope, activePkg?.id, activeProtocolKey]);

  async function installTemplate(template: HubTemplate) {
    const paramKey = (Object.keys(templateFields) as (keyof typeof templateFields)[]).find(key => template.parameters.includes(key));
    const paramValue = paramKey ? (hubPaths[template.id] ?? "").trim() : "";
    if (paramKey && !paramValue) return;
    setInstallingId(template.id);
    setHubError("");
    try {
      const pkg = await studio.installHubTemplate({
        templateId: template.id,
        ...(paramKey ? { [paramKey]: paramValue } : {}),
      });
      setSelectedPkgId(pkg.id);
      setNotice(`已接入「${pkg.name}」（共提取 ${pkg.capabilities.length} 项能力），现在可自由开关协议或直接接入 Agent。`);
      setStep(2);
    } catch (error) {
      setHubError(message(error));
    } finally {
      setInstallingId("");
    }
  }

  async function pickLocalFile(forOpenApi = false) {
    try {
      const selected = await window.ecDesktop?.pickAppOrFile();
      if (!selected) return;
      if (forOpenApi || /\.(ya?ml|json)$/i.test(selected)) {
        setSourceMode("protocol"); setIngestKind("openapi"); setIngestSource(selected); setImportError("");
      } else if (/\.plist$/i.test(selected)) {
        setShowAdvanced(true);
        setPlist(prev => [...new Set([...prev.split(/\r?\n/).map(s => s.trim()).filter(Boolean), selected])].join("\n"));
      } else {
        setAppPath(selected); setAppPid(undefined); setProbeError("");
      }
    } catch (error) {
      (forOpenApi ? setImportError : setProbeError)(message(error));
    }
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    try {
      const file = event.dataTransfer.files[0];
      const value = file ? window.ecDesktop?.getDroppedFilePath(file) : event.dataTransfer.getData("text/plain").trim();
      if (!value) throw new Error("浏览器模式无法读取拖入文件的绝对路径，请点选运行中应用或粘贴路径。");
      if (/\.(ya?ml|json)$/i.test(value)) {
        setSourceMode("protocol"); setIngestKind("openapi"); setIngestSource(value);
      } else {
        setAppPath(value); setAppPid(undefined); setProbeError("");
      }
    } catch (error) {
      setProbeError(message(error));
    }
  }

  async function runDeconstruct(event: FormEvent) {
    event.preventDefault();
    const target = appPath.trim();
    if (!target || probing || !studio.ready) return;
    const sqlitePaths = [...new Set(sqlite.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
    const plistPaths = [...new Set(plist.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
    const requestId = crypto.randomUUID();
    const body: DeconstructRequest = {
      appPath: target,
      pid: appPid,
      cdpPort: showAdvanced && cdpPort ? Number(cdpPort) : undefined,
      sqlitePaths: sqlitePaths.length ? sqlitePaths : undefined,
      plistPaths: plistPaths.length ? plistPaths : undefined,
      requestId,
    };
    setJobId(requestId);
    setProbeResult(undefined);
    setProbeError("");
    setProbing(true);
    try {
      setProbeResult(await studio.deconstruct(body));
    } catch (error) {
      setProbeError(message(error));
    } finally {
      setProbing(false);
    }
  }

  async function saveDraftAndContinue() {
    if (!probeResult || savingDraft) return;
    setSavingDraft(true);
    setProbeError("");
    try {
      const saved = await api<ConnectPackage>("packages", { method: "POST", body: probeResult.draftPackage });
      await studio.reloadPackages();
      setSelectedPkgId(saved.id);
      setNotice(`已保存「${saved.name}」（提取 ${saved.capabilities.length} 项能力），请确认要开放的协议。`);
      setStep(2);
    } catch (error) {
      setProbeError(message(error));
    } finally {
      setSavingDraft(false);
    }
  }

  async function runIngest(body: IngestRequest) {
    setImporting(true);
    setImportError("");
    try {
      const pkg = await api<ConnectPackage>("ingest", { method: "POST", body: { ...body, register: true } });
      await studio.reloadPackages();
      setSelectedPkgId(pkg.id);
      setNotice(`已导入「${pkg.name}」（共 ${pkg.capabilities.length} 项能力），现在可自由转换协议并接入 Agent。`);
      setStep(2);
    } catch (error) {
      setImportError(message(error));
    } finally {
      setImporting(false);
    }
  }

  function submitIngest(event: FormEvent) {
    event.preventDefault();
    const value = ingestSource.trim();
    if (!value) return;
    try {
      switch (ingestKind) {
        case "cli": void runIngest({ kind: "cli", binary: value }); break;
        case "mcp": void runIngest({ kind: "mcp", transport: ingestTransport, endpoint: value, ...(ingestTransport === "stdio" ? { args: parseArgv(ingestArgs) } : {}) }); break;
        case "acp": void runIngest({ kind: "acp", command: value, args: parseArgv(ingestArgs) }); break;
        case "openapi": void runIngest({ kind: "openapi", fileOrUrl: value, baseUrl: ingestBaseUrl.trim() || undefined }); break;
      }
    } catch (error) {
      setImportError(message(error));
    }
  }

  async function toggleProtocol(pkg: ConnectPackage, protocol: (typeof protocols)[number]) {
    setToggling(`${pkg.id}:${protocol}`);
    setToggleError("");
    try {
      await api(route("packages", pkg.id) + "/protocols", {
        method: "PATCH",
        body: { [protocol]: !Boolean(pkg.exposedProtocols[protocol]) },
      });
      await studio.reloadPackages();
    } catch (error) {
      setToggleError(message(error));
    } finally {
      setToggling("");
    }
  }

  function chooseRunningApp(app: RunningApp) {
    if (!app.bundlePath) return;
    setAppPath(app.bundlePath);
    setAppPid(app.pid);
    setShowRunning(false);
    setProbeError("");
  }

  const activeAgent = agentTargets.find(item => item.id === agent)!;
  const isMcpAgent = agent === "antigravity" || agent === "claudeDesktop" || agent === "cursor";
  const agentConfigValue = !configs ? undefined
    : agent === "zed" || agent === "cli" || agent === "openapi" ? configs[agent]
      : configs[agent][mcpTransport];
  const agentConfigText = !agentConfigValue ? undefined
    : agent === "cli"
      ? [configs!.cli.list, ...configs!.cli.calls.slice(0, 6).map(call => call.dryRun)].join("\n")
      : json(agentConfigValue);

  const stepItems: Array<{ id: WizardStep; num: string; title: string; subtitle: string; done: boolean }> = [
    {
      id: 1, num: "01", title: "选择软件或工具",
      subtitle: studio.packages.length ? `已接入 ${studio.packages.length} 个来源` : "一键精选、拆解 App 或导入协议",
      done: studio.packages.length > 0,
    },
    {
      id: 2, num: "02", title: "自由转换协议",
      subtitle: activePkg ? `当前：${activePkg.name}` : "开关 MCP / CLI / ACP / OpenAPI",
      done: Boolean(activePkg && protocols.some(p => activePkg.exposedProtocols[p])),
    },
    {
      id: 3, num: "03", title: "接入你的 Agent",
      subtitle: "Antigravity · Claude · Cursor · Zed",
      done: false,
    },
  ];

  const totalCaps = studio.packages.reduce((sum, pkg) => sum + pkg.capabilities.length, 0);

  return (
    <div className="connect-home">
      <header className="connect-hero">
        <div className="connect-hero-copy">
          <div className="eyebrow"><span>01</span><i />开始连接</div>
          <h1>三步让任意 Agent 操控你的应用</h1>
          <p className="muted">
            把本机桌面软件、命令行或现有接口统一转换成 <strong>MCP / CLI / ACP / OpenAPI</strong>，让你的智能体自由调用全部能力。
          </p>
        </div>
        <div className="connect-hero-stats">
          <div className="stat-chip"><span className="mono">{studio.packages.length}</span><small>已连接应用</small></div>
          <div className="stat-chip"><span className="mono">{totalCaps}</span><small>可调用能力</small></div>
        </div>
      </header>

      <nav className="wizard-stepper" aria-label="三步连接引导">
        {stepItems.map(item => (
          <button
            key={item.id}
            type="button"
            className={`stepper-item ${step === item.id ? "active" : ""} ${item.done ? "completed" : ""}`}
            aria-current={step === item.id ? "step" : undefined}
            onClick={() => setStep(item.id)}
          >
            <span className="stepper-num mono">{item.done && step !== item.id ? <Check size={14} /> : item.num}</span>
            <span className="stepper-copy">
              <strong>{item.title}</strong>
              <small>{item.subtitle}</small>
            </span>
            <ChevronRight size={15} className="stepper-arrow" />
          </button>
        ))}
      </nav>

      {notice && (
        <div className="wizard-notice" role="status">
          <CheckCircle2 size={17} />
          <span>{notice}</span>
          <button type="button" className="button quiet compact" onClick={() => setNotice("")}>知道了</button>
        </div>
      )}

      {/* ==================== STEP 1: CHOOSE SOURCE ==================== */}
      {step === 1 && (
        <section className="surface wizard-stage" aria-label="第一步：选择软件或工具">
          <header className="stage-head">
            <div>
              <h2>第一步：你想把什么交给 Agent 操控？</h2>
              <p className="muted">推荐先从「常用精选」点一下体验，或直接拖入任意 macOS `.app` 闭源软件进行能力拆解。</p>
            </div>
            <div className="segments" role="tablist" aria-label="接入方式">
              <button type="button" role="tab" aria-selected={sourceMode === "hub"} className={sourceMode === "hub" ? "selected" : ""} onClick={() => setSourceMode("hub")}>
                <Sparkles size={15} />常用精选
              </button>
              <button type="button" role="tab" aria-selected={sourceMode === "app"} className={sourceMode === "app" ? "selected" : ""} onClick={() => setSourceMode("app")}>
                <AppWindow size={15} />拆解任意 App
              </button>
              <button type="button" role="tab" aria-selected={sourceMode === "protocol"} className={sourceMode === "protocol" ? "selected" : ""} onClick={() => setSourceMode("protocol")}>
                <Plug2 size={15} />导入已有协议
              </button>
            </div>
          </header>

          {sourceMode === "hub" && (
            <div className="stage-body">
              {hubError && <p className="error" role="alert">{hubError}</p>}
              {!templates ? (
                <p className="muted" role="status">{studio.ready ? "正在读取内置精选模板…" : "等待守护进程就绪…"}</p>
              ) : (
                <div className="quick-hub-grid">
                  {templates.map(template => {
                    const meta = templateMeta[template.id];
                    const Icon = meta.icon;
                    const existing = studio.packages.find(pkg => pkg.id === template.id);
                    const paramKey = (Object.keys(templateFields) as (keyof typeof templateFields)[]).find(key => template.parameters.includes(key));
                    const busy = installingId === template.id;
                    const pathValue = hubPaths[template.id] ?? "";
                    return (
                      <article className={`quick-hub-card ${existing ? "installed" : ""}`} key={template.id}>
                        <div className="row spread">
                          <div className="row">
                            <span className="node-icon cyan"><Icon size={17} /></span>
                            <strong>{meta.name}</strong>
                          </div>
                          <Badge tone={existing ? "mint" : ""}>{existing ? "已连接" : meta.tag}</Badge>
                        </div>
                        <p className="muted">{meta.summary}</p>
                        {paramKey && !existing && (
                          <input
                            className="compact-input"
                            aria-label={`${meta.name} ${templateFields[paramKey].label}`}
                            placeholder={templateFields[paramKey].placeholder}
                            value={pathValue}
                            spellCheck={false}
                            onChange={event => setHubPaths(prev => ({ ...prev, [template.id]: event.target.value }))}
                          />
                        )}
                        <div className="row spread">
                          {existing ? (
                            <button type="button" className="button compact" onClick={() => { setSelectedPkgId(existing.id); setStep(2); }}>
                              配置协议与 Agent <ArrowRight size={14} />
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="button primary compact"
                              disabled={busy || !studio.ready || Boolean(paramKey && !pathValue.trim())}
                              onClick={() => void installTemplate(template)}
                            >
                              {busy ? <LoaderCircle size={14} className="spin" /> : <Plug2 size={14} />}
                              {busy ? "接入中…" : "一键接入"}
                            </button>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {sourceMode === "app" && (
            <div className="stage-body form">
              <form className="form" onSubmit={event => void runDeconstruct(event)}>
                <div
                  className={`dropzone friendly-dropzone ${dragging ? "dragging" : ""}`}
                  onDragOver={event => { event.preventDefault(); setDragging(true); }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={handleDrop}
                >
                  <span className="drop-icon"><Upload size={22} /></span>
                  <strong>{window.ecDesktop ? "把任意 macOS 应用（.app）拖到这里" : "输入或挑选本机 macOS 应用"}</strong>
                  <p className="muted">无需源码，自动识别 AppleScript、URL Scheme、Electron 桥接、原生无障碍控件与本地配置。</p>
                  <div className="row wrap">
                    {window.ecDesktop && (
                      <button type="button" className="button" onClick={() => void pickLocalFile(false)}>
                        <FolderOpen size={15} />选择本机应用
                      </button>
                    )}
                    <button
                      type="button"
                      className="button"
                      aria-expanded={showRunning}
                      onClick={() => { if (!showRunning) void studio.reloadApps(); setShowRunning(open => !open); }}
                    >
                      <AppWindow size={15} />从正在运行的应用里挑
                    </button>
                    {quickApps.map(item => (
                      <button key={item.path} type="button" className="button quiet compact" onClick={() => { setAppPath(item.path); setAppPid(undefined); setProbeError(""); }}>
                        试试：{item.label}
                      </button>
                    ))}
                  </div>
                </div>

                {showRunning && (
                  <div className="app-picker surface-inset">
                    <div className="row spread">
                      <strong>本机正在运行的应用</strong>
                      <button type="button" className="icon-button" title="刷新列表" aria-label="刷新列表" onClick={() => void studio.reloadApps()} disabled={studio.appsLoading}>
                        <RefreshCw size={15} className={studio.appsLoading ? "spin" : ""} />
                      </button>
                    </div>
                    {studio.running?.apps.some(app => app.bundlePath) ? (
                      <div className="app-results">
                        {studio.running.apps.filter(app => app.bundlePath).map(app => (
                          <button type="button" key={app.pid} className="list-choice" onClick={() => chooseRunningApp(app)}>
                            <AppWindow size={15} />
                            <span>{app.name}<small>{app.bundleId}</small></span>
                            <code>PID {app.pid}</code>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <p className="muted">{studio.appsLoading ? "正在读取运行中的应用…" : "未检测到可读路径的运行中应用。"}</p>
                    )}
                  </div>
                )}

                <div className="app-path-row">
                  <label className="field">
                    目标应用路径
                    <input
                      value={appPath}
                      onChange={event => { setAppPath(event.target.value); setAppPid(undefined); }}
                      placeholder="/Applications/某款软件.app"
                      spellCheck={false}
                      required
                    />
                  </label>
                  <button className="button primary" disabled={probing || !appPath.trim() || !studio.ready}>
                    {probing ? <LoaderCircle size={16} className="spin" /> : <ScanLine size={16} />}
                    {probing ? "正在拆解能力…" : "分析应用能力"}
                  </button>
                </div>

                <details className="details" open={showAdvanced || undefined} onToggle={event => setShowAdvanced(event.currentTarget.open)}>
                  <summary><SlidersHorizontal size={14} />高级选项（选填：附加 SQLite 数据库、Plist 配置文件或 CDP 端口）</summary>
                  <div className="form advanced-fields">
                    <label className="field">附加 SQLite 数据库路径（每行一个）<textarea rows={2} value={sqlite} onChange={event => setSqlite(event.target.value)} placeholder="/path/to/data.sqlite" spellCheck={false} /></label>
                    <label className="field">附加 Plist 配置文件路径（每行一个）<textarea rows={2} value={plist} onChange={event => setPlist(event.target.value)} placeholder="/path/to/settings.plist" spellCheck={false} /></label>
                    <label className="field">Electron / Chromium 本机 CDP 端口<input type="number" min={1} max={65535} value={cdpPort} onChange={event => setCdpPort(event.target.value)} placeholder="9222" /></label>
                  </div>
                </details>

                {probeError && <p className="error" role="alert">{probeError}</p>}
              </form>

              {(probing || probeResult) && (
                <div className="probe-summary-box">
                  <div className="probe-strip">
                    {probeLayers.map(({ id, label, detail, icon: Icon }) => {
                      const report = probeResult?.report.probes.find(item => item.layer === id);
                      const live = [...progressEvents].reverse().find(event => event.stage === "probe" && event.layer === id);
                      const state = report?.status ?? (live?.stage === "probe" ? live.status : undefined);
                      const count = report?.capabilities.length ?? (live?.stage === "probe" ? live.summary?.count : undefined);
                      return (
                        <div className="probe-pill" key={id}>
                          <div className="row spread">
                            <span className="row"><Icon size={15} /><strong>{label}</strong></span>
                            <Badge tone={state === "ok" ? "mint" : state === "running" ? "cyan" : state === "error" ? "red" : ""}>
                              {state ? probeStatuses[state] : "排队中"}
                            </Badge>
                          </div>
                          <small className="muted">{count !== undefined ? `发现 ${count} 项能力` : detail}</small>
                        </div>
                      );
                    })}
                  </div>
                  {probeResult && (
                    <div className="row spread wrap probe-cta">
                      <div>
                        <strong>{probeResult.report.target.name}</strong>
                        <p className="muted">共提取 {probeResult.draftPackage.capabilities.length} 项可调用能力，保存后即可自由转换成 MCP / CLI / ACP / OpenAPI。</p>
                      </div>
                      <button type="button" className="button primary" disabled={savingDraft} onClick={() => void saveDraftAndContinue()}>
                        {savingDraft ? <LoaderCircle size={15} className="spin" /> : <ArrowRight size={15} />}
                        {savingDraft ? "正在保存…" : "保存并进入第 2 步"}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {sourceMode === "protocol" && (
            <div className="stage-body">
              <form className="form ingest-compact-form" onSubmit={submitIngest}>
                <div className="segments" aria-label="来源协议类型">
                  {importKinds.map(item => (
                    <button
                      key={item.id}
                      type="button"
                      className={ingestKind === item.id ? "selected" : ""}
                      aria-pressed={ingestKind === item.id}
                      onClick={() => { setIngestKind(item.id); setIngestSource(""); setImportError(""); }}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                {ingestKind === "mcp" && (
                  <div className="segments narrow" aria-label="MCP 传输方式">
                    {(["stdio", "http"] as const).map(item => (
                      <button key={item} type="button" className={ingestTransport === item ? "selected" : ""} aria-pressed={ingestTransport === item} onClick={() => setIngestTransport(item)}>
                        {item === "stdio" ? "stdio 命令" : "HTTP 端点"}
                      </button>
                    ))}
                  </div>
                )}
                <label className="field">
                  {ingestKind === "cli" ? "命令名称或可执行文件路径" : ingestKind === "openapi" ? "OpenAPI 规范文件或 URL" : ingestKind === "mcp" && ingestTransport === "http" ? "MCP HTTP 地址" : "启动命令"}
                  <input
                    required
                    value={ingestSource}
                    onChange={event => setIngestSource(event.target.value)}
                    placeholder={importKinds.find(k => k.id === ingestKind)!.placeholder}
                    spellCheck={false}
                  />
                </label>
                {ingestKind === "openapi" && (
                  <div className="row wrap">
                    <label className="field flex-1">覆盖接口基础 URL（选填）<input type="url" value={ingestBaseUrl} onChange={event => setIngestBaseUrl(event.target.value)} placeholder="https://api.example.com" /></label>
                    {window.ecDesktop && <button type="button" className="button" onClick={() => void pickLocalFile(true)}><FolderOpen size={15} />选择规范文件</button>}
                  </div>
                )}
                {(ingestKind === "acp" || (ingestKind === "mcp" && ingestTransport === "stdio")) && (
                  <label className="field">启动参数（JSON 数组，选填）<input value={ingestArgs} onChange={event => setIngestArgs(event.target.value)} placeholder='["--stdio"]' spellCheck={false} /></label>
                )}
                <div className="row wrap">
                  <button className="button primary" disabled={importing || !ingestSource.trim() || !studio.ready}>
                    {importing ? <LoaderCircle size={16} className="spin" /> : <ArrowRight size={16} />}
                    {importing ? "正在解析导入…" : "导入并进入第 2 步"}
                  </button>
                  {ingestKind === "cli" && (
                    <button type="button" className="button" disabled={importing || !studio.ready} onClick={() => void runIngest({ kind: "cli", binary: "git", discoverSubcommands: false })}>
                      <Terminal size={15} />快速试试：导入本机 Git CLI
                    </button>
                  )}
                </div>
                {importError && <p className="error" role="alert">{importError}</p>}
              </form>
            </div>
          )}
        </section>
      )}

      {/* ==================== STEP 2: CONVERT PROTOCOLS ==================== */}
      {step === 2 && (
        <section className="surface wizard-stage" aria-label="第二步：自由转换协议">
          <header className="stage-head">
            <div>
              <h2>第二步：按需开启要转换的协议出口</h2>
              <p className="muted">打开哪个开关，这个应用的所有能力就会实时暴露为对应的标准协议，可同时多开。</p>
            </div>
            {studio.packages.length > 0 && (
              <label className="inline-select">
                <span className="muted">当前应用</span>
                <select value={activePkg?.id ?? ""} onChange={event => setSelectedPkgId(event.target.value)} aria-label="选择要转换的应用">
                  {studio.packages.map(pkg => <option key={pkg.id} value={pkg.id}>{pkg.name}（{pkg.capabilities.length} 项能力）</option>)}
                </select>
              </label>
            )}
          </header>

          {!activePkg ? (
            <div className="stage-body empty-stage">
              <p className="muted">你还没有接入任何应用。先去第 1 步选一个常用软件，或拖入任意 `.app` 吧。</p>
              <button type="button" className="button primary" onClick={() => setStep(1)}>返回第 1 步选择应用</button>
            </div>
          ) : (
            <div className="stage-body form">
              <div className="protocol-card-grid">
                {protocolCards.map(card => {
                  const Icon = card.icon;
                  const on = Boolean(activePkg.exposedProtocols[card.id]);
                  const busy = toggling === `${activePkg.id}:${card.id}`;
                  return (
                    <label key={card.id} className={`protocol-card ${on ? "enabled" : ""}`}>
                      <div className="row spread">
                        <div className="row">
                          <span className={`node-icon ${card.tone}`}><Icon size={18} /></span>
                          <div>
                            <strong>{card.title}</strong>
                            <Badge tone={on ? "mint" : ""}>{on ? "已开启" : card.badge}</Badge>
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          role="switch"
                          className="switch"
                          aria-label={`${activePkg.name} 开启 ${card.title}`}
                          checked={on}
                          disabled={busy}
                          onChange={() => void toggleProtocol(activePkg, card.id)}
                        />
                      </div>
                      <p className="muted">{card.summary}</p>
                    </label>
                  );
                })}
              </div>

              {toggleError && <p className="error" role="alert">{toggleError}</p>}

              <div className="cap-preview-box">
                <div className="row spread wrap">
                  <div>
                    <strong>已识别的可调用能力（{activePkg.capabilities.length} 项）</strong>
                    <small className="muted block">Agent 接入后即可自由调用以下每一项能力，也可以现在直接试跑。</small>
                  </div>
                  <div className="row wrap">
                    <button type="button" className="button compact" onClick={() => openPackage({ packageId: activePkg.id, kind: "inspect" })}>查看全部能力</button>
                    <button type="button" className="button compact" onClick={() => openPackage({ packageId: activePkg.id, kind: "edit" })}>精修 / 编排流水线</button>
                  </div>
                </div>
                <div className="cap-preview-list">
                  {activePkg.capabilities.slice(0, 6).map(cap => (
                    <div className="cap-preview-row" key={cap.id}>
                      <div className="cap-preview-info">
                        <strong>{cap.name}</strong>
                        <small className="muted">{cap.description || cap.id}</small>
                      </div>
                      <div className="row">
                        <Badge tone={safetyTone[cap.safetyLevel]}>{safetyLabels[cap.safetyLevel]}</Badge>
                        <DriverBadge driver={cap.binding.type} />
                        <button type="button" className="button compact" onClick={() => play(activePkg.id, cap.id)}>
                          <FlaskConical size={13} />试运行
                        </button>
                      </div>
                    </div>
                  ))}
                  {activePkg.capabilities.length > 6 && (
                    <button type="button" className="button quiet compact" onClick={() => openPackage({ packageId: activePkg.id, kind: "inspect" })}>
                      展开其余 {activePkg.capabilities.length - 6} 项能力 <ChevronDown size={14} />
                    </button>
                  )}
                </div>
              </div>

              <div className="stage-footer">
                <button type="button" className="button" onClick={() => setStep(1)}>← 继续添加其他应用</button>
                <button type="button" className="button primary" onClick={() => setStep(3)}>
                  下一步：接入到我的 Agent <ArrowRight size={16} />
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* ==================== STEP 3: CONNECT AGENT ==================== */}
      {step === 3 && (
        <section className="surface wizard-stage" aria-label="第三步：接入你的 Agent">
          <header className="stage-head">
            <div>
              <h2>第三步：选择你的 Agent，一键复制或写入配置</h2>
              <p className="muted">点选你平时使用的智能体客户端，复制下方配置即可让它自由调用已连接应用的所有能力。</p>
            </div>
            <div className="segments narrow" aria-label="接入范围">
              <button type="button" className={configScope === "all" ? "selected" : ""} aria-pressed={configScope === "all"} onClick={() => setConfigScope("all")}>
                全部已连应用（推荐）
              </button>
              <button type="button" className={configScope === "package" ? "selected" : ""} aria-pressed={configScope === "package"} disabled={!activePkg} onClick={() => setConfigScope("package")}>
                仅 {activePkg?.name ?? "当前应用"}
              </button>
            </div>
          </header>

          {!studio.packages.length ? (
            <div className="stage-body empty-stage">
              <p className="muted">还没有已连接的应用，先去第 1 步接入至少一个软件吧。</p>
              <button type="button" className="button primary" onClick={() => setStep(1)}>前往第 1 步</button>
            </div>
          ) : (
            <div className="stage-body form">
              <div className="agent-picker-grid" role="group" aria-label="选择目标 Agent">
                {agentTargets.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    className={`agent-pick-card ${agent === item.id ? "selected" : ""}`}
                    aria-pressed={agent === item.id}
                    onClick={() => setAgent(item.id)}
                  >
                    <span className="agent-pick-icon"><img className="agent-icon" src={`/agents/${item.icon}.svg`} width={20} height={20} alt="" /></span>
                    <span>
                      <strong>{item.label}</strong>
                      <small>{item.protocol === "openapi" ? "OpenAPI" : item.protocol.toUpperCase()}</small>
                    </span>
                  </button>
                ))}
              </div>

              <div className="agent-guide-bar">
                <p className="muted"><strong>怎么用：</strong>{activeAgent.guide}</p>
                {isMcpAgent && (
                  <div className="segments narrow" aria-label="MCP 连接方式">
                    <button type="button" className={mcpTransport === "stdio" ? "selected" : ""} aria-pressed={mcpTransport === "stdio"} onClick={() => setMcpTransport("stdio")}>stdio（即插即用）</button>
                    <button type="button" className={mcpTransport === "http" ? "selected" : ""} aria-pressed={mcpTransport === "http"} onClick={() => setMcpTransport("http")}>HTTP 实时网关</button>
                  </div>
                )}
              </div>

              {configError && <p className="error" role="alert">{configError}</p>}

              {!configs && !configError ? (
                <p className="row muted"><LoaderCircle size={15} className="spin" />正在生成接入配置…</p>
              ) : agentConfigText ? (
                <div className="config-output-box">
                  <div className="row spread wrap">
                    <span className="muted mono">{activeAgent.label} · {configScope === "all" ? `聚合网关（${studio.packages.length} 个应用）` : activePkg?.name}</span>
                    <CopyButton key={`${agent}:${mcpTransport}:${configScope}:${activePkg?.id}`} value={agentConfigText} label="一键复制配置" />
                  </div>
                  <pre className="code-preview">{agentConfigText}</pre>
                </div>
              ) : (
                <div className="wizard-warning-box">
                  <p className="warning">
                    当前应用尚未开启 <strong>{activeAgent.protocol === "openapi" ? "OpenAPI" : activeAgent.protocol.toUpperCase()}</strong> 协议出口。
                  </p>
                  {activePkg && (
                    <button
                      type="button"
                      className="button primary compact"
                      onClick={() => void toggleProtocol(activePkg, activeAgent.protocol)}
                    >
                      立即为「{activePkg.name}」开启 {activeAgent.protocol === "openapi" ? "OpenAPI" : activeAgent.protocol.toUpperCase()}
                    </button>
                  )}
                </div>
              )}

              <div className="stage-footer">
                <div className="row wrap">
                  <button type="button" className="button" onClick={openHostLinker}>
                    <FolderOpen size={15} />自动写入到项目宿主目录（Antigravity / Cursor / Claude / Zed）
                  </button>
                  {activePkg?.capabilities[0] && (
                    <button type="button" className="button" onClick={() => play(activePkg.id, activePkg.capabilities[0].id)}>
                      <FlaskConical size={15} />在线试调一个能力
                    </button>
                  )}
                </div>
                <button type="button" className="button quiet" onClick={goPackages}>管理全部连接包 →</button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* ==================== CONNECTED APPS STRIP ==================== */}
      {studio.packages.length > 0 && (
        <section className="connected-strip" aria-label="已连接应用速览">
          <header className="row spread wrap">
            <div className="section-title"><Boxes size={17} /><h2>已连接的应用（{studio.packages.length}）</h2></div>
            <button type="button" className="button quiet compact" onClick={goPackages}>查看全部与高级工具 <ArrowRight size={14} /></button>
          </header>
          <div className="connected-row-list">
            {studio.packages.slice(0, 6).map(pkg => {
              const meta = sourceMeta[pkg.sourceType];
              const Icon = meta.icon;
              const enabledProtocols = protocols.filter(p => Boolean(pkg.exposedProtocols[p]));
              return (
                <article className={`surface connected-item ${selectedPkgId === pkg.id ? "focused" : ""}`} key={pkg.id}>
                  <div className="row">
                    <span className={`node-icon ${meta.tone}`}><Icon size={17} /></span>
                    <div className="connected-copy">
                      <strong>{pkg.name}</strong>
                      <small className="muted">{pkg.capabilities.length} 项能力 · {enabledProtocols.length ? enabledProtocols.map(p => p === "openapi" ? "OpenAPI" : p.toUpperCase()).join(" / ") : "尚未开启协议"}</small>
                    </div>
                  </div>
                  <div className="row wrap">
                    <button type="button" className="button compact" onClick={() => { setSelectedPkgId(pkg.id); setStep(2); }}>转换协议</button>
                    <button type="button" className="button primary compact" onClick={() => { setSelectedPkgId(pkg.id); setConfigScope("package"); setStep(3); }}><Link2 size={14} />接入 Agent</button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
