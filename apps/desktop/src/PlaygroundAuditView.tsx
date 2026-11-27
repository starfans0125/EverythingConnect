import { useEffect, useRef, useState, type FormEvent } from "react";
import { Activity, CircleSlash2, Clock3, Code2, FlaskConical, ListFilter, LoaderCircle, Play, ShieldAlert, ShieldCheck } from "lucide-react";
import type { CallRequest, JoinedCallReceipt, ReceiptReference } from "@everything-connect/daemon";
import type { Capability, ConnectPackage, JsonSchema } from "@everything-connect/ir";
import { ApiError, json, message, type AuditFilter, type CallResult } from "./api.js";
import { PipelineOutput } from "./Phase3PackageTools.js";
import { ReceiptInspector, type ReceiptTarget } from "./ReceiptInspector.js";
import { studioCall } from "./studio-call.js";
import { clearReceiptAddress, receiptLink, rememberReceipt } from "./receipt-location.js";
import { auditLabels, CallAuditEntry } from "./CallAuditView.js";
import { Badge, CopyButton, DriverBadge, Empty, EvidenceList, PageHead, safetyLabels, safetyTone, time } from "./ui.js";
import type { Studio } from "./useStudio.js";

export type PlaySelection = { packageId: string; capabilityId?: string };
type Decision = Studio["pending"][number];
type Scalar = string | number | boolean | null;
type Fields = Record<string, unknown>;
type FieldSchema = { type?: unknown; enum?: unknown[]; title?: string; description?: string; default?: unknown; $ref?: string };
const callStates = { ...auditLabels, active: "调用中" };
const auditProtocols = ["cli", "mcp", "acp", "openapi", "http", "studio"] as const;
const auditStatuses = ["completed", "failed", "blocked", "pending-approval"] as const;

function object(value: unknown): value is Fields { return !!value && typeof value === "object" && !Array.isArray(value); }
function parseObject(value: string): Fields {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error("参数不是有效的 JSON。"); }
  if (!object(parsed)) throw new Error("调用参数必须是 JSON 对象。");
  return parsed;
}
function fieldSchema(value: unknown, root: JsonSchema): FieldSchema {
  if (!object(value)) return {};
  const schema = value as FieldSchema;
  if (typeof schema.$ref !== "string" || !schema.$ref.startsWith("#/")) return schema;
  let resolved: unknown = root;
  for (const key of schema.$ref.slice(2).split("/")) {
    const name = key.replaceAll("~1", "/").replaceAll("~0", "~");
    resolved = object(resolved) && Object.hasOwn(resolved, name) ? resolved[name] : undefined;
  }
  return object(resolved) ? { ...resolved, ...schema } : schema;
}
const isScalar = (value: unknown): value is Scalar => value === null || ["string", "number", "boolean"].includes(typeof value);

