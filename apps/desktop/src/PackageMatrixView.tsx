import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Activity, ArrowDownToLine, ArrowRight, Boxes, Check, FileCode2, FileJson2, FlaskConical, FolderOpen, Link2, ListChecks, LoaderCircle, MoreHorizontal, PencilLine, Play, Plus, Search, Terminal } from "lucide-react";
import type { ClientConfigs, DoctorReport, ExportRequest, PackageVerificationReport, VerifyReport } from "@everything-connect/daemon";
import type { PackageHealthReport } from "@everything-connect/deconstructor";
import type { Capability, ConnectPackage } from "@everything-connect/ir";
import { api, json, message, route, type ExportResult } from "./api.js";
import { DoctorDetails, IrEditor, VerifyDetails } from "./Phase3PackageTools.js";
import type { Studio } from "./useStudio.js";
import { Badge, CopyButton, DialogSurface, DriverBadge, Empty, EvidenceList, HealthBadge, PageHead, PopoverMenu, protocols, safetyLabels, safetyTone, sourceMeta, VerifyBadge } from "./ui.js";

export type PackageDialog = { packageId: string; kind: "inspect" | "skill" | "tools" | "openapi" | "clients" | "export" | "edit"; capabilityId?: string };
const capText = (cap: Capability) => [cap.id, cap.name, cap.description, ...cap.evidence.flatMap(item => [item.source, item.locator])].join(" ").toLowerCase();
type Checked = { report: PackageHealthReport; signature: string };

function PackageCard({ pkg, open, play, studio, query, globalCheck, checkingAll, verification }: {
  pkg: ConnectPackage; open: (value: PackageDialog) => void; play: (packageId: string, capabilityId?: string) => void; studio: Studio; query: string; globalCheck?: Checked; checkingAll: boolean;
  verification: { catalog: string; report?: PackageVerificationReport; liveReadOnly: boolean; verifyingAll: boolean };
}) {
  const meta = sourceMeta[pkg.sourceType];
  const Icon = meta.icon;
  const [changing, setChanging] = useState(false);
  const [problem, setProblem] = useState("");
  const [checking, setChecking] = useState(false);
  const [localCheck, setLocalCheck] = useState<Checked>();
  const [verifying, setVerifying] = useState(false);
  const [localVerify, setLocalVerify] = useState<{ report: PackageVerificationReport; catalog: string }>();
  const show = (kind: PackageDialog["kind"], capabilityId?: string) => open({ packageId: pkg.id, kind, capabilityId });
  const matches = query ? pkg.capabilities.filter(cap => capText(cap).includes(query)) : [];
  const signature = JSON.stringify(pkg);
  const report = [localCheck, globalCheck].filter((item): item is Checked => item?.signature === signature)
    .sort((a, b) => b.report.checkedAt.localeCompare(a.report.checkedAt))[0]?.report;
  const verified = [localVerify?.catalog === verification.catalog ? localVerify.report : undefined, verification.report]
    .filter((item): item is PackageVerificationReport => item !== undefined)
    .sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt))[0];

  async function change(protocol: typeof protocols[number]) {
    setChanging(true); setProblem("");
    try { await api(route("packages", pkg.id) + "/protocols", { method: "PATCH", body: { [protocol]: !Boolean(pkg.exposedProtocols[protocol]) } }); await studio.reloadPackages(); }
    catch (error) { setProblem(message(error)); }
    finally { setChanging(false); }
  }
  async function check() {
    setChecking(true); setProblem("");
    try { setLocalCheck({ report: await studio.doctorPackage(pkg.id), signature }); }
    catch (error) { setProblem(message(error)); }
    finally { setChecking(false); }
  }
  async function runVerify() {
    setVerifying(true); setProblem("");
    try { setLocalVerify({ report: await studio.verifyPackage(pkg.id, verification.liveReadOnly), catalog: verification.catalog }); }
    catch (error) { setProblem(message(error)); }
    finally { setVerifying(false); }
  }

  const enabledCount = protocols.filter(protocol => Boolean(pkg.exposedProtocols[protocol])).length;
  return <article className="package-card surface">
    <header className="package-head">
      <span className={`node-icon ${meta.tone}`}><Icon size={18} /></span>
      <div className="package-name">
        <button className="bare" onClick={() => show("inspect")} title="查看全部能力"><strong>{pkg.name}</strong></button>
        <small className="muted">{meta.label} · {pkg.capabilities.length} 项能力</small>
      </div>
      <PopoverMenu icon={MoreHorizontal} className="icon-button quiet" title="更多操作" items={[
        { id: "inspect", label: "查看能力与证据", icon: Boxes, onSelect: () => show("inspect") },
        { id: "edit", label: "精修 IR / 编排流水线", icon: PencilLine, onSelect: () => show("edit") },
        { id: "doctor", label: "证据体检", icon: Activity, busy: checking, disabled: checkingAll, onSelect: () => void check() },
        { id: "verify", label: "契约预演", icon: ListChecks, busy: verifying, disabled: verification.verifyingAll, onSelect: () => void runVerify() },
        { id: "tools", label: "TOOLS.md 说明", icon: FileCode2, onSelect: () => show("tools") },
        { id: "skill", label: "SKILL.md 预览", icon: FileCode2, onSelect: () => show("skill") },
        { id: "openapi", label: "OpenAPI 规范", icon: FileJson2, onSelect: () => show("openapi") },
        { id: "export", label: "导出免安装工具包", icon: ArrowDownToLine, disabled: !enabledCount, hint: enabledCount ? undefined : "需先开启协议", onSelect: () => show("export") },
      ]} />
    </header>
    {pkg.description && <p className="package-desc muted">{pkg.description}</p>}
    {matches.length > 0 && <div className="match-list">{matches.slice(0, 4).map(cap => <button key={cap.id} className="chip" onClick={() => show("inspect", cap.id)}>{cap.name}</button>)}</div>}
    <div className="proto-chips" role="group" aria-label={`${pkg.name} 协议出口`}>
      {protocols.map(protocol => {
        const on = Boolean(pkg.exposedProtocols[protocol]);
        return <button type="button" key={protocol} className={`proto-chip ${on ? "on" : ""}`} aria-pressed={on} disabled={changing}
          aria-label={`${pkg.name} ${protocol.toUpperCase()} 暴露`} title={on ? "点击关闭" : "点击开启"} onClick={() => void change(protocol)}>
          {on ? <Check size={13} strokeWidth={2.5} /> : <Plus size={13} />}{protocol === "openapi" ? "OpenAPI" : protocol.toUpperCase()}
        </button>;
      })}
    </div>
    {problem && <p className="error" role="alert">{problem}</p>}
    <footer className="package-actions">
      <button className="button primary compact" onClick={() => show("clients")}><Link2 size={14} />接入 Agent</button>
      <button className="button compact" disabled={!pkg.capabilities.length} onClick={() => play(pkg.id, pkg.capabilities[0]?.id)}><FlaskConical size={14} />试运行</button>
      <span className="package-status">
        {report && <HealthBadge status={report.status} />}
        {verified && <span role="status"><VerifyBadge status={verified.status} /></span>}
      </span>
    </footer>
    {report && <DoctorDetails report={report} />}
    {verified && <VerifyDetails report={verified} />}
  </article>;
}

