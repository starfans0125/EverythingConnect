import { useEffect, useMemo, useState } from "react";
import { Activity, ArrowRight, Boxes, Check, FlaskConical, FolderOpen, ListChecks, LoaderCircle, PencilLine, Plus, Search, Terminal } from "lucide-react";
import type { ClientConfigs, DoctorReport, PackageVerificationReport, VerifyReport } from "@everything-connect/daemon";
import type { PackageHealthReport } from "@everything-connect/deconstructor";
import type { Capability, ConnectPackage } from "@everything-connect/ir";
import { api, json, message, route } from "./api.js";
import { DoctorDetails, IrEditor, VerifyDetails } from "./Phase3PackageTools.js";
import { ToolkitImport, ToolkitTransfer } from "./ToolkitTransfer.js";
import { ToolkitInstallations } from "./ToolkitInstallations.js";
import type { Studio } from "./useStudio.js";
import { Badge, CopyButton, DialogSurface, DriverBadge, Empty, EvidenceList, HealthBadge, PageHead, PopoverMenu, protocols, safetyLabels, safetyTone, sourceMeta, Tabs, VerifyBadge } from "./ui.js";

export type PackageDialog = { packageId: string; kind: "inspect" | "skill" | "tools" | "openapi" | "clients" | "export" | "edit"; capabilityId?: string };
export type DetailSection = "capabilities" | "clients" | "docs" | "checks" | "export";
export type PackageFocus = { packageId: string; section?: DetailSection; capabilityId?: string; nonce: number };

const capText = (cap: Capability) => [cap.id, cap.name, cap.description, ...cap.evidence.flatMap(item => [item.source, item.locator])].join(" ").toLowerCase();
type Checked = { report: PackageHealthReport; signature: string };
type VerifiedEntry = { report: PackageVerificationReport; catalog: string };

function ProtocolChips({ pkg, studio }: { pkg: ConnectPackage; studio: Studio }) {
  const [changing, setChanging] = useState(false);
  const [problem, setProblem] = useState("");

  async function change(protocol: typeof protocols[number]) {
    setChanging(true); setProblem("");
    try { await studio.toggleProtocol(pkg, protocol); }
    catch (error) { setProblem(message(error)); }
    finally { setChanging(false); }
  }

  return <>
    <div className="proto-chips" role="group" aria-label={`${pkg.name} 协议出口`}>
      {protocols.map(protocol => {
        const on = Boolean(pkg.exposedProtocols[protocol]);
        return <button type="button" key={protocol} className={`proto-chip ${on ? "on" : ""}`} aria-pressed={on} disabled={changing || !studio.ready}
          aria-label={`${pkg.name} ${protocol.toUpperCase()} 暴露`} title={on ? "点击关闭" : "点击开启"} onClick={() => void change(protocol)}>
          {on ? <Check size={13} strokeWidth={2.5} /> : <Plus size={13} />}{protocol === "openapi" ? "OpenAPI" : protocol.toUpperCase()}
        </button>;
      })}
    </div>
    {problem && <p className="error" role="alert">{problem}</p>}
  </>;
}

function PackageRow({ pkg, selected, studio, query, report, verified, onSelect, onSelectCap }: {
  pkg: ConnectPackage;
  selected: boolean;
  studio: Studio;
  query: string;
  report?: PackageHealthReport;
  verified?: PackageVerificationReport;
  onSelect: () => void;
  onSelectCap: (capabilityId: string) => void;
}) {
  const meta = sourceMeta[pkg.sourceType];
  const Icon = meta.icon;
  const matches = query ? pkg.capabilities.filter(cap => capText(cap).includes(query)) : [];

  return <article className="package-row" data-selected={selected ? "true" : undefined}>
    <button type="button" className="package-row-main bare" aria-current={selected ? "true" : undefined} onClick={onSelect}>
      <span className={`node-icon ${meta.tone}`}><Icon size={18} /></span>
      <div className="package-name">
        <strong>{pkg.name}</strong>
        <small className="muted">{meta.label} · {pkg.capabilities.length} 项能力</small>
      </div>
      {(report || verified) && (
        <span className="package-status">
          {report && <HealthBadge status={report.status} />}
          {verified && <span role="status"><VerifyBadge status={verified.status} /></span>}
        </span>
      )}
    </button>
    <ProtocolChips pkg={pkg} studio={studio} />
    {matches.length > 0 && (
      <div className="match-list">
        {matches.slice(0, 4).map(cap => (
          <button type="button" key={cap.id} className="chip" onClick={() => onSelectCap(cap.id)}>{cap.name}</button>
        ))}
      </div>
    )}
  </article>;
}

