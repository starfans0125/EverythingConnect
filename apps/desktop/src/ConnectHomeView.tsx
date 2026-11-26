import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import {
  AppWindow, ArrowLeft, ArrowRight, AudioLines, Binary, Box, Boxes, Cable, Check, CheckCircle2, ChevronDown, ChevronRight,
  Clipboard, Compass, Database, FileJson2, FileText, FlaskConical, Folder, FolderOpen, GitBranch, Layers3,
  Link2, LoaderCircle, NotebookPen, Plug2, RefreshCw, ScanLine, Search, SlidersHorizontal, Sparkles, Terminal, Upload, X,
} from "lucide-react";
import type { ClientConfigs, ConvertRequest, ConvertResult, DeconstructRequest, IngestRequest, NativeControlRequest, NativeControlResponse, RunningAppsResult } from "@everything-connect/daemon";
import type { DeconstructResult } from "@everything-connect/deconstructor";
import type { ConnectPackage } from "@everything-connect/ir";
import type { HubTemplate, HubTemplateId, LocalToolchainReport } from "@everything-connect/transpilers";
import { api, json, message, route } from "./api.js";
import type { PackageDialog } from "./PackageMatrixView.js";
import { Badge, CopyButton, Disclosure, protocols, safetyLabels, safetyTone, sourceMeta } from "./ui.js";
import type { Studio } from "./useStudio.js";