export function useMatrixActions(studio: Studio) {
  const [showHost, setShowHost] = useState(false);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState("");
  const [result, setResult] = useState<{ report: DoctorReport; signatures: Map<string, string> }>();
  const [liveReadOnly, setLiveReadOnly] = useState(false);
  const [verifyingAll, setVerifyingAll] = useState(false);
  const [verified, setVerified] = useState<{ report: VerifyReport; catalog: string }>();
  const catalog = useMemo(() => JSON.stringify(studio.packages), [studio.packages]);
  const enabled = studio.ready && studio.packages.length > 0;
  async function checkAll() {
    if (!enabled || checking) return;
    setChecking(true); setProblem("");
    const signatures = new Map(studio.packages.map(pkg => [pkg.id, JSON.stringify(pkg)]));
    try { setResult({ report: await studio.doctor(), signatures }); }
    catch (error) { setProblem(message(error)); }
    finally { setChecking(false); }
  }
  async function verifyAll() {
    if (!enabled || verifyingAll) return;
    setVerifyingAll(true); setProblem("");
    try { setVerified({ report: await studio.verify(liveReadOnly), catalog }); }
    catch (error) { setProblem(message(error)); }
    finally { setVerifyingAll(false); }
  }
  return { enabled, showHost, setShowHost, checking, problem, result, liveReadOnly, setLiveReadOnly, verifyingAll, verified, catalog, checkAll, verifyAll };
}

export type MatrixActions = ReturnType<typeof useMatrixActions>;