function CapabilityForm({ pkg, cap, update, earlyReceipts }: { pkg: ConnectPackage; cap: Capability; update: () => Promise<void>; earlyReceipts: boolean }) {
  const fields = Object.entries(object(cap.inputSchema.properties) ? cap.inputSchema.properties : {}).map(([name, schema]) => [name, fieldSchema(schema, cap.inputSchema)] as const);
  const required = new Set(Array.isArray(cap.inputSchema.required) ? cap.inputSchema.required : []);
  const [args, setArgs] = useState<Fields>(() => Object.fromEntries(fields.flatMap(([name, schema]) => schema.default !== undefined ? [[name, schema.default]] : [])));
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<"form" | "json">("form");
  const [raw, setRaw] = useState(() => json(args));
  const [dryRun, setDryRun] = useState(true);
  const [retainResult, setRetainResult] = useState(false);
  const [busy, setBusy] = useState(false);
  const observer = useRef<AbortController>(undefined);
  const [joined, setJoined] = useState<JoinedCallReceipt>();
  const [admission, setAdmission] = useState<ReceiptReference>();
  const joinedLink = joined && receiptLink(joined.receiptId);
  useEffect(() => () => { observer.current?.abort(); observer.current = undefined; }, []);
  const [problem, setProblem] = useState("");
  const [errorReceipt, setErrorReceipt] = useState<{ id: string; unavailable?: true }>();
  const [receiptTarget, inspect] = useState<ReceiptTarget>();
  const [retryId, setRetryId] = useState("");
  const keyOptions = useRef<HTMLDetailsElement>(null);
  const [outcome, setOutcome] = useState<CallResult>();
  const originalReceipt = outcome?.receiptStoreUnavailable ? outcome.receiptId : errorReceipt?.unavailable ? errorReceipt.id : undefined;
  const [keyDraft, setKeyDraft] = useState("");
  const [join, setJoin] = useState(false);
  const idempotencyKey = keyDraft.trim();
  const validKey = /^[A-Za-z0-9_.:-]{1,256}$/.test(idempotencyKey);

  function assign(name: string, value: unknown) {
    setArgs(current => {
      if (value !== undefined) return { ...current, [name]: value };
      const next = { ...current }; delete next[name]; return next;
    });
  }
  function values() {
    const next = { ...args };
    for (const [name, draft] of Object.entries(drafts)) {
      if (!draft.trim()) { delete next[name]; continue; }
      try { Object.defineProperty(next, name, { value: JSON.parse(draft), enumerable: true, configurable: true, writable: true }); }
      catch { throw new Error(`参数「${name}」不是有效的 JSON。`); }
    }
    return next;
  }
  function switchMode(next: typeof mode) {
    if (next === mode) return;
    try {
      if (next === "json") setRaw(json(values()));
      else { setArgs(parseObject(raw)); setDrafts({}); }
      setMode(next); setProblem("");
    } catch (error) { setProblem(message(error)); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (observer.current) return;
    setProblem(""); setErrorReceipt(undefined);
    if (retryId.trim() && !validKey) { setProblem("按回执重试需要填写原幂等键。"); return; }
    if (idempotencyKey && !validKey) { setProblem("幂等键仅支持英文字母、数字、下划线、点、冒号和连字符，最多 256 个字符。"); return; }
    let data: Fields;
    try { data = mode === "json" ? parseObject(raw) : values(); }
    catch (error) { setProblem(message(error)); return; }
    const active = new AbortController();
    observer.current = active;
    setOutcome(undefined); setJoined(undefined); setAdmission(undefined); setBusy(true);
    const body: CallRequest = { packageId: pkg.id, capabilityId: cap.id, args: data, dryRun, idempotencyKey: idempotencyKey || undefined,
      retryOf: retryId.trim() || undefined, joinWaitMs: validKey && join ? 30000 : undefined, retainResult: retainResult || undefined };
    try {
      const result = await studioCall(body, active.signal, receipt => {
        rememberReceipt(receipt.receiptId); setJoined(receipt);
      }, earlyReceipts && retainResult && !body.joinWaitMs ? ref => { rememberReceipt(ref); setAdmission(ref); } : undefined);
      if (!active.signal.aborted) {
        if (result.receiptStoreUnavailable && result.receiptId) clearReceiptAddress(result.receiptId);
        setOutcome(result);
      }
    } catch (error) {
      if (!active.signal.aborted) {
        setProblem(message(error));
        if (error instanceof ApiError && error.receiptId) {
          if (error.receiptStoreUnavailable) clearReceiptAddress(error.receiptId);
          setErrorReceipt({ id: error.receiptId, unavailable: error.receiptStoreUnavailable });
        }
      }
    } finally {
      if (observer.current === active) { observer.current = undefined; setBusy(false); }
      void update();
    }
  }

  return <>
    <form className="form invocation-form" onSubmit={event => void submit(event)}>
      <div className="row spread wrap"><div className="row wrap"><Badge tone={safetyTone[cap.safetyLevel]}>{safetyLabels[cap.safetyLevel]}</Badge><DriverBadge driver={cap.binding.type} /></div>
        <div className="segments narrow" aria-label="参数编辑模式"><button type="button" className={mode === "form" ? "selected" : ""} onClick={() => switchMode("form")} aria-pressed={mode === "form"}><ListFilter size={14} />表单</button><button type="button" className={mode === "json" ? "selected" : ""} onClick={() => switchMode("json")} aria-pressed={mode === "json"}><Code2 size={14} />JSON</button></div></div>
      {cap.description && <p className="muted">{cap.description}</p>}
      {mode === "json" ? <label className="field">调用参数（JSON）<textarea className="json-editor" value={raw} onChange={event => setRaw(event.target.value)} spellCheck={false} rows={9} /></label> : fields.length ? <div className="schema-fields">{fields.map(([name, schema]) => {
        const value = Object.hasOwn(args, name) ? args[name] : undefined;
        const options = schema.enum?.every(isScalar) ? schema.enum : undefined;
        const label = typeof schema.title === "string" ? schema.title : name;
        const numeric = schema.type === "number" || schema.type === "integer";
        return <label className="field schema-field" key={name}>
          <span>{label}{required.has(name) && <span className="required"> · 必填</span>}</span>
          {options ? <select value={String(options.findIndex(item => item === value))} onChange={event => assign(name, options[Number(event.target.value)])}>
            <option value="-1">未设置</option>{options.map((option, index) => <option key={index} value={index}>{String(option)}</option>)}</select>
            : schema.type === "boolean" ? <select value={value === undefined ? "" : String(value)} onChange={event => assign(name, event.target.value === "" ? undefined : event.target.value === "true")}><option value="">未设置</option><option value="true">是（true）</option><option value="false">否（false）</option></select>
            : schema.type === "string" || numeric ? <input type={numeric ? "number" : "text"} step={schema.type === "integer" ? 1 : "any"} value={typeof value === "number" || typeof value === "string" ? value : ""} onChange={event => assign(name, numeric ? event.target.value === "" ? undefined : event.target.valueAsNumber : event.target.value)} spellCheck={false} />
            : <textarea rows={3} spellCheck={false} value={Object.hasOwn(drafts, name) ? drafts[name] : value === undefined ? "" : json(value)} onChange={event => setDrafts(current => ({ ...current, [name]: event.target.value }))} placeholder={schema.type === "array" ? "[]" : schema.type === "object" ? "{}" : "JSON"} />}
          {typeof schema.description === "string" && <small className="muted">{schema.description}</small>}
        </label>;
      })}</div> : <p className="inline-empty">没有声明的表单参数。</p>}
      <details className="details"><summary>查看输入 JSON Schema</summary><pre>{json(cap.inputSchema)}</pre></details>
      <label className="protocol-toggle"><input type="checkbox" checked={retainResult} disabled={busy} onChange={event => setRetainResult(event.target.checked)} />保存调用结果（最多 512 KiB）</label>
      <details className="details" ref={keyOptions}><summary>幂等调用</summary><div className="receipt-lookup">
        <label className="field">幂等键（可选）<input value={keyDraft} disabled={busy} onChange={event => setKeyDraft(event.target.value)} maxLength={256} spellCheck={false} /></label>
        <button type="button" className="button compact" disabled={!validKey}
          onClick={() => inspect({ packageId: pkg.id, capabilityId: cap.id, idempotencyKey })}>按键查回执</button>
      </div>{(validKey || retryId) && <label className="field">已核对的回执 ID（重试时填写）<input value={retryId} disabled={busy}
        onChange={event => setRetryId(event.target.value)} maxLength={128} spellCheck={false} /></label>}
        {validKey && <label className="protocol-toggle"><input type="checkbox" checked={join} disabled={busy} onChange={e => setJoin(e.target.checked)} />等待已有同键调用（30 秒）</label>}
        <small className="muted">重试同一次调用时复用原键及参数。切换预演或更改参数时，请使用新键。</small></details>
      <div className="call-controls row spread wrap"><label className="protocol-toggle"><input type="checkbox" className="switch" role="switch" aria-label="Dry-Run 安全预演" checked={dryRun} disabled={busy} onChange={event => setDryRun(event.target.checked)} />Dry-Run 安全预演</label><button className={`button ${!dryRun && cap.safetyLevel === "destructive" ? "danger" : "primary"}`} disabled={busy}>{busy ? <LoaderCircle size={16} className="spin" /> : dryRun ? <FlaskConical size={16} /> : <Play size={16} />}{busy ? "调用进行中" : retryId.trim() ? "按此回执重试" : "执行调用"}</button></div>
      {!dryRun && cap.safetyLevel === "destructive" && <p className="warning"><ShieldAlert size={16} />此能力会产生高危变更。是否进入审批队列由守护进程策略决定。</p>}
      {problem && <p className="error" role="alert">{problem}</p>}
      {errorReceipt && !originalReceipt && errorReceipt.id !== joined?.receiptId && errorReceipt.id !== admission?.receipt.id &&
        <button type="button" className="button compact" onClick={() => inspect(errorReceipt.id)}>查看关联回执</button>}
    </form>
    <section className="outcome" aria-live="polite"><h3>调用输出</h3>
      {originalReceipt && <div className="form" role="status">
        <p className="warning">当前状态目录已无法核对原回执库，请在原状态目录按此 ID 查询。</p>
        <div className="row wrap"><code className="break-text">{originalReceipt}</code><CopyButton value={originalReceipt} label="复制回执 ID" className="button compact" /></div>
      </div>}
      {outcome ? <div className="form">
      <div className="row wrap"><Badge tone={outcome.ok ? "mint" : outcome.receiptState === "unknown" ? "amber" : "red"}>
        {outcome.ok ? "调用成功" : outcome.receiptState === "unknown" ? "结果待核对" : "调用未完成"}</Badge>{outcome.dryRun && <Badge tone="cyan">安全预演</Badge>}<Badge><Clock3 size={13} />{Math.round(outcome.durationMs)} ms</Badge>
        {outcome.deduplicated && <Badge>{outcome.joined ? "已等候并复用原结果" : "已复用原结果"}</Badge>}{outcome.receiptId && !originalReceipt &&
          <button className="button compact" onClick={() => inspect(admission ?? outcome.receiptId!)}>查看本次回执</button>}
        {admission && !originalReceipt && <CopyButton value={JSON.stringify(admission)} label="复制回执引用" className="button compact" />}</div>
      {outcome.error && <p className="error">{outcome.error}</p>}
      {outcome.ok && outcome.resultRetained === true && <p className="muted">原调用结果已写入回执。</p>}
      {outcome.ok && outcome.resultRetained === false && <p className="warning">调用已完成，回执未能保留结果正文。当前输出仍可复制。</p>}
      {outcome.jobMonitorWarning && <p className="warning">回执未能完整记录异步任务的观测信息。</p>}
      {outcome.auditSource === "writer-checkpoint" && <p className="muted">本次调用的审计已写入独立记录。</p>}
      {cap.binding.type === "pipeline" && outcome.output !== null ? <PipelineOutput binding={cap.binding} output={outcome.output} /> :
        <><CopyButton value={json(outcome.output)} label="复制输出" /><pre>{json(outcome.output)}</pre></>}
      {outcome.rawText && outcome.rawText !== outcome.output && <details className="details"><summary>原始输出</summary><pre>{outcome.rawText}</pre></details>}
      <details className="details" open><summary>匹配证据（{outcome.evidenceUsed?.length ?? 0}）</summary><EvidenceList evidence={outcome.evidenceUsed ?? []} /></details>
    </div> : originalReceipt ? null : admission ? <div className="form" role="region" aria-label="已受理回执">
      <span>已受理回执</span><code className="break-text">{admission.receipt.id}</code>
      <div className="row wrap"><button type="button" className="button compact" onClick={() => inspect(admission)}>查看本次回执</button>
        <CopyButton value={JSON.stringify(admission)} label="复制回执引用" className="button compact" /></div>
    </div> : joined ? <div className="form" role="region" aria-label="原调用回执">
      <span>{busy ? "正在等候原调用" : problem ? "原调用回执" : "已停止本次等待"}</span>
      <code className="break-text">{joined.receiptId}</code>
      <div className="row wrap"><button type="button" className="button compact" onClick={() => inspect(joined.receiptId)}>查看原回执</button>
        <CopyButton value={joined.receiptId} label="复制回执 ID" className="button compact" />
        {joinedLink && <CopyButton value={joinedLink} label="复制回执链接" className="button compact" />}
        {busy && <button type="button" className="button compact" onClick={() => observer.current?.abort()}>停止等待</button>}</div>
    </div> : <p className="muted">{busy ? "等待守护进程返回结果…" : "尚无调用输出。"}</p>}</section>
    {receiptTarget && <ReceiptInspector initial={receiptTarget} close={() => inspect(undefined)} review={!busy && validKey ? {
      scope: { packageId: pkg.id, capabilityId: cap.id, idempotencyKey }, choose(receipt) {
        setRetryId(receipt.id); setDryRun(receipt.dryRun); setProblem(""); setErrorReceipt(undefined); inspect(undefined);
        if (keyOptions.current) keyOptions.current.open = true;
      },
    } : undefined} />}
  </>;
}

export function ApprovalDecision({ item, decide }: { item: Decision; decide: Studio["decide"] }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  async function resolve(approve: boolean) {
    setBusy(true); setProblem("");
    try { await decide(item.id, approve); }
    catch (error) { setProblem(message(error)); }
    finally { setBusy(false); }
  }
  return <div className="form approval-item approval-prompt">
    <span className="seal-stamp" aria-hidden="true">待批</span>
    <div className="approval-heading"><p className="seal-kicker"><ShieldAlert size={14} />高危操作待审批</p><strong className="mono break-text">{item.packageId} / {item.capabilityId}</strong><time>{time(item.createdAt)}</time></div>
    <details className="details"><summary>审批参数</summary>{item.args ? <pre>{json(item.args)}</pre> : item.readProblem ?
      <p className="error" role="alert">{item.readProblem}</p> : <p className="muted">正在读取审批参数…</p>}</details>
    <div className="row wrap approval-actions"><button className="button seal-allow compact" disabled={busy || !item.args} onClick={() => void resolve(true)}><ShieldAlert size={15} />批准执行</button><button className="button compact" disabled={busy} onClick={() => void resolve(false)}><CircleSlash2 size={15} />拒绝拦截</button></div>
    {problem && <p className="error" role="alert">{problem}</p>}
  </div>;
}

export function PlaygroundAuditView({ studio, selection, select, goLab, goMatrix }: { studio: Studio; selection?: PlaySelection; select: (value: PlaySelection) => void; goLab: () => void; goMatrix: () => void }) {
  const [inspector, setInspector] = useState<{ initial?: string }>();
  const pkg = studio.packages.find(item => item.id === selection?.packageId) ?? studio.packages[0];
  const cap = pkg?.capabilities.find(item => item.id === selection?.capabilityId) ?? pkg?.capabilities[0];
  const { audit, auditFilter, auditError, auditLoading, changeAuditFilter } = studio;
  const live = auditFilter.status ? [] : studio.liveCalls.filter(event =>
    (!auditFilter.protocol || auditFilter.protocol === event.protocol) && !studio.pending.some(item => item.id === event.id));
  return <>
    <PageHead index="03" eyebrow="安全验证" title="在线试调与审批" actions={<div className="row wrap">
      <button className="button" onClick={() => setInspector({})}>任务回执</button>
      <Badge dot tone={studio.ws === "online" ? "mint" : ""}>{studio.ws === "online" ? "审计流在线" : "审计流未连接"}</Badge></div>} />
    <div className="play-grid">
      <section className="surface tool-panel"><header className="section-head"><div className="section-title"><FlaskConical size={18} /><h2>能力调试</h2></div></header>
        <div className="tool-body form">{pkg ? <><div className="form form-pair"><label className="field">连接包<select aria-label="连接包" value={pkg.id} onChange={event => select({ packageId: event.target.value })}>{studio.packages.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
          <label className="field">能力<select aria-label="能力" value={cap?.id ?? ""} disabled={!cap} onChange={event => select({ packageId: pkg.id, capabilityId: event.target.value })}>{!cap && <option value="">暂无能力</option>}{pkg.capabilities.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label></div>
          {cap ? <CapabilityForm key={`${pkg.id}/${JSON.stringify(cap)}`} cap={cap} pkg={pkg} update={studio.reloadAudit} earlyReceipts={studio.health?.callReceiptVersion === 1} /> : <Empty title="此连接包没有可调用能力"><button className="button" onClick={goMatrix}>查看转换矩阵</button></Empty>}
        </> : <Empty icon={FlaskConical} title="没有可调试的连接包"><button className="button" onClick={goLab}>接入来源</button></Empty>}</div>
      </section>
      <section className="surface tool-panel"><header className="section-head"><div className="section-title"><ShieldCheck size={18} /><h2>安全护栏</h2></div><Badge tone={studio.pending.length ? "red" : "mint"}>{studio.pending.length} 项待审批</Badge></header>
        <div className="tool-body audit-panel"><h3>审批队列</h3>{studio.pending.length ? studio.pending.map(item => <ApprovalDecision key={item.id} item={item} decide={studio.decide} />) : <p className="inline-empty"><ShieldCheck size={16} />暂无待审批操作</p>}
          <div className="section-title audit-heading"><Activity size={17} /><h3>调用审计流</h3></div>
          <div className="form form-pair">
            <label className="field">审计协议<select aria-label="审计协议" value={auditFilter.protocol ?? ""} onChange={event =>
              changeAuditFilter({ ...auditFilter, protocol: (event.target.value || undefined) as AuditFilter["protocol"] })}>
              <option value="">全部协议</option>{auditProtocols.map(protocol => <option key={protocol} value={protocol}>{protocol === "studio" ? "Studio" : protocol.toUpperCase()}</option>)}
            </select></label>
            <label className="field">审计状态<select aria-label="审计状态" value={auditFilter.status ?? ""} onChange={event =>
              changeAuditFilter({ ...auditFilter, status: (event.target.value || undefined) as AuditFilter["status"] })}>
              <option value="">全部状态</option>{auditStatuses.map(status => <option key={status} value={status}>{callStates[status]}</option>)}
            </select></label>
          </div>
          {auditError && <p className="error" role="alert">{auditError}</p>}
          {live.map(item => <div className="audit-row live-row" key={item.id}><time>{time(item.timestamp)}</time><span className="audit-name">{item.packageId} / {item.capabilityId}</span><Badge tone="cyan" dot>{callStates.active}</Badge></div>)}
          {audit.map(item => <CallAuditEntry key={item.id + ":" + item.entryRevision} item={item} showReceipt={initial => setInspector({ initial })} />)}
          {!audit.length && !live.length && !auditError && <p className="inline-empty">{auditLoading ? "正在读取审计记录…" :
            auditFilter.protocol || auditFilter.status ? "没有符合筛选条件的调用记录" : "尚无调用记录"}</p>}
        </div>
      </section>
    </div>
    {inspector && <ReceiptInspector initial={inspector.initial} close={() => setInspector(undefined)} />}
  </>;
}
