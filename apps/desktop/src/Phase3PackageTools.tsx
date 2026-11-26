import { useEffect, useState, type FormEvent } from "react";
import { Check, FileCode2, FolderOpen, ListChecks, LoaderCircle, Plus, Save, TriangleAlert, Workflow, X } from "lucide-react";
import type { HostLinksRequest, PackageVerificationReport } from "@everything-connect/daemon";
import type { BinaryData, PackageHealthReport } from "@everything-connect/deconstructor";
import type { Binding, Capability, ConnectPackage, SafetyLevel } from "@everything-connect/ir";
import type { HostProjectLinkPlan, HostProjectLinkResult, HostProjectTarget } from "@everything-connect/transpilers";
import { api, ApiError, applyHostLinks, json, jsonDigest, message, planHostLinks, route } from "./api.js";
import { Badge, CopyButton, DialogSurface, HealthBadge, VerifyBadge, time } from "./ui.js";

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const emptySchema = { type: "object", properties: {} };
const safetyRank: Record<SafetyLevel, number> = { "read-only": 0, mutating: 1, destructive: 2 };

export function DoctorDetails({ report }: { report: PackageHealthReport }) {
  return <details className="details phase3-details">
    <summary>体检详情 · {report.capabilities.length} 项能力</summary>
    <div className="row wrap doctor-totals"><HealthBadge status={report.status} /><span className="muted">
      {report.summary.healthy} 健康 / {report.summary.degraded} 降级 / {report.summary.broken} 失效
    </span><time dateTime={report.checkedAt}>{time(report.checkedAt)}</time></div>
    {report.capabilities.map(cap => <details className="details doctor-capability" key={cap.capabilityId}>
      <summary><code>{cap.capabilityId}</code> <HealthBadge status={cap.status} /></summary>
      {cap.checks.length ? <ul className="evidence-list">{cap.checks.map((check, index) => <li key={index}>
        <div className="row break-text">{check.ok ? <Check size={14} className="check-ok" /> : <TriangleAlert size={14} className="check-warning" />}<code>{check.target}</code></div>
        <p className="muted">{check.message}</p>
      </li>)}</ul> : <p className="muted">未发现异常。</p>}
    </details>)}
  </details>;
}

export function VerifyDetails({ report }: { report: PackageVerificationReport }) {
  const stages = { synthesis: "输入生成", "dry-run": "预演", "live-read-only": "实跑只读" };
  const labels = { verified: "验证通过", skipped: "跳过", failed: "失败" };
  const tones = { verified: "mint", skipped: "amber", failed: "red" };
  return <details className="details phase3-details">
    <summary>契约验证详情 · {report.capabilities.length} 项能力</summary>
    <div className="row wrap doctor-totals"><VerifyBadge status={report.status} />
      <span className="muted">{stages[report.mode]} · {report.summary.verified} 验证通过 / {report.summary.skipped} 跳过 / {report.summary.failed} 失败</span>
      <time dateTime={report.verifiedAt}>{time(report.verifiedAt)}</time></div>
    {report.capabilities.map(cap => <details className="details doctor-capability" key={cap.capabilityId}>
      <summary><code>{cap.capabilityId}</code> <Badge tone={tones[cap.status]}>{labels[cap.status]}</Badge> <span className="muted">{stages[cap.stage]}</span></summary>
      {cap.sampleInput !== undefined && <><p className="muted">示例输入</p><pre>{json(cap.sampleInput)}</pre></>}
      {cap.preview !== undefined && <><p className="muted">预演输出</p><pre>{json(cap.preview)}</pre></>}
      {cap.error && <p className={cap.status === "failed" ? "error" : "warning"}>{cap.error}</p>}
    </details>)}
  </details>;
}

type Format = "json" | "yaml";
type PipelineTarget = Pick<Capability, "id" | "name" | "safetyLevel">;
function sourceCapabilities(value: unknown): PipelineTarget[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.capabilities)) return;
  const caps: PipelineTarget[] = [];
  for (const cap of value.capabilities as unknown[]) {
    if (!isRecord(cap) || typeof cap.id !== "string" || typeof cap.name !== "string" ||
      typeof cap.safetyLevel !== "string" || !Object.hasOwn(safetyRank, cap.safetyLevel)) return;
    caps.push({ id: cap.id, name: cap.name, safetyLevel: cap.safetyLevel as SafetyLevel });
  }
  return caps;
}