export function PackageMatrixView({ studio, matrix, open, play, goLab, importGit }: { studio: Studio; matrix: MatrixActions; open: (value: PackageDialog) => void; play: (packageId: string, capabilityId?: string) => void; goLab: () => void; importGit: () => void }) {
  const [query, setQuery] = useState("");
  const { enabled, setShowHost, checking, problem, result, liveReadOnly, setLiveReadOnly, verifyingAll, verified, catalog, checkAll, verifyAll } = matrix;
  const currentVerification = verified?.catalog === catalog ? verified.report : undefined;
  const verificationReports = new Map(currentVerification?.packages.map(report => [report.packageId, report]));
  const needle = query.trim().toLowerCase();
  const matches = studio.packages.filter(pkg => !needle || [pkg.id, pkg.name, pkg.description].some(value => value.toLowerCase().includes(needle)) || pkg.capabilities.some(cap => capText(cap).includes(needle)));
  const current = result && result.report.packages.length === studio.packages.length &&
    studio.packages.every(pkg => result.signatures.get(pkg.id) === JSON.stringify(pkg));
  const reports = new Map(result?.report.packages.map(report => [report.packageId,
    { report, signature: result.signatures.get(report.packageId) ?? "" }]));
  return <>
    <PageHead index="02" eyebrow="已连接应用" title="我的连接与协议转换" actions={<>
      <button className="button" disabled={!enabled} onClick={() => setShowHost(true)}><FolderOpen size={16} />批量写入宿主配置</button>
      <button className="button primary" onClick={goLab}><Plus size={17} />连接新应用</button></>} />
    <div className="matrix-toolbar"><label className="search"><Search size={16} /><input aria-label="搜索连接包、能力或证据" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索应用、能力或协议" /></label>
      <span className="muted matrix-count">{needle ? `${matches.length} / ${studio.packages.length}` : studio.packages.length} 个应用</span>
      <span className="matrix-spacer" />
      {current && <span className="row" role="status"><small className="muted">体检</small><HealthBadge status={result.report.status} /></span>}
      {currentVerification && <span className="row" role="status"><small className="muted">契约</small><VerifyBadge status={currentVerification.status} /></span>}
      <PopoverMenu label="批量检查" icon={ListChecks} className="button compact" items={[
        { id: "doctor", label: "全部体检", icon: Activity, hint: "检查能力绑定与证据", busy: checking, disabled: !enabled, onSelect: () => void checkAll() },
        { id: "verify", label: "全部契约预演", icon: ListChecks, hint: liveReadOnly ? "并实跑只读能力" : "不实际执行", busy: verifyingAll, disabled: !enabled, onSelect: () => void verifyAll() },
        { id: "live", label: liveReadOnly ? "实跑只读：已开启" : "实跑只读：已关闭", icon: liveReadOnly ? Check : Play, hint: "预演时是否真实执行只读能力", disabled: verifyingAll, onSelect: () => setLiveReadOnly(!liveReadOnly) },
      ]} /></div>
    {problem && <p className="error matrix-message" role="alert">{problem}</p>}
    {(studio.health?.quarantinedCount ?? 0) > 0 && (
      <p className="warning matrix-message" role="status">
        已自动隔离 {studio.health!.quarantinedCount} 个损坏或冲突的连接包文件，其余连接包不受影响（可运行 ec kernel 查看详情）。
      </p>
    )}
    {matches.length ? <div className="matrix-grid">{matches.map(pkg => <PackageCard key={pkg.id} pkg={pkg} open={open} play={play} studio={studio} query={needle}
      globalCheck={reports.get(pkg.id)} checkingAll={checking} verification={{ catalog, report: verificationReports.get(pkg.id), liveReadOnly, verifyingAll }} />)}</div>
      : <section className="surface blank-panel"><Empty title={needle ? "没有匹配的应用" : studio.ready ? "还没有连接任何应用" : "注册表尚未连接"}>
        {needle ? <button className="button" onClick={() => setQuery("")}>清除搜索</button> : <div className="row wrap"><button className="button primary" onClick={goLab}><Plus size={16} />前往「开始连接」</button><button className="button" disabled={!studio.ready} onClick={importGit}><Terminal size={16} />快速导入 Git CLI</button></div>}
      </Empty></section>}
  </>;
}

