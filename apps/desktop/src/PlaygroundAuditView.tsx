import { useEffect, useRef, useState, type FormEvent } from "react";
import { Clock3, Code2, FlaskConical, ListFilter, LoaderCircle, Play, Search, ShieldAlert } from "lucide-react";
import type { CallRequest, JoinedCallReceipt, ReceiptReference } from "@everything-connect/daemon";
import type { Capability, ConnectPackage, JsonSchema } from "@everything-connect/ir";
import { ApiError, json, message, type CallResult } from "./api.js";
import { PipelineOutput } from "./Phase3PackageTools.js";
import { ReceiptInspector, type ReceiptTarget } from "./ReceiptInspector.js";
import { studioCall } from "./studio-call.js";
import { clearReceiptAddress, receiptLink, rememberReceipt } from "./receipt-location.js";
import { Badge, CopyButton, DriverBadge, Empty, EvidenceList, PageHead, safetyLabels, safetyTone } from "./ui.js";
import type { Studio } from "./useStudio.js";

export type PlaySelection = { packageId: string; capabilityId?: string };
type Scalar = string | number | boolean | null;
type Fields = Record<string, unknown>;
type FieldSchema = { type?: unknown; enum?: unknown[]; title?: string; description?: string; default?: unknown; $ref?: string };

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

function CapabilityTree({ packages, activePkgId, activeCapId, onSelect }: {
  packages: readonly ConnectPackage[];
  activePkgId?: string;
  activeCapId?: string;
  onSelect: (selection: PlaySelection) => void;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();

  const groups = packages.map(pkg => {
    const pkgMatches = !needle || [pkg.name, pkg.id].some(v => v.toLowerCase().includes(needle));
    const caps = pkg.capabilities.filter(cap =>
      pkgMatches || [cap.name, cap.id, cap.description].some(v => v.toLowerCase().includes(needle)),
    );
    return { pkg, caps };
  }).filter(group => group.caps.length > 0 || (!needle && group.pkg.capabilities.length === 0));

  return <aside className="capability-tree surface" aria-label="能力树">
    <div className="capability-tree-head">
      <label className="search">
        <Search size={15} />
        <input aria-label="搜索可试调能力" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索包或能力" />
      </label>
    </div>
    <div className="capability-tree-body">
      {groups.length ? groups.map(({ pkg, caps }) => (
        <div className="tree-group" key={pkg.id}>
          <div className="tree-group-head">
            <span>{pkg.name}</span>
            <small className="mono">{caps.length}</small>
          </div>
          {caps.length ? caps.map(cap => {
            const current = pkg.id === activePkgId && cap.id === activeCapId;
            return <button
              type="button"
              key={cap.id}
              className={`tree-item ${current ? "current" : ""}`}
              aria-current={current ? "true" : undefined}
              onClick={() => onSelect({ packageId: pkg.id, capabilityId: cap.id })}
            >
              <i className={`safety-dot ${safetyTone[cap.safetyLevel]}`} aria-hidden="true" />
              <span className="tree-item-copy">
                <strong>{cap.name}</strong>
                <small className="mono">{cap.id}</small>
              </span>
            </button>;
          }) : <p className="muted tree-empty">暂无可调用能力</p>}
        </div>
      )) : <p className="muted tree-empty">没有匹配的能力</p>}
    </div>
  </aside>;
}

export function PlaygroundView({ studio, selection, select, goLab, goMatrix, showInPackages, openReceipts }: {
  studio: Studio;
  selection?: PlaySelection;
  select: (value: PlaySelection) => void;
  goLab: () => void;
  goMatrix: () => void;
  showInPackages: (packageId: string, capabilityId?: string) => void;
  openReceipts: () => void;
}) {
  const pkg = studio.packages.find(item => item.id === selection?.packageId) ?? studio.packages.find(item => item.capabilities.length > 0) ?? studio.packages[0];
  const cap = pkg?.capabilities.find(item => item.id === selection?.capabilityId) ?? pkg?.capabilities[0];

  return <>
    <PageHead eyebrow="运行" title="能力试调" actions={<div className="row wrap">
      <button type="button" className="button" onClick={openReceipts}>任务回执</button>
      <Badge dot tone={studio.ws === "online" ? "mint" : ""}>{studio.ws === "online" ? "审计流在线" : "审计流未连接"}</Badge>
    </div>} />

    {pkg ? (
      <div className="play-layout">
        <CapabilityTree
          packages={studio.packages}
          activePkgId={pkg.id}
          activeCapId={cap?.id}
          onSelect={select}
        />
        <div className="play-stage">
          {cap ? <>
            <section className="surface play-head">
              <div className="row spread wrap">
                <div className="play-head-copy">
                  <small className="muted">{pkg.name}</small>
                  <h2>{cap.name}</h2>
                </div>
                <button type="button" className="button text-button compact" onClick={() => showInPackages(pkg.id, cap.id)}>
                  在我的连接中查看
                </button>
              </div>
              <div className="row wrap">
                <Badge tone={safetyTone[cap.safetyLevel]}>{safetyLabels[cap.safetyLevel]}</Badge>
                <DriverBadge driver={cap.binding.type} />
                <code className="muted">{pkg.id} / {cap.id}</code>
              </div>
            </section>
            <section className="surface play-body">
              <div className="tool-body form">
                <CapabilityForm
                  key={`${pkg.id}/${JSON.stringify(cap)}`}
                  cap={cap}
                  pkg={pkg}
                  update={studio.reloadAudit}
                  earlyReceipts={studio.health?.callReceiptVersion === 1}
                />
              </div>
            </section>
          </> : (
            <section className="surface blank-panel">
              <Empty title="此连接包没有可调用能力">
                <button className="button" onClick={goMatrix}>查看我的连接</button>
              </Empty>
            </section>
          )}
        </div>
      </div>
    ) : (
      <section className="surface blank-panel">
        <Empty icon={FlaskConical} title="没有可调试的连接包">
          <button className="button primary" onClick={goLab}>接入来源</button>
        </Empty>
      </section>
    )}
  </>;
}