type DraftStep = { key: number; packageId: string; capabilityId: string; args: string; when: string };
function PipelineComposer({ packageId, targets, allPackages, insert, close }: {
  packageId: string; targets: PipelineTarget[]; allPackages: readonly ConnectPackage[];
  insert: (cap: Capability) => void; close: () => void;
}) {
  const [id, setId] = useState("pipeline");
  const [name, setName] = useState("组合流水线");
  const [steps, setSteps] = useState<DraftStep[]>(() => [0, 1].map(key =>
    ({ key, packageId, capabilityId: targets[key]?.id ?? targets[0]?.id ?? "", args: "", when: "" })));
  const [projection, setProjection] = useState("");
  const [nextKey, setNextKey] = useState(2);
  const [error, setError] = useState("");
  const external = allPackages.filter(pkg => pkg.id !== packageId);
  const capabilitiesFor = (id: string) => id === packageId ? targets : external.find(pkg => pkg.id === id)?.capabilities ?? [];
  const selected = steps.map(step => capabilitiesFor(step.packageId).find(cap => cap.id === step.capabilityId));
  const safetyLevel = selected.reduce<SafetyLevel>((level, cap) =>
    cap && safetyRank[cap.safetyLevel] > safetyRank[level] ? cap.safetyLevel : level, "read-only");
  const validSteps = selected.every(Boolean);
  function stage(event: FormEvent) {
    event.preventDefault();
    try {
      if (!/^[A-Za-z0-9_.-]+$/.test(id.trim()) || !name.trim()) throw new Error("请填写有效的能力标识和名称。");
      if (targets.some(cap => cap.id === id.trim())) throw new Error("能力标识已存在。");
      if (!validSteps) throw new Error("请为每一步选择可用的能力。");
      let outputTemplate: Binding<"pipeline">["outputTemplate"];
      if (projection.trim()) {
        try { outputTemplate = JSON.parse(projection); }
        catch { throw new Error("输出投影模板不是有效的 JSON。"); }
      }
      const binding: Binding<"pipeline"> = { type: "pipeline", ...(outputTemplate === undefined ? {} : { outputTemplate }), steps: steps.map((step, index) => {
        const { capabilityId, args } = step;
        let template: unknown;
        if (args.trim()) {
          try { template = JSON.parse(args); } catch { throw new Error(`第 ${index + 1} 步的参数不是有效的 JSON。`); }
          if (!isRecord(template)) throw new Error(`第 ${index + 1} 步的参数必须是 JSON 对象。`);
        }
        let when: Binding<"pipeline">["steps"][number]["when"];
        if (step.when.trim()) {
          let condition: unknown;
          try { condition = JSON.parse(step.when); }
          catch { throw new Error(`第 ${index + 1} 步的条件守卫不是有效的 JSON。`); }
          if (!isRecord(condition) || typeof condition.path !== "string" || !condition.path.trim()) {
            throw new Error(`第 ${index + 1} 步的条件守卫必须是含 path 的 JSON 对象。`);
          }
          when = condition as typeof when;
        }
        return { id: "step" + (index + 1), capabilityId, ...(when && { when }), ...(step.packageId !== packageId && { packageId: step.packageId }),
          ...(isRecord(template) && { argsTemplate: template as Binding<"pipeline">["steps"][number]["argsTemplate"] }) };
      }) };
      insert({ id: id.trim(), name: name.trim(), description: "", safetyLevel, evidence: [], inputSchema: emptySchema, binding });
    } catch (error) { setError(message(error)); }
  }
  function changeStep(key: number, patch: Partial<DraftStep>) {
    setSteps(items => items.map(item => item.key === key ? { ...item, ...patch } : item));
    setError("");
  }
  return <form className="form phase3-composer" onSubmit={stage}>
    <div className="row spread wrap"><h3 className="section-title"><Workflow size={16} />新建流水线</h3><button className="icon-button" type="button" aria-label="取消添加流水线" title="取消" onClick={close}><X size={16} /></button></div>
    <div className="form form-pair"><label className="field">能力标识<input value={id} onChange={event => setId(event.target.value)} required /></label>
      <label className="field">能力名称<input value={name} onChange={event => setName(event.target.value)} required /></label></div>
    <ol className="phase3-steps">{steps.map((step, index) => <li key={step.key}>
      <div className="row spread"><span>第 {index + 1} 步</span><button className="icon-button" type="button" title="移除步骤" aria-label={`移除第 ${index + 1} 步`} disabled={steps.length < 2}
        onClick={() => { setSteps(items => items.filter(item => item.key !== step.key)); setError(""); }}><X size={15} /></button></div>
      <div className="form form-pair">
        <label className="field">连接包<select value={step.packageId} onChange={event => {
          const id = event.target.value;
          changeStep(step.key, { packageId: id, capabilityId: capabilitiesFor(id)[0]?.id ?? "" });
        }}>
          <option value={packageId}>当前包 ({packageId})</option>
          {!allPackages.some(pkg => pkg.id === step.packageId) && step.packageId !== packageId &&
            <option value={step.packageId} disabled>{step.packageId}（已移除）</option>}
          {external.map(pkg => <option key={pkg.id} value={pkg.id}>{pkg.name} · {pkg.id}</option>)}
        </select></label>
        <label className="field">能力<select value={selected[index]?.id ?? ""} required onChange={event => changeStep(step.key, { capabilityId: event.target.value })}>
          {!selected[index] && <option value="" disabled>{capabilitiesFor(step.packageId).length ? "选择能力" : "无可用能力"}</option>}
          {capabilitiesFor(step.packageId).map(cap => <option key={cap.id} value={cap.id}>{cap.name} · {cap.id}</option>)}
        </select></label>
      </div>
      <label className="field">参数模板（JSON，可选）<textarea rows={2} className="mono" value={step.args} onChange={event => changeStep(step.key, { args: event.target.value })} spellCheck={false} /></label>
      <label className="field">条件守卫 when（JSON，可选）<textarea rows={2} className="mono" value={step.when} onChange={event => changeStep(step.key, { when: event.target.value })} spellCheck={false} /></label>
    </li>)}</ol>
    <label className="field">输出投影模板（JSON，可选）<textarea rows={2} className="mono" value={projection} onChange={event => { setProjection(event.target.value); setError(""); }} spellCheck={false} /></label>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="row wrap"><button className="button" type="button" disabled={steps.length >= 16} onClick={() => {
      setSteps([...steps, { key: nextKey, packageId, capabilityId: targets[0]?.id ?? "", args: "", when: "" }]); setNextKey(nextKey + 1);
    }}><Plus size={15} />添加步骤</button><button className="button primary" disabled={!validSteps}><Check size={15} />添加到 ConnectIR</button>
      {validSteps && <output className="muted">最低安全等级：<code>{safetyLevel}</code></output>}</div>
  </form>;
}