function Inspector({ pkg, initial, play }: { pkg: ConnectPackage; initial?: string; play: (packageId: string, capabilityId: string) => void }) {
  const [selectedId, select] = useState(initial ?? pkg.capabilities[0]?.id);
  const [query, search] = useState("");
  const caps = pkg.capabilities.filter(item => capText(item).includes(query.trim().toLowerCase()));
  const cap = caps.find(item => item.id === selectedId) ?? caps[0];
  return <div className="form">
    <div className="row wrap"><Badge tone={sourceMeta[pkg.sourceType].tone}>{sourceMeta[pkg.sourceType].label}</Badge><span className="mono muted">{pkg.id} · v{pkg.version}</span></div>
    {pkg.targetApp?.appPath && <code className="muted break-text">{pkg.targetApp.appPath}</code>}
    <label className="search"><Search size={16} /><input aria-label="筛选能力" placeholder="按能力名称、标识或证据筛选" value={query} onChange={event => search(event.target.value)} /></label>
    {cap ? <><label className="field">能力<select value={cap.id} onChange={event => select(event.target.value)}>{caps.map(item => <option key={item.id} value={item.id}>{item.name} · {item.id}</option>)}</select></label>
      <div className="row wrap"><Badge tone={safetyTone[cap.safetyLevel]}>{safetyLabels[cap.safetyLevel]}</Badge><DriverBadge driver={cap.binding.type} /><button className="button primary" onClick={() => play(pkg.id, cap.id)}><ArrowRight size={16} />前往调试</button></div>
      {cap.description && <p className="muted">{cap.description}</p>}
      <details className="details"><summary>输入 JSON Schema</summary><pre>{json(cap.inputSchema)}</pre></details>
      <h3>证据坐标</h3><EvidenceList evidence={cap.evidence} />
    </> : <Empty title={query ? "没有匹配的能力" : "此连接包尚无可调用能力"} />}
  </div>;
}

function Preview({ kind, id }: { kind: "skill" | "tools" | "openapi"; id: string }) {
  const [content, setContent] = useState<string>();
  const [problem, setProblem] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const isMarkdown = kind === "skill" || kind === "tools";
    const section = kind === "skill" ? "skills" : kind === "tools" ? "tools-manual" : "openapi";
    void api(route(section, id), { text: isMarkdown, signal: controller.signal })
      .then(value => setContent(isMarkdown ? value as string : json(value)))
      .catch(error => { if (!controller.signal.aborted) setProblem(message(error)); });
    return () => controller.abort();
  }, [id, kind]);
  return content !== undefined ? <div className="form"><CopyButton value={content} label="复制原文" /><pre className="code-preview">{content}</pre></div> : <LoadState problem={problem} />;
}

const clients = [
  { id: "antigravity", label: "Antigravity", icon: "antigravity" },
  { id: "claudeDesktop", label: "Claude Desktop", icon: "claude" },
  { id: "cursor", label: "Cursor", icon: "cursor" },
  { id: "zed", label: "Zed", icon: "zed" },
  { id: "cli", label: "CLI", icon: "cli" },
  { id: "openapi", label: "OpenAPI", icon: "openapi" },
] as const;
function Configs({ id }: { id: string }) {
  const [configs, setConfigs] = useState<ClientConfigs>();
  const [selected, select] = useState<(typeof clients)[number]["id"]>("antigravity");
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [problem, setProblem] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api<ClientConfigs>(route("client-configs", id), { signal: controller.signal }).then(setConfigs)
      .catch(error => { if (!controller.signal.aborted) setProblem(message(error)); });
    return () => controller.abort();
  }, [id]);
  if (!configs) return <LoadState problem={problem} />;
  const value = selected === "zed" || selected === "cli" || selected === "openapi" ? configs[selected] : configs[selected][transport];
  const isMcp = selected === "antigravity" || selected === "claudeDesktop" || selected === "cursor";
  const output = !value ? undefined : selected === "cli" ? [configs.cli.list, ...configs.cli.calls.map(call => call.dryRun)].join("\n") : json(value);
  return <div className="form">
    <div className="segments" aria-label="客户端">{clients.map(client => <button className={selected === client.id ? "selected" : ""} aria-pressed={selected === client.id} key={client.id} onClick={() => select(client.id)}><img className="agent-icon" src={`/agents/${client.icon}.svg`} width={16} height={16} alt="" />{client.label}</button>)}</div>
    {isMcp && <div className="segments" aria-label="MCP 传输方式">{(["stdio", "http"] as const).map(item => <button className={item === transport ? "selected" : ""} aria-pressed={item === transport} key={item} onClick={() => setTransport(item)}>{item === "http" ? "HTTP" : "stdio"}</button>)}</div>}
    {output ? <><CopyButton key={`${selected}:${transport}`} value={output} label="复制接入配置" /><pre>{output}</pre></> : <p className="warning">
      {selected === "openapi" ? "请先启用此连接包的 OPENAPI 暴露。" : selected === "zed" ? "请先启用此连接包的 ACP 暴露。" : "请先启用此连接包的 MCP 暴露。"}</p>}
    {selected === "openapi" && configs.openapi?.start && <><pre>{configs.openapi.start}</pre><CopyButton value={configs.openapi.start} label="复制启动命令" /></>}
    {isMcp && transport === "http" && configs.http?.start && <><p className="muted">先启动此连接包的专用 MCP HTTP 服务。</p><pre>{configs.http.start}</pre><CopyButton value={configs.http.start} label="复制启动命令" /></>}
    {selected === "claudeDesktop" && transport === "http" && output && <p className="muted">配置通过本机 stdio 桥接回环 HTTP 端点，不适用于 Claude 云端连接器。</p>}
  </div>;
}