function CapabilityExplorer({ pkg, initial, play }: {
  pkg: ConnectPackage;
  initial?: string;
  play: (packageId: string, capabilityId: string) => void;
}) {
  const [selectedId, setSelectedId] = useState(initial ?? pkg.capabilities[0]?.id);
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (initial) setSelectedId(initial);
  }, [initial]);

  const needle = query.trim().toLowerCase();
  const caps = pkg.capabilities.filter(item => !needle || capText(item).includes(needle));
  const cap = caps.find(item => item.id === selectedId) ?? caps[0];

  if (!pkg.capabilities.length) {
    return <Empty title="此连接包尚无可调用能力" />;
  }

  return <div className="cap-explorer">
    <div className="cap-list-col">
      <label className="search">
        <Search size={15} />
        <input aria-label="筛选能力" placeholder="筛选能力名称或标识" value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <div className="cap-list" role="listbox" aria-label="能力列表">
        {caps.length ? caps.map(item => {
          const active = item.id === cap?.id;
          return <button type="button" key={item.id} role="option" aria-selected={active} className={`cap-item ${active ? "current" : ""}`} onClick={() => setSelectedId(item.id)}>
            <i className={`safety-dot ${safetyTone[item.safetyLevel]}`} aria-hidden="true" />
            <span className="cap-item-copy">
              <strong>{item.name}</strong>
              <small className="mono">{item.id}</small>
            </span>
          </button>;
        }) : <p className="muted cap-empty">没有匹配的能力。</p>}
      </div>
    </div>
    <div className="cap-detail-col">
      {cap ? <div className="form">
        <div className="row spread wrap">
          <div className="row wrap">
            <Badge tone={safetyTone[cap.safetyLevel]}>{safetyLabels[cap.safetyLevel]}</Badge>
            <DriverBadge driver={cap.binding.type} />
            <code className="muted">{cap.id}</code>
          </div>
          <button type="button" className="button primary compact" onClick={() => play(pkg.id, cap.id)}>
            <ArrowRight size={15} />前往调试
          </button>
        </div>
        {cap.description && <p className="muted">{cap.description}</p>}
        <details className="details"><summary>输入 JSON Schema</summary><pre>{json(cap.inputSchema)}</pre></details>
        <div className="form">
          <h3>证据坐标</h3>
          <EvidenceList evidence={cap.evidence} />
        </div>
      </div> : <Empty title="没有匹配的能力" />}
    </div>
  </div>;
}