export function IrEditor({ pkg, allPackages, save, close }: {
  pkg: ConnectPackage; allPackages: readonly ConnectPackage[];
  save: (id: string, body: unknown, expectedRevision: string) => Promise<ConnectPackage>; close: () => void;
}) {
  const [yaml, setYaml] = useState<typeof import("@everything-connect/ir/document")>();
  const [yamlFailed, setYamlFailed] = useState(false);
  useEffect(() => {
    let open = true;
    void import("@everything-connect/ir/document").then(codec => { if (open) setYaml(codec); })
      .catch(() => { if (open) setYamlFailed(true); });
    return () => { open = false; };
  }, []);
  const parseSource = (value: string, type: Format): unknown => type === "json" ? JSON.parse(value) : yaml!.parseStructuredDocument(value);
  const writeSource = (value: unknown, type: Format) => type === "json" ? json(value) + "\n" : yaml!.stringifyStructuredDocument(value, type);
  const [format, setFormat] = useState<Format>("json");
  const [source, setSource] = useState(() => writeSource(pkg, "json"));
  const [base, setBase] = useState(pkg);
  const [conflict, setConflict] = useState<"changed" | "missing">();
  const [retainedDrafts, setRetainedDrafts] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [saved, setSaved] = useState(false);
  const [composer, setComposer] = useState<{ value: Record<string, unknown>; targets: PipelineTarget[] }>();
  function switchFormat(next: Format) {
    if (next === format) return;
    try {
      setSource(writeSource(parseSource(source, format), next));
      setFormat(next); setProblem("");
    } catch (error) { setProblem(`无法转换源码：${message(error)}`); }
  }
  function startComposer() {
    try {
      const value = parseSource(source, format);
      const targets = sourceCapabilities(value);
      if (!isRecord(value) || !targets) throw new Error("请先修正源码中的能力定义。");
      setComposer({ value, targets }); setProblem("");
    } catch (error) { setProblem(message(error)); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;
    setProblem(""); setSaved(false); setBusy(true);
    try {
      const value = parseSource(source, format);
      if (!isRecord(value)) throw new Error("ConnectIR 必须是一个对象。");
      const updated = await save(base.id, format === "yaml" ? source : value, await jsonDigest(base));
      setBase(updated); setSource(writeSource(updated, format)); setSaved(true);
    } catch (error) {
      if (error instanceof ApiError && error.status === 412) setConflict("changed");
      else setProblem(`校验或更新失败：${message(error)}`);
    }
    finally { setBusy(false); }
  }
  async function loadLatest() {
    setBusy(true); setProblem("");
    try {
      const latest = await api<ConnectPackage>(route("packages", base.id));
      setRetainedDrafts(drafts => drafts.includes(source) ? drafts : [...drafts, source]);
      setBase(latest); setSource(writeSource(latest, format)); setConflict(undefined);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) setConflict("missing");
      else setProblem(message(error));
    } finally { setBusy(false); }
  }
  return <DialogSurface title="在线精修 ConnectIR" close={() => { if (!busy) close(); }} drawer>
    <div className="form phase3-editor">
      <div className="row spread wrap"><code className="muted break-text">{base.id} · v{base.version}</code>
        <div className="segments" aria-label="源码格式">{(["json", "yaml"] as const).map(next => <button type="button" key={next}
          disabled={busy || !!composer || (next === "yaml" && !yaml)} aria-pressed={next === format} className={next === format ? "selected" : ""}
          onClick={() => switchFormat(next)}>{next.toUpperCase()}</button>)}</div></div>
      {yamlFailed && <p className="warning" role="status">YAML 组件加载失败。可继续编辑 JSON，保存草稿后重新打开工作台即可重试。</p>}
      {composer && <PipelineComposer packageId={pkg.id} targets={composer.targets} allPackages={allPackages} close={() => setComposer(undefined)} insert={cap => {
        const next = { ...composer.value, capabilities: [...composer.value.capabilities as unknown[], cap] };
        setSource(writeSource(next, format)); setComposer(undefined); setSaved(false); setProblem("");
      }} />}
      <form className="form" onSubmit={event => void submit(event)}>
        <label className="field">ConnectIR 源码（{format.toUpperCase()}）
          <textarea className="json-editor phase3-source" value={source} readOnly={busy || !!composer} spellCheck={false}
            onChange={event => { setSource(event.target.value); setProblem(""); setSaved(false); }} />
        </label>
        {problem && <p className="error phase3-error" role="alert">{problem}</p>}
        {conflict && <div className="form">
          <p className="error phase3-error" role="alert">{conflict === "missing" ? "连接包已移除，可复制当前草稿。" : "连接包已有其他变更。请载入最新版本后合并草稿。"}</p>
          <div className="row wrap"><button className="button" type="button" disabled={busy || !!composer} onClick={() => void loadLatest()}>{busy ? "正在载入最新版本" : "保留草稿并载入最新版本"}</button>
            <CopyButton value={source} label="复制当前草稿" /></div>
        </div>}
        {retainedDrafts.length > 0 && <details className="details">
          <summary>本窗口保留的草稿（{retainedDrafts.length}）</summary>
          {retainedDrafts.map((text, index) => <div key={index}><CopyButton value={text} label={retainedDrafts.length === 1 ? "复制草稿" : `复制草稿 ${index + 1}`} /><pre>{text}</pre></div>)}
        </details>}
        {saved && <p role="status" className="row check-ok"><Check size={16} />已热更新</p>}
        <div className="row wrap"><button className="button" type="button" disabled={busy || !!composer} onClick={startComposer}><Workflow size={16} />添加流水线</button>
          <button className="button primary" disabled={busy || !!composer || !!conflict || !source.trim()}>{busy && !conflict ? <LoaderCircle size={16} className="spin" /> : <Save size={16} />}{busy && !conflict ? "正在更新" : "校验并热更新"}</button></div>
      </form>
    </div>
  </DialogSurface>;
}