function Export({ pkg }: { pkg: ConnectPackage }) {
  const [path, setPath] = useState("");
  const [target, setTarget] = useState<ExportRequest["target"]>("all");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [done, setDone] = useState<ExportResult>();
  const enabled = protocols.filter(protocol => Boolean(pkg.exposedProtocols[protocol]));
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setDone(undefined); setProblem("");
    try { setDone(await api<ExportResult>("export", { method: "POST", body: { packageId: pkg.id, outDir: path.trim(), target } satisfies ExportRequest })); }
    catch (error) { setProblem(message(error)); }
    finally { setBusy(false); }
  }
  return <form className="form" onSubmit={event => void submit(event)}>
    <label className="field">导出协议<select value={target} onChange={event => setTarget(event.target.value as ExportRequest["target"])}><option value="all">全部已启用协议</option>{enabled.map(protocol => <option value={protocol} key={protocol}>{protocol.toUpperCase()}</option>)}</select></label>
    <label className="field">新目录或空目录的路径<input value={path} onChange={event => setPath(event.target.value)} placeholder="/本机路径/连接包" required /></label>
    <div className="row wrap">{window.ecDesktop && <button type="button" className="button" onClick={async () => {
      try { const selected = await window.ecDesktop?.pickExportDirectory(); if (selected) setPath(selected); }
      catch (error) { setProblem(message(error)); }
    }}><FolderOpen size={16} />选择目录</button>}<button className="button primary" disabled={busy || !path.trim() || !enabled.length}><ArrowDownToLine size={16} />{busy ? "正在导出" : "导出独立代码包"}</button></div>
    {problem && <p className="error" role="alert">{problem}</p>}
    {done && <><div className="row wrap"><Badge tone="mint">已导出 {done.files.length} 个文件</Badge>{window.ecDesktop && <button type="button" className="button" onClick={() => void window.ecDesktop?.revealInFinder(done.outDir).catch(error => setProblem(message(error)))}><FolderOpen size={16} />在访达中显示</button>}</div><pre>{done.outDir}{"\n\n"}{done.files.join("\n")}</pre></>}
  </form>;
}

function LoadState({ problem }: { problem: string }) {
  return problem ? <p className="error" role="alert">{problem}</p> : <p className="row muted"><LoaderCircle className="spin" size={16} />正在读取…</p>;
}

export function PackageOverlay({ pkg, allPackages, state, close, play, save }: { pkg: ConnectPackage; allPackages: readonly ConnectPackage[]; state: PackageDialog; close: () => void;
  play: (packageId: string, capabilityId: string) => void; save: Studio["savePackage"] }) {
  if (state.kind === "edit") return <IrEditor pkg={pkg} allPackages={allPackages} save={save} close={close} />;
  const headings = {
    inspect: pkg.name,
    tools: "TOOLS.md 协议脚本与 AI 调用说明",
    skill: "SKILL.md 预览",
    openapi: "OpenAPI 3.1 预览",
    clients: "客户端接入配置",
    export: "导出零安装协议脚本与工具包",
  };
  return <DialogSurface title={headings[state.kind]} close={close} drawer={state.kind === "inspect"}>
    {state.kind === "inspect" && <Inspector pkg={pkg} initial={state.capabilityId} play={play} />}
    {(state.kind === "skill" || state.kind === "tools" || state.kind === "openapi") && <Preview kind={state.kind} id={pkg.id} />}
    {state.kind === "clients" && <Configs id={pkg.id} />}
    {state.kind === "export" && <Export pkg={pkg} />}
  </DialogSurface>;
}