export type ConnectShortcut = { kind: "git" | "mac"; nonce: number };
type WizardStep = 1 | 2 | 3;
type SourceMode = "auto" | "tools" | "hub" | "app" | "protocol";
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
  shortcut?: ConnectShortcut;
  openPackage: (dialog: PackageDialog) => void;
  play: (packageId: string, capabilityId: string) => void;
  openHostLinker: () => void;
  goPackages: () => void;
}) {
  const [step, setStep] = useState<WizardStep>(1);
  const [sourceMode, setSourceMode] = useState<SourceMode>("auto");
  const [selectedPkgId, setSelectedPkgId] = useState<string>("");
  const [notice, setNotice] = useState<string>("");

  // Universal auto-convert state (works standalone with zero AI)
  const [autoTarget, setAutoTarget] = useState("");
  const [autoProfile, setAutoProfile] = useState<NonNullable<ConvertRequest["profile"]>>("all");
  const [autoGoal, setAutoGoal] = useState("");
  const [autoLaunch, setAutoLaunch] = useState(false);
  const [autoVerifyNative, setAutoVerifyNative] = useState(true);
  const [autoConverting, setAutoConverting] = useState(false);
  const [autoError, setAutoError] = useState("");
  const [autoResult, setAutoResult] = useState<ConvertResult>();
  const [savingAuto, setSavingAuto] = useState(false);

  // Zero-AI Native Control Deck state
  const [ncGoal, setNcGoal] = useState("");
  const [ncClickText, setNcClickText] = useState("");
  const [ncFillQuery, setNcFillQuery] = useState("");
  const [ncFillValue, setNcFillValue] = useState("");
  const [ncShortcut, setNcShortcut] = useState("");
  const [ncMenus, setNcMenus] = useState<Array<{ path: string; title: string; enabled: boolean; shortcut?: string }>>([]);
  const [ncBusy, setNcBusy] = useState(false);
  const [ncResult, setNcResult] = useState<NativeControlResponse>();
  const [ncError, setNcError] = useState("");

  // Built-in Toolkit state
  const [toolkit, setToolkit] = useState<LocalToolchainReport>();
  const [enablingPack, setEnablingPack] = useState("");
  const [curlSnippet, setCurlSnippet] = useState("");
  const [compilingCurl, setCompilingCurl] = useState(false);
  const [toolkitError, setToolkitError] = useState("");

  // Hub state
  const [templates, setTemplates] = useState<HubTemplate[]>();
  const [hubError, setHubError] = useState("");
  const [hubPaths, setHubPaths] = useState<Record<string, string>>({});
  const [installingId, setInstallingId] = useState<string>("");
  const [hubExpanded, setHubExpanded] = useState("");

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

  // Load curated ConnectHub templates & Built-in Toolchain catalog
  useEffect(() => {
    if (!studio.ready) return;
    const controller = new AbortController();
    void studio.listHubTemplates(controller.signal)
      .then(items => { if (!controller.signal.aborted) { setTemplates(items); setHubError(""); } })
      .catch(error => { if (!controller.signal.aborted) setHubError(message(error)); });
    void studio.toolkitCatalog(controller.signal)
      .then(report => { if (!controller.signal.aborted) setToolkit(report); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [studio.ready, studio.listHubTemplates, studio.toolkitCatalog]);

  // Bring each new step or panel into view from the top
  useEffect(() => {
    document.querySelector(".workspace-scroll")?.scrollTo({ top: 0, behavior: "smooth" });
  }, [step, sourceMode]);

  // Esc steps back from a method panel to the overview (unless a dialog or popover is handling it)
  useEffect(() => {
    if (step !== 1 || sourceMode === "auto") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open], [aria-expanded='true']")) return;
      setSourceMode("auto");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, sourceMode]);

  // Success notices fade on their own so the flow stays uncluttered
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 8_000);
    return () => clearTimeout(timer);
  }, [notice]);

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

  async function runAutoConvert(event: FormEvent) {
    event.preventDefault();
    const target = autoTarget.trim();
    if (!target || autoConverting || !studio.ready) return;
    const requestId = crypto.randomUUID();
    const body: ConvertRequest = {
      target, requestId, verify: true, inferSafety: true,
      profile: autoProfile,
      ...(autoGoal.trim() ? { goal: autoGoal.trim() } : {}),
      launchIfNeeded: autoLaunch,
      verifyNative: autoVerifyNative,
    };
    setJobId(requestId);
    setAutoResult(undefined);
    setAutoError("");
    setAutoConverting(true);
    try {
      setAutoResult(await studio.convertTarget(body));
    } catch (error) {
      setAutoError(message(error));
    } finally {
      setAutoConverting(false);
    }
  }

  async function runDeckAction(action: NativeControlRequest["action"], extra: Partial<NativeControlRequest> = {}) {
    if (!activePkg || ncBusy) return;
    setNcBusy(true);
    setNcError("");
    try {
      const res = await studio.nativeControl({ packageId: activePkg.id, action, ...extra });
      setNcResult(res);
      if (action === "menus" && res.ok && res.data && typeof res.data === "object" && "items" in res.data) {
        const items = (res.data as { items?: typeof ncMenus }).items;
        if (Array.isArray(items)) setNcMenus(items);
      }
      if (!res.ok) setNcError(res.error ?? "原生控制操作未成功");
    } catch (error) {
      setNcError(message(error));
    } finally {
      setNcBusy(false);
    }
  }

  async function saveAutoResultAndContinue() {
    if (!autoResult || savingAuto) return;
    setSavingAuto(true);
    setAutoError("");
    try {
      const saved = await api<ConnectPackage>("packages?replace=true", { method: "POST", body: autoResult.package });
      await studio.reloadPackages();
      setSelectedPkgId(saved.id);
      setNotice(`已完成「${saved.name}」万能转换（融合 ${saved.capabilities.length} 项能力，就绪度 ${autoResult.fusion.readinessScore}/100），现在可按需开关协议。`);
      setStep(2);
    } catch (error) {
      setAutoError(message(error));
    } finally {
      setSavingAuto(false);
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
      cdpPort: cdpPort ? Number(cdpPort) : undefined,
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

  const methods: Array<{ id: Exclude<SourceMode, "auto">; icon: typeof Boxes; title: string; summary: string; tone: string }> = [
    { id: "hub", icon: Boxes, title: "常用精选", summary: "备忘录、访达、Safari、Git 等，点一下即接入", tone: "cyan" },
    { id: "app", icon: AppWindow, title: "拆解 macOS 应用", summary: "拖入任意 .app，自动提取可调用能力", tone: "amber" },
    { id: "protocol", icon: Plug2, title: "导入已有协议", summary: "CLI 命令、MCP 服务、ACP 智能体或 OpenAPI", tone: "mint" },
    { id: "tools", icon: SlidersHorizontal, title: "内置工具箱", summary: "内置工具包、cURL 粘贴直转与本机工具链", tone: "violet" },
  ];
  const activeMethod = methods.find(item => item.id === sourceMode);
  const protocolLabel = (protocol: (typeof protocols)[number]) => protocol === "openapi" ? "OpenAPI" : protocol.toUpperCase();

  function acceptAutoDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    try {
      const file = event.dataTransfer.files[0];
      const value = file ? window.ecDesktop?.getDroppedFilePath(file) : event.dataTransfer.getData("text/plain").trim();
      if (!value) throw new Error("浏览器模式无法读取拖入文件的绝对路径，请粘贴路径、应用名、命令或 URL。");
      setAutoTarget(value);
      setAutoError("");
    } catch (error) { setAutoError(message(error)); }
  }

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
          <button type="button" className="icon-button quiet" aria-label="关闭提示" title="关闭" onClick={() => setNotice("")}><X size={15} /></button>
        </div>
      )}

      {/* ==================== STEP 1: CHOOSE SOURCE ==================== */}
      {step === 1 && sourceMode === "auto" && (
        <section className="stage" aria-label="第一步：选择软件或工具">
          <div className="surface hero-card">
            <div className="hero-card-head">
              <span className="hero-icon"><Sparkles size={20} /></span>
              <div>
                <h2>第一步：你想把什么交给 Agent 操控？</h2>
                <p className="muted">输入或拖入应用名、<code>.app</code>、命令、接口地址或文件，自动识别并转换成四种标准协议，全程无需 AI。</p>
              </div>
            </div>

            <form
              className={`smart-input ${dragging ? "dragging" : ""}`}
              onSubmit={event => void runAutoConvert(event)}
              onDragOver={event => { event.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={acceptAutoDrop}
            >
              <Search size={18} className="smart-input-icon" />
              <input
                value={autoTarget}
                onChange={event => setAutoTarget(event.target.value)}
                placeholder={window.ecDesktop ? "拖入文件，或输入 Notes、git、/Applications/Obsidian.app…" : "输入 Notes、git、/Applications/Obsidian.app、http://…/openapi.json"}
                aria-label="要转换的应用、命令、文件或地址"
                spellCheck={false}
                required
              />
              {window.ecDesktop && (
                <button
                  type="button"
                  className="icon-button quiet"
                  title="从本机选择文件或应用"
                  aria-label="从本机选择文件或应用"
                  onClick={() => void window.ecDesktop?.pickAppOrFile().then(v => { if (v) { setAutoTarget(v); setAutoError(""); } })}
                >
                  <FolderOpen size={17} />
                </button>
              )}
              <button className="button primary large" disabled={autoConverting || !autoTarget.trim() || !studio.ready}>
                {autoConverting ? <LoaderCircle size={16} className="spin" /> : <Sparkles size={16} />}
                {autoConverting ? "识别中…" : "一键转换"}
              </button>
            </form>

            <div className="sample-row">
              <span>试试</span>
              {["Notes", "Safari", "git", "sw_vers"].map(sample => (
                <button key={sample} type="button" className="chip" onClick={() => { setAutoTarget(sample); setAutoError(""); }}>{sample}</button>
              ))}
            </div>

            <Disclosure plain icon={SlidersHorizontal} title="转换选项" hint={autoGoal.trim() ? "已设置工作流需求" : "可选"}>
              <div className="option-grid">
                <label className="field">
                  能力范围
                  <select value={autoProfile} onChange={event => setAutoProfile(event.target.value as typeof autoProfile)}>
                    <option value="all">全部融合能力</option>
                    <option value="native-ui">原生界面与菜单控制</option>
                    <option value="menu-commands">仅原生菜单栏命令</option>
                    <option value="data-read">仅只读数据与状态</option>
                    <option value="automation">自动化与脚本接口</option>
                    <option value="cli-only">仅命令行（CLI）</option>
                  </select>
                </label>
                <label className="field">
                  自动编排工作流（选填）
                  <input value={autoGoal} onChange={event => setAutoGoal(event.target.value)} placeholder="例如：点击菜单 File > New 然后 读取窗口文本" spellCheck={false} />
                </label>
              </div>
              <div className="row wrap option-checks">
                <label className="check-row"><input type="checkbox" checked={autoLaunch} onChange={event => setAutoLaunch(event.target.checked)} />应用未运行时自动启动并抓取菜单与界面</label>
                <label className="check-row"><input type="checkbox" checked={autoVerifyNative} onChange={event => setAutoVerifyNative(event.target.checked)} />实测原生控制连通性（只读）</label>
              </div>
            </Disclosure>

            {autoError && <p className="error" role="alert">{autoError}</p>}

            {autoResult && (
              <div className="result-card">
                <div className="result-head">
                  <span className={`result-icon ${autoResult.fusion.readinessScore >= 80 ? "mint" : "amber"}`}><CheckCircle2 size={20} /></span>
                  <div className="result-copy">
                    <strong>{autoResult.package.name}</strong>
                    <small>识别为 {autoResult.detectedKind} · {autoResult.package.capabilities.length} 项能力 · 就绪度 {autoResult.fusion.readinessScore}/100</small>
                  </div>
                  <button type="button" className="button primary" disabled={savingAuto} onClick={() => void saveAutoResultAndContinue()}>
                    {savingAuto ? <LoaderCircle size={15} className="spin" /> : <ArrowRight size={15} />}
                    {savingAuto ? "保存中…" : "保存并继续"}
                  </button>
                </div>
                <div className="row wrap">
                  <Badge tone="mint">只读 {autoResult.fusion.bySafety["read-only"]}</Badge>
                  <Badge tone="amber">变更 {autoResult.fusion.bySafety.mutating}</Badge>
                  {autoResult.fusion.bySafety.destructive > 0 && <Badge tone="red">高危 {autoResult.fusion.bySafety.destructive}</Badge>}
                  {autoResult.verification && (
                    <Badge tone={autoResult.verification.status === "passed" ? "mint" : autoResult.verification.status === "failed" ? "red" : "amber"}>
                      契约验证 {autoResult.verification.summary.verified}/{autoResult.package.capabilities.length}
                    </Badge>
                  )}
                  {autoResult.nativeControl && (
                    <Badge tone={autoResult.nativeControl.guaranteedNativeControl ? "mint" : "amber"}>
                      {autoResult.nativeControl.guaranteedNativeControl
                        ? `原生实控已验证 · 菜单 ${autoResult.nativeControl.menuCommandCount} · 控件 ${autoResult.nativeControl.interactiveElementCount}`
                        : "原生实控待应用运行"}
                    </Badge>
                  )}
                </div>
                <Disclosure plain title="查看转换详情">
                  <p className="muted">识别策略：{autoResult.strategies.join(" · ")}</p>
                  {autoResult.goalPlan?.pipelineCapability && (
                    <p className="muted">
                      已编译工作流 <code>{autoResult.goalPlan.pipelineCapability.id}</code>（{autoResult.goalPlan.steps.length} 步：{autoResult.goalPlan.steps.map(s => s.summary).join(" → ")}）
                    </p>
                  )}
                  {autoResult.fusion.recommendations.length > 0 && (
                    <ul className="muted tip-list">{autoResult.fusion.recommendations.map((tip, i) => <li key={i}>{tip}</li>)}</ul>
                  )}
                </Disclosure>
              </div>
            )}
          </div>

          <div className="method-section">
            <header className="section-title"><SlidersHorizontal size={17} /><h2>或者按方式接入</h2></header>
            <div className="method-grid">
              {methods.map(item => {
                const Icon = item.icon;
                return (
                  <button key={item.id} type="button" className="method-card" onClick={() => setSourceMode(item.id)}>
                    <span className={`method-icon ${item.tone}`}><Icon size={19} /></span>
                    <span className="method-copy"><strong>{item.title}</strong><small>{item.summary}</small></span>
                    <ChevronRight size={16} className="method-arrow" />
                  </button>
                );
              })}
            </div>
          </div>

          {studio.packages.length > 0 && (
            <div className="method-section">
              <div className="row spread">
                <header className="section-title"><Boxes size={17} /><h2>已连接的应用（{studio.packages.length}）</h2></header>
                <button type="button" className="button quiet compact" onClick={goPackages}>全部管理 <ArrowRight size={14} /></button>
              </div>
              <div className="connected-list">
                {studio.packages.slice(0, 4).map(pkg => {
                  const meta = sourceMeta[pkg.sourceType];
                  const Icon = meta.icon;
                  const enabledProtocols = protocols.filter(p => Boolean(pkg.exposedProtocols[p]));
                  return (
                    <article className="connected-item" key={pkg.id}>
                      <span className={`node-icon ${meta.tone}`}><Icon size={16} /></span>
                      <div className="connected-copy">
                        <strong>{pkg.name}</strong>
                        <small>{pkg.capabilities.length} 项能力 · {enabledProtocols.length ? enabledProtocols.map(protocolLabel).join(" / ") : "未开启协议"}</small>
                      </div>
                      <div className="connected-actions">
                        <button type="button" className="button quiet compact" onClick={() => { setSelectedPkgId(pkg.id); setStep(2); }}>协议</button>
                        <button type="button" className="button compact" onClick={() => { setSelectedPkgId(pkg.id); setConfigScope("package"); setStep(3); }}><Link2 size={14} />接入 Agent</button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      )}

      {step === 1 && activeMethod && (
        <section className="surface stage-card" aria-label={`第一步：${activeMethod.title}`}>
          <header className="stage-card-head">
            <button type="button" className="icon-button quiet" aria-label="返回" title="返回" onClick={() => setSourceMode("auto")}><ArrowLeft size={17} /></button>
            <span className={`method-icon ${activeMethod.tone}`}><activeMethod.icon size={18} /></span>
            <div className="stage-card-title">
              <h2>{activeMethod.title}</h2>
              <p className="muted">{activeMethod.summary}</p>
            </div>
          </header>

          {sourceMode === "hub" && (
            <div className="stage-card-body">
              {hubError && <p className="error" role="alert">{hubError}</p>}
              {!templates ? (
                <p className="row muted" role="status"><LoaderCircle size={15} className="spin" />{studio.ready ? "正在读取精选模板…" : "等待守护进程就绪…"}</p>
              ) : (
                <div className="pick-grid">
                  {templates.map(template => {
                    const meta = templateMeta[template.id];
                    const Icon = meta.icon;
                    const existing = studio.packages.find(pkg => pkg.id === template.id);
                    const paramKey = (Object.keys(templateFields) as (keyof typeof templateFields)[]).find(key => template.parameters.includes(key));
                    const busy = installingId === template.id;
                    const pathValue = hubPaths[template.id] ?? "";
                    const expanded = hubExpanded === template.id;
                    return (
                      <article className={`pick-card ${existing ? "installed" : ""}`} key={template.id}>
                        <div className="pick-card-head">
                          <span className="node-icon cyan"><Icon size={17} /></span>
                          <div className="pick-card-copy">
                            <strong>{meta.name}</strong>
                            <small>{meta.summary}</small>
                          </div>
                        </div>
                        {paramKey && !existing && expanded && (
                          <form className="pick-card-param" onSubmit={event => { event.preventDefault(); void installTemplate(template); }}>
                            <input
                              className="compact-input"
                              aria-label={`${meta.name} ${templateFields[paramKey].label}`}
                              placeholder={templateFields[paramKey].placeholder}
                              value={pathValue}
                              spellCheck={false}
                              autoFocus
                              onChange={event => setHubPaths(prev => ({ ...prev, [template.id]: event.target.value }))}
                            />
                          </form>
                        )}
                        <div className="pick-card-foot">
                          {existing ? (
                            <button type="button" className="button compact" onClick={() => { setSelectedPkgId(existing.id); setStep(2); }}>
                              继续配置 <ArrowRight size={14} />
                            </button>
                          ) : paramKey && !expanded ? (
                            <button type="button" className="button compact" onClick={() => setHubExpanded(template.id)}>
                              <FolderOpen size={14} />填写路径后接入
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
                          {existing ? <Badge tone="mint" dot>已连接</Badge> : <small className="muted">{meta.tag}</small>}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {sourceMode === "tools" && (
            <div className="stage-card-body">
              {toolkitError && <p className="error" role="alert">{toolkitError}</p>}
              {!toolkit && <p className="row muted" role="status"><LoaderCircle size={15} className="spin" />正在读取内置工具包…</p>}
              <div className="pick-grid">
                {(toolkit?.builtinPacks ?? []).map(pack => {
                  const existing = studio.packages.find(p => p.id === pack.id);
                  const busy = enablingPack === pack.id;
                  return (
                    <article className={`pick-card ${existing ? "installed" : ""}`} key={pack.id}>
                      <div className="pick-card-head">
                        <span className="node-icon violet"><SlidersHorizontal size={16} /></span>
                        <div className="pick-card-copy">
                          <strong>{pack.name}</strong>
                          <small>{pack.description}</small>
                        </div>
                      </div>
                      <div className="pick-card-foot">
                        {existing ? (
                          <button type="button" className="button compact" onClick={() => { setSelectedPkgId(existing.id); setStep(2); }}>
                            继续配置 <ArrowRight size={14} />
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="button primary compact"
                            disabled={busy || !studio.ready}
                            onClick={async () => {
                              setEnablingPack(pack.id);
                              setToolkitError("");
                              try {
                                const pkg = await studio.enableToolkit({ packId: pack.id, replace: true });
                                await studio.reloadPackages();
                                setSelectedPkgId(pkg.id);
                                setNotice(`已启用内置工具包「${pkg.name}」（${pkg.capabilities.length} 项能力）。`);
                                setStep(2);
                              } catch (err) { setToolkitError(message(err)); }
                              finally { setEnablingPack(""); }
                            }}
                          >
                            {busy ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
                            {busy ? "启用中…" : "一键启用"}
                          </button>
                        )}
                        {existing ? <Badge tone="mint" dot>已启用</Badge> : <small className="muted">{pack.category}</small>}
                      </div>
                    </article>
                  );
                })}
              </div>

              <Disclosure icon={Terminal} title="cURL 粘贴直转" hint="从浏览器 DevTools 复制 cURL，秒变协议工具">
                <textarea
                  className="compact-input code-input"
                  rows={3}
                  value={curlSnippet}
                  onChange={e => setCurlSnippet(e.target.value)}
                  placeholder={"curl -X POST https://api.example.com/v1/tasks -H 'Content-Type: application/json' -d '{\"title\":\"demo\"}'"}
                  spellCheck={false}
                />
                <div className="row wrap">
                  <button
                    type="button"
                    className="button primary compact"
                    disabled={compilingCurl || !curlSnippet.trim() || !studio.ready}
                    onClick={async () => {
                      setCompilingCurl(true);
                      setToolkitError("");
                      try {
                        const saved = await studio.runBuiltinTool({ tool: "compile-curl", input: curlSnippet.trim(), register: true, replace: true }) as ConnectPackage;
                        await studio.reloadPackages();
                        setSelectedPkgId(saved.id);
                        setCurlSnippet("");
                        setNotice(`已生成并注册「${saved.name}」（${saved.capabilities.length} 项 HTTP 接口，已自动剥离敏感凭据）。`);
                        setStep(2);
                      } catch (err) { setToolkitError(message(err)); }
                      finally { setCompilingCurl(false); }
                    }}
                  >
                    {compilingCurl ? <LoaderCircle size={14} className="spin" /> : <Terminal size={14} />}
                    {compilingCurl ? "编译中…" : "编译并注册"}
                  </button>
                  <small className="muted">也可以把 .har、Postman .json、脚本文件直接拖进首页输入框。</small>
                </div>
              </Disclosure>

              {toolkit && (
                <Disclosure icon={Layers3} title="本机工具链" hint={`${toolkit.bundled.length + toolkit.system.filter(t => t.available).length} 个可用`}>
                  <div className="row wrap">
                    {[...toolkit.bundled, ...toolkit.system.filter(t => t.available)].map(t => (
                      <Badge key={t.name} tone={t.category === "native-bundled" ? "mint" : "cyan"}>
                        {t.name}{t.category === "native-bundled" ? " · 内置" : ""}
                      </Badge>
                    ))}
                  </div>
                </Disclosure>
              )}
            </div>
          )}

          {sourceMode === "app" && (
            <div className="stage-card-body">
              <form className="form" onSubmit={event => void runDeconstruct(event)}>
                <div
                  className={`dropzone friendly-dropzone ${dragging ? "dragging" : ""}`}
                  onDragOver={event => { event.preventDefault(); setDragging(true); }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={handleDrop}
                >
                  <span className="drop-icon"><Upload size={20} /></span>
                  <strong>{window.ecDesktop ? "把 macOS 应用（.app）拖到这里" : "输入或挑选本机 macOS 应用"}</strong>
                  <small className="muted">无需源码，自动识别 AppleScript、URL Scheme、Electron 桥接与原生控件。</small>
                  <div className="row wrap drop-actions">
                    {window.ecDesktop && (
                      <button type="button" className="button compact" onClick={() => void pickLocalFile(false)}>
                        <FolderOpen size={14} />选择应用
                      </button>
                    )}
                    <button
                      type="button"
                      className="button compact"
                      aria-expanded={showRunning}
                      onClick={() => { if (!showRunning) void studio.reloadApps(); setShowRunning(open => !open); }}
                    >
                      <AppWindow size={14} />从运行中挑选
                    </button>
                    {quickApps.map(item => (
                      <button key={item.path} type="button" className="chip" onClick={() => { setAppPath(item.path); setAppPid(undefined); setProbeError(""); }}>
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                {showRunning && (
                  <div className="app-picker surface-inset">
                    <div className="row spread">
                      <strong>正在运行的应用</strong>
                      <button type="button" className="icon-button quiet" title="刷新列表" aria-label="刷新列表" onClick={() => void studio.reloadApps()} disabled={studio.appsLoading}>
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
                    应用路径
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
                    {probing ? "正在拆解…" : "开始分析"}
                  </button>
                </div>

                <Disclosure plain icon={SlidersHorizontal} title="高级选项" hint="附加 SQLite、Plist 或 CDP 端口" defaultOpen={showAdvanced}>
                  <div className="form">
                    <label className="field">附加 SQLite 数据库路径（每行一个）<textarea rows={2} value={sqlite} onChange={event => setSqlite(event.target.value)} placeholder="/path/to/data.sqlite" spellCheck={false} /></label>
                    <label className="field">附加 Plist 配置文件路径（每行一个）<textarea rows={2} value={plist} onChange={event => setPlist(event.target.value)} placeholder="/path/to/settings.plist" spellCheck={false} /></label>
                    <label className="field">Electron / Chromium 本机 CDP 端口<input type="number" min={1} max={65535} value={cdpPort} onChange={event => setCdpPort(event.target.value)} placeholder="9222" /></label>
                  </div>
                </Disclosure>

                {probeError && <p className="error" role="alert">{probeError}</p>}
              </form>

              {(probing || probeResult) && (
                <div className="result-card">
                  <div className="probe-strip">
                    {probeLayers.map(({ id, label, detail, icon: Icon }) => {
                      const report = probeResult?.report.probes.find(item => item.layer === id);
                      const live = [...progressEvents].reverse().find(event => event.stage === "probe" && event.layer === id);
                      const state = report?.status ?? (live?.stage === "probe" ? live.status : undefined);
                      const count = report?.capabilities.length ?? (live?.stage === "probe" ? live.summary?.count : undefined);
                      return (
                        <div className={`probe-pill ${state ?? "queued"}`} key={id}>
                          <span className="row"><Icon size={15} /><strong>{label}</strong></span>
                          <small className="muted">
                            {state === "running" ? <LoaderCircle size={12} className="spin" /> : null}
                            {state ? probeStatuses[state] : "排队中"}{count !== undefined ? ` · ${count} 项` : ` · ${detail}`}
                          </small>
                        </div>
                      );
                    })}
                  </div>
                  {probeResult && (
                    <div className="result-head">
                      <span className="result-icon mint"><CheckCircle2 size={20} /></span>
                      <div className="result-copy">
                        <strong>{probeResult.report.target.name}</strong>
                        <small>共提取 {probeResult.draftPackage.capabilities.length} 项可调用能力</small>
                      </div>
                      <button type="button" className="button primary" disabled={savingDraft} onClick={() => void saveDraftAndContinue()}>
                        {savingDraft ? <LoaderCircle size={15} className="spin" /> : <ArrowRight size={15} />}
                        {savingDraft ? "保存中…" : "保存并继续"}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {sourceMode === "protocol" && (
            <div className="stage-card-body">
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
                  <div className="segments" aria-label="MCP 传输方式">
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
                  <div className="row wrap align-end">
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
                    {importing ? "正在导入…" : "导入并继续"}
                  </button>
                  {ingestKind === "cli" && (
                    <button type="button" className="button quiet" disabled={importing || !studio.ready} onClick={() => void runIngest({ kind: "cli", binary: "git", discoverSubcommands: false })}>
                      <Terminal size={15} />试试导入 Git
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
        <section className="surface stage-card" aria-label="第二步：开启协议">
          <header className="stage-card-head">
            <div className="stage-card-title">
              <h2>第二步：按需开启要转换的协议出口</h2>
              <p className="muted">打开哪个开关，这个应用的所有能力就会实时暴露为对应的标准协议，可同时多开。</p>
            </div>
            {studio.packages.length > 0 && (
              <label className="inline-select">
                <select value={activePkg?.id ?? ""} onChange={event => setSelectedPkgId(event.target.value)} aria-label="选择要转换的应用">
                  {studio.packages.map(pkg => <option key={pkg.id} value={pkg.id}>{pkg.name}（{pkg.capabilities.length} 项能力）</option>)}
                </select>
              </label>
            )}
          </header>

          {!activePkg ? (
            <div className="stage-card-body empty-stage">
              <p className="muted">还没有接入任何应用，先在第 1 步选一个吧。</p>
              <button type="button" className="button primary" onClick={() => setStep(1)}>去选择应用</button>
            </div>
          ) : (
            <div className="stage-card-body">
              <div className="protocol-card-grid">
                {protocolCards.map(card => {
                  const Icon = card.icon;
                  const on = Boolean(activePkg.exposedProtocols[card.id]);
                  const busy = toggling === `${activePkg.id}:${card.id}`;
                  return (
                    <label key={card.id} className={`protocol-card ${on ? "enabled" : ""} ${busy ? "busy" : ""}`} title={card.summary}>
                      <div className="protocol-card-top">
                        <span className={`node-icon ${card.tone}`}><Icon size={17} /></span>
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
                      <strong>{card.title}</strong>
                      <small>{on ? "已开启" : card.badge}</small>
                    </label>
                  );
                })}
              </div>

              {toggleError && <p className="error" role="alert">{toggleError}</p>}

              <div className="cap-preview-box">
                <div className="row spread wrap">
                  <strong>可调用能力 · {activePkg.capabilities.length}</strong>
                  <div className="row">
                    <button type="button" className="button quiet compact" onClick={() => openPackage({ packageId: activePkg.id, kind: "inspect" })}>查看全部</button>
                    <button type="button" className="button quiet compact" onClick={() => openPackage({ packageId: activePkg.id, kind: "edit" })}>精修 / 编排</button>
                  </div>
                </div>
                <div className="cap-preview-list">
                  {activePkg.capabilities.slice(0, 5).map(cap => (
                    <div className="cap-preview-row" key={cap.id}>
                      <div className="cap-preview-info">
                        <strong>{cap.name}</strong>
                        <small className="muted">{cap.description || cap.id}</small>
                      </div>
                      <Badge tone={safetyTone[cap.safetyLevel]}>{safetyLabels[cap.safetyLevel]}</Badge>
                      <button type="button" className="button quiet compact" title="在线试运行" onClick={() => play(activePkg.id, cap.id)}>
                        <FlaskConical size={13} />试运行
                      </button>
                    </div>
                  ))}
                  {activePkg.capabilities.length > 5 && (
                    <button type="button" className="button quiet compact more-link" onClick={() => openPackage({ packageId: activePkg.id, kind: "inspect" })}>
                      还有 {activePkg.capabilities.length - 5} 项能力 <ChevronDown size={14} />
                    </button>
                  )}
                </div>
              </div>

              {(activePkg.targetApp?.bundleId || activePkg.capabilities.some(c => c.binding.type === "os-ax")) && (
                <Disclosure icon={ScanLine} title="原生实时操控台" hint={`无需 AI，直接控制「${activePkg.name}」`}>
                  <div className="row wrap">
                    <button type="button" className="button compact" disabled={ncBusy} onClick={() => void runDeckAction("verify")}>验证实控</button>
                    <button type="button" className="button compact" disabled={ncBusy} onClick={() => void runDeckAction("menus")}>读取菜单栏</button>
                    <button type="button" className="button compact" disabled={ncBusy} onClick={() => void runDeckAction("read")}>读取窗口文本</button>
                    <button type="button" className="button compact" disabled={ncBusy} onClick={() => void runDeckAction("ui")}>扫描界面控件</button>
                    {ncBusy && <LoaderCircle size={15} className="spin" />}
                  </div>
                  <div className="row wrap">
                    <input className="compact-input flex-1" value={ncGoal} onChange={e => setNcGoal(e.target.value)}
                      placeholder="本地指令，如：点击 Save 然后 点击菜单 File > New 然后 读取窗口文本" spellCheck={false} />
                    <button type="button" className="button primary compact" disabled={ncBusy || !ncGoal.trim()} onClick={() => void runDeckAction("run", { goal: ncGoal.trim() })}>
                      执行
                    </button>
                  </div>
                  <div className="deck-grid">
                    <div className="row">
                      <input className="compact-input" value={ncClickText} onChange={e => setNcClickText(e.target.value)} placeholder="按文本点按钮（如 Save）" spellCheck={false} />
                      <button type="button" className="button compact" disabled={ncBusy || !ncClickText.trim()} onClick={() => void runDeckAction("click", { query: ncClickText.trim() })}>点击</button>
                    </div>
                    <div className="row">
                      <input className="compact-input" value={ncShortcut} onChange={e => setNcShortcut(e.target.value)} placeholder="快捷键（如 cmd+n）" spellCheck={false} />
                      <button type="button" className="button compact" disabled={ncBusy || !ncShortcut.trim()} onClick={() => void runDeckAction("key", { value: ncShortcut.trim() })}>发送</button>
                    </div>
                    <div className="row">
                      <input className="compact-input" value={ncFillQuery} onChange={e => setNcFillQuery(e.target.value)} placeholder="输入框标签/ID" spellCheck={false} />
                      <input className="compact-input" value={ncFillValue} onChange={e => setNcFillValue(e.target.value)} placeholder="输入内容" spellCheck={false} />
                      <button type="button" className="button compact" disabled={ncBusy || !ncFillQuery.trim() || !ncFillValue} onClick={() => void runDeckAction("fill", { query: ncFillQuery.trim(), value: ncFillValue })}>填写</button>
                    </div>
                  </div>
                  {ncMenus.length > 0 && (
                    <div className="row wrap">
                      {ncMenus.filter(m => m.enabled).slice(0, 24).map(m => (
                        <button key={m.path} type="button" className="chip" disabled={ncBusy}
                          onClick={() => void runDeckAction("menu", { value: m.path })} title={m.shortcut ? `${m.path} (${m.shortcut})` : m.path}>
                          {m.path}{m.shortcut ? ` · ${m.shortcut}` : ""}
                        </button>
                      ))}
                    </div>
                  )}
                  {ncError && <p className="error" role="alert">{ncError}</p>}
                  {ncResult && <pre className="code-preview">{json(ncResult.data)}</pre>}
                </Disclosure>
              )}

              <div className="stage-footer">
                <button type="button" className="button quiet" onClick={() => setStep(1)}><ArrowLeft size={15} />添加其他应用</button>
                <button type="button" className="button primary" onClick={() => setStep(3)}>
                  下一步：接入 Agent <ArrowRight size={16} />
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* ==================== STEP 3: CONNECT AGENT ==================== */}
      {step === 3 && (
        <section className="surface stage-card" aria-label="第三步：接入你的 Agent">
          <header className="stage-card-head">
            <div className="stage-card-title">
              <h2>第三步：选择你的 Agent，一键复制或写入配置</h2>
              <p className="muted">点选你平时使用的智能体客户端，复制下方配置即可让它自由调用已连接应用的所有能力。</p>
            </div>
            <div className="segments" aria-label="接入范围">
              <button type="button" className={configScope === "all" ? "selected" : ""} aria-pressed={configScope === "all"} onClick={() => setConfigScope("all")}>
                全部应用
              </button>
              <button type="button" className={configScope === "package" ? "selected" : ""} aria-pressed={configScope === "package"} disabled={!activePkg} onClick={() => setConfigScope("package")}>
                仅 {activePkg?.name ?? "当前应用"}
              </button>
            </div>
          </header>

          {!studio.packages.length ? (
            <div className="stage-card-body empty-stage">
              <p className="muted">还没有已连接的应用，先在第 1 步接入一个吧。</p>
              <button type="button" className="button primary" onClick={() => setStep(1)}>去选择应用</button>
            </div>
          ) : (
            <div className="stage-card-body">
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
                    <strong>{item.label}</strong>
                    <small>{protocolLabel(item.protocol)}</small>
                  </button>
                ))}
              </div>

              <div className="config-output-box">
                <div className="config-output-head">
                  <p><strong>怎么用：</strong>{activeAgent.guide}</p>
                  {isMcpAgent && (
                    <div className="segments" aria-label="MCP 连接方式">
                      <button type="button" className={mcpTransport === "stdio" ? "selected" : ""} aria-pressed={mcpTransport === "stdio"} onClick={() => setMcpTransport("stdio")}>stdio</button>
                      <button type="button" className={mcpTransport === "http" ? "selected" : ""} aria-pressed={mcpTransport === "http"} onClick={() => setMcpTransport("http")}>HTTP</button>
                    </div>
                  )}
                </div>

                {configError && <p className="error" role="alert">{configError}</p>}

                {!configs && !configError ? (
                  <p className="row muted"><LoaderCircle size={15} className="spin" />正在生成接入配置…</p>
                ) : agentConfigText ? (
                  <div className="code-card">
                    <div className="code-card-head">
                      <span className="mono">{activeAgent.label} · {configScope === "all" ? `${studio.packages.length} 个应用` : activePkg?.name}</span>
                      <CopyButton key={`${agent}:${mcpTransport}:${configScope}:${activePkg?.id}`} value={agentConfigText} label="复制配置" className="button primary compact" />
                    </div>
                    <pre className="code-preview">{agentConfigText}</pre>
                  </div>
                ) : (
                  <div className="wizard-warning-box">
                    <p>当前应用尚未开启 <strong>{protocolLabel(activeAgent.protocol)}</strong> 协议。</p>
                    {activePkg && (
                      <button type="button" className="button primary compact" onClick={() => void toggleProtocol(activePkg, activeAgent.protocol)}>
                        一键开启 {protocolLabel(activeAgent.protocol)}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {configs?.controlMcp && (
                <Disclosure icon={Plug2} title="主控 MCP 配置" hint="让 Agent 自主发现、转换并操控任意软件">
                  <div className="code-card">
                    <div className="code-card-head">
                      <span className="mono">ec mcp · stdio</span>
                      <CopyButton value={json(configs.controlMcp.stdio)} label="复制" className="button compact" />
                    </div>
                    <pre className="code-preview">{json(configs.controlMcp.stdio)}</pre>
                  </div>
                </Disclosure>
              )}

              <div className="stage-footer">
                <div className="row wrap">
                  <button type="button" className="button" onClick={openHostLinker}>
                    <FolderOpen size={15} />写入项目配置
                  </button>
                  {activePkg?.capabilities[0] && (
                    <button type="button" className="button quiet" onClick={() => play(activePkg.id, activePkg.capabilities[0].id)}>
                      <FlaskConical size={15} />试调一个能力
                    </button>
                  )}
                </div>
                <button type="button" className="button quiet" onClick={goPackages}>管理全部连接 <ArrowRight size={15} /></button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