const hostTargets: { id: HostProjectTarget; label: string; path: string; icon: string }[] = [
  { id: "antigravity", label: "Antigravity", path: ".agent/mcp_config.json", icon: "antigravity" },
  { id: "mcp-json", label: "Claude Code", path: ".mcp.json", icon: "claude" },
  { id: "claude-desktop", label: "Claude Desktop", path: "claude_desktop_config.json", icon: "claude" },
  { id: "cursor", label: "Cursor", path: ".cursor/mcp.json", icon: "cursor" },
  { id: "codex", label: "Codex TOML", path: ".codex/config.toml", icon: "cli" },
  { id: "zed", label: "Zed ACP", path: ".zed/settings.json", icon: "zed" },
  { id: "skills", label: "Skills", path: "skills/<id>/SKILL.md", icon: "skills" },
  { id: "tool-schemas", label: "Schemas & TOOLS.md", path: "schemas/*.{json,TOOLS.md}", icon: "openapi" },
];
const actions = { create: "新建", merge: "合并", update: "替换" } as const;

export function HostLinker({ packages, close }: { packages: ConnectPackage[]; close: () => void }) {
  const [directory, setDirectory] = useState("");
  const [targets, setTargets] = useState<HostProjectTarget[]>(["mcp-json", "cursor", "zed", "skills"]);
  const [packageId, setPackageId] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [preview, setPreview] = useState<{ plan: HostProjectLinkPlan; request: HostLinksRequest; digest: string }>();
  const [result, setResult] = useState<HostProjectLinkResult>();
  const [busy, setBusy] = useState<"plan" | "apply">();
  const [problem, setProblem] = useState("");
  const reset = () => { setPreview(undefined); setResult(undefined); setProblem(""); };
  const trimmedDir = directory.trim();
  const isAbsDir = trimmedDir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmedDir) || /^\\\\[^\\]+\\[^\\]+/.test(trimmedDir);
  const valid = isAbsDir && targets.length > 0;

  async function previewFiles(event: FormEvent) {
    event.preventDefault(); reset(); setBusy("plan");
    const request = { targetDir: directory.trim(), targets, ...(packageId && { packageIds: [packageId] }) };
    try {
      const plan = await planHostLinks(request);
      setPreview({ plan, request, digest: await jsonDigest(plan) });
    } catch (error) { setProblem(message(error)); }
    finally { setBusy(undefined); }
  }
  async function writeFiles() {
    if (!preview || busy) return;
    setBusy("apply"); setProblem("");
    try { setResult(await applyHostLinks({ ...preview.request, overwrite, expectedPlan: preview.digest })); }
    catch (error) { setProblem(message(error)); }
    finally { setBusy(undefined); }
  }

  return <DialogSurface title="项目宿主配置" close={() => { if (!busy) close(); }} drawer>
    <div className="form">
      <form className="form" onSubmit={event => void previewFiles(event)}>
        <label className="field">目标项目目录<input required spellCheck={false} value={directory} placeholder="/本机路径/项目 或 C:\Projects\App" disabled={!!busy}
          onChange={event => { setDirectory(event.target.value); reset(); }} /></label>
        <label className="field">连接包<select value={packageId} disabled={!!busy} onChange={event => { setPackageId(event.target.value); reset(); }}>
          <option value="">全部已注册连接包</option>{packages.map(pkg => <option key={pkg.id} value={pkg.id}>{pkg.name} · {pkg.id}</option>)}
        </select></label>
        <fieldset className="phase3-targets" disabled={!!busy}><legend>宿主目标</legend>{hostTargets.map(target =>
          <label key={target.id}><input type="checkbox" checked={targets.includes(target.id)} onChange={event => {
            setTargets(event.target.checked ? [...targets, target.id] : targets.filter(id => id !== target.id)); reset();
          }} /><img className="agent-icon" src={`/agents/${target.icon}.svg`} width={16} height={16} alt="" /><span>{target.label}<code>{target.path}</code></span></label>)}</fieldset>
        <div className="row wrap">{window.ecDesktop && <button type="button" className="button" disabled={!!busy} onClick={async () => {
          try { const path = await window.ecDesktop?.pickExportDirectory(); if (path) { setDirectory(path); reset(); } }
          catch (error) { setProblem(message(error)); }
        }}><FolderOpen size={16} />选择目录</button>}
          <button className="button" disabled={!!busy || !valid}>{busy === "plan" ? <LoaderCircle size={16} className="spin" /> : <ListChecks size={16} />}生成变更预览</button></div>
      </form>
      {preview && <section className="form phase3-preview">
        <div className="row wrap"><h3>变更预览</h3><Badge tone="cyan">{preview.plan.files.length} 个文件</Badge></div>
        <code className="muted break-text">{preview.plan.targetDir}</code>
        {preview.plan.files.map(file => <details className="details phase3-details" key={file.path}><summary>
          <Badge tone={file.action === "update" ? "amber" : "cyan"}>{actions[file.action]}</Badge>{" "}<code>{file.path.slice(preview.plan.targetDir.replace(/[/\\]$/, "").length + 1)}</code>
        </summary><pre>{file.content}</pre></details>)}
        <div className="row spread wrap"><label className="protocol-toggle"><input type="checkbox" checked={overwrite} disabled={!!busy || !!result}
          onChange={event => setOverwrite(event.target.checked)} />允许替换已有托管内容</label>
          <button className="button primary" disabled={!!busy || !!result || !preview.plan.files.length} onClick={() => void writeFiles()}>
            {busy === "apply" ? <LoaderCircle size={16} className="spin" /> : <Save size={16} />}写入目标项目</button></div>
      </section>}
      {problem && <p className="error" role="alert">{problem}</p>}
      {result && <div className="form" role="status"><p className="row check-ok"><Check size={16} />已写入 {result.written.length} 个文件 · {result.unchanged.length} 个未变更</p>
        {result.warnings.length > 0 && <pre className="warning">{result.warnings.join("\n")}</pre>}</div>}
    </div>
  </DialogSurface>;
}