function PackageDetail({ pkg, studio, section, setSection, capabilityId, report, verified, busy, checkError, liveReadOnly, verifyingAll, checkingAll, onCheck, onVerify, play, edit }: {
  pkg: ConnectPackage;
  studio: Studio;
  section: DetailSection;
  setSection: (section: DetailSection) => void;
  capabilityId?: string;
  report?: PackageHealthReport;
  verified?: PackageVerificationReport;
  busy?: "check" | "verify";
  checkError?: string;
  liveReadOnly: boolean;
  verifyingAll: boolean;
  checkingAll: boolean;
  onCheck: () => void;
  onVerify: () => void;
  play: (packageId: string, capabilityId?: string) => void;
  edit: (packageId: string) => void;
}) {
  const meta = sourceMeta[pkg.sourceType];
  const Icon = meta.icon;
  const [docKind, setDocKind] = useState<"tools" | "skill" | "openapi">("tools");
  const enabledCount = protocols.filter(protocol => Boolean(pkg.exposedProtocols[protocol])).length;

  return <section className="package-detail surface" aria-label={`${pkg.name} 详情`}>
    <header className="package-detail-head">
      <div className="package-detail-title">
        <span className={`node-icon ${meta.tone}`}><Icon size={20} /></span>
        <div className="package-detail-meta">
          <div className="row wrap">
            <h2>{pkg.name}</h2>
            <Badge tone={meta.tone}>{meta.label}</Badge>
            {report && <HealthBadge status={report.status} />}
            {verified && <VerifyBadge status={verified.status} />}
          </div>
          <small className="mono muted">{pkg.id} · v{pkg.version} · {pkg.capabilities.length} 项能力</small>
        </div>
        <div className="package-detail-actions">
          <button type="button" className="button primary compact" disabled={!pkg.capabilities.length} onClick={() => play(pkg.id, pkg.capabilities[0]?.id)}>
            <FlaskConical size={14} />试运行
          </button>
          <button type="button" className="button compact" onClick={() => edit(pkg.id)}>
            <PencilLine size={14} />精修 IR / 编排流水线
          </button>
        </div>
      </div>
      {pkg.description && <p className="muted">{pkg.description}</p>}
      {pkg.targetApp?.appPath && <code className="muted break-text">{pkg.targetApp.appPath}</code>}
      <ProtocolChips pkg={pkg} studio={studio} />
    </header>

    <div className="package-detail-body">
      <Tabs
        label="连接包详情"
        value={section}
        onChange={setSection}
        items={[
          { id: "capabilities", label: "能力与证据", count: pkg.capabilities.length },
          { id: "clients", label: "接入 Agent" },
          { id: "docs", label: "文档" },
          { id: "checks", label: "体检与预演" },
          { id: "export", label: "导出" },
        ]}
      />

      {section === "capabilities" && <CapabilityExplorer pkg={pkg} initial={capabilityId} play={play} />}
      {section === "clients" && <Configs id={pkg.id} />}
      {section === "docs" && <div className="form">
        <div className="segments" role="group" aria-label="文档类型">
          <button type="button" className={docKind === "tools" ? "selected" : ""} aria-pressed={docKind === "tools"} onClick={() => setDocKind("tools")}>TOOLS.md</button>
          <button type="button" className={docKind === "skill" ? "selected" : ""} aria-pressed={docKind === "skill"} onClick={() => setDocKind("skill")}>SKILL.md</button>
          <button type="button" className={docKind === "openapi" ? "selected" : ""} aria-pressed={docKind === "openapi"} onClick={() => setDocKind("openapi")}>OpenAPI</button>
        </div>
        <Preview key={docKind} kind={docKind} id={pkg.id} />
      </div>}
      {section === "checks" && <div className="form">
        <div className="row wrap">
          <button type="button" className="button" disabled={busy === "check" || checkingAll || !studio.ready} onClick={onCheck}>
            {busy === "check" ? <LoaderCircle size={15} className="spin" /> : <Activity size={15} />}
            证据体检
          </button>
          <button type="button" className="button" disabled={busy === "verify" || verifyingAll || !studio.ready} onClick={onVerify}>
            {busy === "verify" ? <LoaderCircle size={15} className="spin" /> : <ListChecks size={15} />}
            契约预演{liveReadOnly ? "（含实跑只读）" : ""}
          </button>
        </div>
        {checkError && <p className="error" role="alert">{checkError}</p>}
        {report && <DoctorDetails report={report} />}
        {verified && <VerifyDetails report={verified} />}
        {!report && !verified && !checkError && <p className="muted">点击上方按钮运行此连接包的证据体检或契约预演。</p>}
      </div>}
      {section === "export" && (
        enabledCount > 0 ? <ToolkitTransfer pkg={pkg} /> : <p className="warning">需先开启协议（CLI / MCP / ACP / OpenAPI 中至少一项）才能导出免安装工具包。</p>
      )}
    </div>
  </section>;
}