export function L4AutomationDetails({ data }: { data: Pick<BinaryData, "helperBinaries" | "automationHints"> }) {
  const lists = [["嵌入式辅助程序", data.helperBinaries], ["静态自动化线索", data.automationHints]] as const;
  return <>{lists.map(([label, values]) => values && <details className="details" key={label}><summary>{label}（{values.length}）</summary>
    {values.length ? <ul className="lab-metadata">{values.map(value => <li key={value}><code>{value}</code></li>)}</ul> : <p className="muted">无记录</p>}
  </details>)}</>;
}

export function PipelineOutput({ binding, output }: { binding: Binding<"pipeline">; output: unknown }) {
  const value = isRecord(output) ? output : {};
  const steps = isRecord(value.steps) ? value.steps : undefined;
  const completed = Array.isArray(value.completedSteps) ? value.completedSteps : [];
  const skipped = Array.isArray(value.skippedSteps) ? value.skippedSteps : [];
  const failed = value.failedStep;
  const projected = Object.hasOwn(value, "projected");
  return <div className="form">
    {steps && <><h3>{projected ? "输出投影" : "最终输出"}</h3><pre>{json(projected ? value.projected : value.lastOutput)}</pre></>}
    <ol className="phase3-steps">{binding.steps.map(step => {
      const done = steps ? Object.hasOwn(steps, step.id) : completed.includes(step.id);
      const status = done ? "已完成" : failed === step.id ? "失败" : skipped.includes(step.id) ? "已跳过" : "未执行";
      return <li key={step.id}><details className="details"><summary><Badge tone={done ? "mint" : status === "失败" ? "red" : status === "已跳过" ? "amber" : ""}>{status}</Badge>{" "}
        <code>{step.id} → {step.packageId ? step.packageId + ":" : ""}{step.capabilityId}</code></summary>
        {steps && done ? <pre>{json(steps[step.id])}</pre> : <p className="muted">{done ? "失败前已完成此步骤。" : status}</p>}
      </details></li>;
    })}</ol>
    <CopyButton value={json(output)} label="复制原始输出" /><details className="details"><summary><FileCode2 size={13} /> 完整 JSON</summary><pre>{json(output)}</pre></details>
  </div>;
}