export function useMatrixActions(studio: Studio) {
  const [showHost, setShowHost] = useState(false);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState("");
  const [result, setResult] = useState<{ report: DoctorReport; signatures: Map<string, string> }>();
  const [liveReadOnly, setLiveReadOnly] = useState(false);
  const [verifyingAll, setVerifyingAll] = useState(false);
  const [verified, setVerified] = useState<{ report: VerifyReport; catalog: string }>();
  const catalog = useMemo(() => studio.catalogRevision ?? JSON.stringify(studio.packages), [studio.catalogRevision, studio.packages]);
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

export function PackageMatrixView({ studio, matrix, edit, play, goLab, importGit, focus }: {
  studio: Studio;
  matrix: MatrixActions;
  edit: (packageId: string) => void;
  play: (packageId: string, capabilityId?: string) => void;
  goLab: () => void;
  importGit: () => void;
  focus?: PackageFocus;
}) {
  const [toolkitDialog, setToolkitDialog] = useState<{ view: "recover" | "import" | "installations"; installationId?: string }>();
  const [selectedId, setSelectedId] = useState<string>();
  const [section, setSection] = useState<DetailSection>("capabilities");
  const [focusedCapId, setFocusedCapId] = useState<string>();
  const [localChecks, setLocalChecks] = useState<Map<string, Checked>>(() => new Map());
  const [localVerifies, setLocalVerifies] = useState<Map<string, VerifiedEntry>>(() => new Map());
  const [busyMap, setBusyMap] = useState<Map<string, "check" | "verify">>(() => new Map());
  const [checkErrors, setCheckErrors] = useState<Map<string, string>>(() => new Map());

  const unavailable = studio.health?.registryObservation?.state === "unavailable";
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

  useEffect(() => {
    if (!focus) return;
    setSelectedId(focus.packageId);
    setSection(focus.section ?? "capabilities");
    setFocusedCapId(focus.capabilityId);
    setQuery("");
  }, [focus?.nonce]);

  const selectedPkg = matches.find(pkg => pkg.id === selectedId) ?? matches[0];

  function latestReport(pkg: ConnectPackage): PackageHealthReport | undefined {
    const signature = JSON.stringify(pkg);
    return [localChecks.get(pkg.id), reports.get(pkg.id)]
      .filter((item): item is Checked => item?.signature === signature)
      .sort((a, b) => b.report.checkedAt.localeCompare(a.report.checkedAt))[0]?.report;
  }

  function latestVerify(pkg: ConnectPackage): PackageVerificationReport | undefined {
    const local = localVerifies.get(pkg.id);
    return [local?.catalog === catalog ? local.report : undefined, verificationReports.get(pkg.id)]
      .filter((item): item is PackageVerificationReport => item !== undefined)
      .sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt))[0];
  }

  async function runCheck(pkg: ConnectPackage) {
    const signature = JSON.stringify(pkg);
    setBusyMap(prev => new Map(prev).set(pkg.id, "check"));
    setCheckErrors(prev => { const next = new Map(prev); next.delete(pkg.id); return next; });
    try {
      const report = await studio.doctorPackage(pkg.id);
      setLocalChecks(prev => new Map(prev).set(pkg.id, { report, signature }));
    } catch (error) {
      setCheckErrors(prev => new Map(prev).set(pkg.id, message(error)));
    } finally {
      setBusyMap(prev => { const next = new Map(prev); next.delete(pkg.id); return next; });
    }
  }

  async function runVerify(pkg: ConnectPackage) {
    setBusyMap(prev => new Map(prev).set(pkg.id, "verify"));
    setCheckErrors(prev => { const next = new Map(prev); next.delete(pkg.id); return next; });
    try {
      const report = await studio.verifyPackage(pkg.id, liveReadOnly);
      setLocalVerifies(prev => new Map(prev).set(pkg.id, { report, catalog }));
    } catch (error) {
      setCheckErrors(prev => new Map(prev).set(pkg.id, message(error)));
    } finally {
      setBusyMap(prev => { const next = new Map(prev); next.delete(pkg.id); return next; });
    }
  }

  return <>
    <PageHead eyebrow="连接" title="我的连接" actions={<>
      <button className="button" disabled={!enabled} onClick={() => setShowHost(true)}><FolderOpen size={16} />批量写入宿主配置</button>
      <PopoverMenu label="工具包" icon={Boxes} className="button" items={[
        { id: "import", label: "导入工具包", hint: "从本机工具包目录导入", disabled: !studio.ready || unavailable, onSelect: () => setToolkitDialog({ view: "import" }) },
        { id: "recover", label: "恢复工具包", hint: "从备份或导出包恢复", disabled: !studio.health?.ok, onSelect: () => setToolkitDialog({ view: "recover" }) },
        { id: "installations", label: "工具包安装记录", hint: "校验成员、升级或回退", disabled: !studio.health?.ok, onSelect: () => setToolkitDialog({ view: "installations" }) },
      ]} />
      <PopoverMenu label="批量检查" icon={ListChecks} className="button" items={[
        { id: "doctor", label: "全部体检", icon: Activity, hint: "检查能力绑定与证据", busy: checking, disabled: !enabled, onSelect: () => void checkAll() },
        { id: "verify", label: "全部契约预演", icon: ListChecks, hint: liveReadOnly ? "并实跑只读能力" : "不实际执行", busy: verifyingAll, disabled: !enabled, onSelect: () => void verifyAll() },
        { id: "live", label: liveReadOnly ? "实跑只读：已开启" : "实跑只读：已关闭", icon: liveReadOnly ? Check : ArrowRight, hint: "预演时是否真实执行只读能力", disabled: verifyingAll, onSelect: () => setLiveReadOnly(!liveReadOnly) },
      ]} />
      <button className="button primary" onClick={goLab}><Plus size={17} />连接新应用</button>
    </>} />

    {problem && <p className="error matrix-message" role="alert">{problem}</p>}
    {(studio.health?.quarantinedCount ?? 0) > 0 && (
      <p className="warning matrix-message" role="status">
        已自动隔离 {studio.health!.quarantinedCount} 个损坏或冲突的连接包文件，其余连接包不受影响（可运行 ec kernel 查看详情）。
      </p>
    )}

    {matches.length && selectedPkg ? (
      <div className="packages-layout">
        <aside className="packages-list surface" aria-label="已连接应用列表">
          <div className="packages-list-head">
            <label className="search">
              <Search size={16} />
              <input aria-label="搜索连接包、能力或证据" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索应用、能力或协议" />
            </label>
            <div className="row spread wrap">
              <span className="muted matrix-count">{unavailable ? "等待读取注册表" : (needle ? `${matches.length} / ${studio.packages.length}` : studio.packages.length) + " 个应用"}</span>
              <div className="row wrap">
                {current && <HealthBadge status={result.report.status} />}
                {currentVerification && <VerifyBadge status={currentVerification.status} />}
              </div>
            </div>
          </div>
          <div className="packages-rows">
            {matches.map(pkg => (
              <PackageRow
                key={pkg.id}
                pkg={pkg}
                selected={pkg.id === selectedPkg.id}
                studio={studio}
                query={needle}
                report={latestReport(pkg)}
                verified={latestVerify(pkg)}
                onSelect={() => { setSelectedId(pkg.id); setFocusedCapId(undefined); }}
                onSelectCap={capId => { setSelectedId(pkg.id); setSection("capabilities"); setFocusedCapId(capId); }}
              />
            ))}
          </div>
        </aside>

        <PackageDetail
          key={selectedPkg.id}
          pkg={selectedPkg}
          studio={studio}
          section={section}
          setSection={setSection}
          capabilityId={selectedPkg.id === selectedId ? focusedCapId : undefined}
          report={latestReport(selectedPkg)}
          verified={latestVerify(selectedPkg)}
          busy={busyMap.get(selectedPkg.id)}
          checkError={checkErrors.get(selectedPkg.id)}
          liveReadOnly={liveReadOnly}
          verifyingAll={verifyingAll}
          checkingAll={checking}
          onCheck={() => void runCheck(selectedPkg)}
          onVerify={() => void runVerify(selectedPkg)}
          play={play}
          edit={edit}
        />
      </div>
    ) : (
      <section className="surface blank-panel">
        <Empty title={unavailable ? "等待读取连接包" : needle ? "没有匹配的应用" : studio.ready ? "还没有连接任何应用" : "注册表尚未连接"}>
          {unavailable ? <span className="muted">守护进程正在重试。</span> : needle ? (
            <div className="row wrap">
              <input className="compact-input" style={{ maxWidth: 260 }} aria-label="调整搜索关键词" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索应用、能力或协议" />
              <button className="button" onClick={() => setQuery("")}>清除搜索</button>
            </div>
          ) : (
            <div className="row wrap">
              <button className="button primary" onClick={goLab}><Plus size={16} />前往「开始连接」</button>
              <button className="button" disabled={!studio.ready} onClick={importGit}><Terminal size={16} />快速导入 Git CLI</button>
            </div>
          )}
        </Empty>
      </section>
    )}

    {toolkitDialog && <DialogSurface title={{ import: "导入工具包", recover: "恢复工具包", installations: "工具包安装记录" }[toolkitDialog.view]} close={() => setToolkitDialog(undefined)}>
      {toolkitDialog.view === "installations" ? <ToolkitInstallations initialId={toolkitDialog.installationId} updated={studio.reloadPackages} /> :
        toolkitDialog.view === "import" ? <ToolkitImport installed={studio.reloadPackages} showInstallation={installationId => setToolkitDialog({ view: "installations", installationId })} /> : <ToolkitTransfer />}
    </DialogSurface>}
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
    {state.kind === "export" && <ToolkitTransfer pkg={pkg} />}
  </DialogSurface>;
}
