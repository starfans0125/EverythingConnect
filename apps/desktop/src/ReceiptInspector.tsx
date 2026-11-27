import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, RefreshCw } from "lucide-react";
import type { JobMonitorSummary, ReceiptKey, ReceiptReference, TaskReceipt, TaskReceiptState } from "@everything-connect/daemon";
import { matchesReceiptView, receiptIdentity, type ReceiptIdentity } from "@everything-connect/daemon/studio-receipt";
import { api, ApiError, message, route } from "./api.js";
import { Badge, CopyButton, DialogSurface } from "./ui.js";
import { ReceiptAudit } from "./CallAuditView.js";
import { ReceiptJobs, RemoteJob } from "./ReceiptJobs.js";
import { JobHistory } from "./JobHistory.js";
import { ReceiptResult } from "./ReceiptResult.js";
import { receiptLink } from "./receipt-location.js";

export type ReceiptTarget = string | ReceiptKey | ReceiptReference;
interface RetrySelection { scope: ReceiptKey; choose: (receipt: TaskReceipt) => void }
const states = {
  accepted: ["已受理", "cyan"], dispatched: ["已派发", "cyan"], completed: ["已完成", "mint"],
  failed: ["失败", "red"], cancelled: ["已取消", ""], unknown: ["结果待核对", "amber"],
} satisfies Record<TaskReceiptState, [string, string]>;
const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });
const timestamp = (value: string) => Number.isFinite(Date.parse(value)) ? date.format(new Date(value)) : value;

function StateBadge({ state }: { state: TaskReceiptState }) {
  const [label, tone] = states[state];
  return <Badge tone={tone}>{label}</Badge>;
}

function ReceiptDetail({ target, select, review }: { target: ReceiptTarget; select: (id: string) => void; review?: RetrySelection }) {
  const reference = typeof target === "object" && "format" in target ? target : undefined;
  const pinned = useRef<ReceiptIdentity>(reference?.receipt);
  const readRequest = useRef<AbortController>(undefined), recoveryRequest = useRef<AbortController>(undefined);
  const [receipt, setReceipt] = useState<TaskReceipt>();
  const [problem, setProblem] = useState("");
  const [reload, setReload] = useState(0);
  const [recoveryId, setRecoveryId] = useState<string>(), [recovering, setRecovering] = useState(false);
  const [recoveryProblem, setRecoveryProblem] = useState(""), [primaryConfirmed, setPrimaryConfirmed] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [resultOpen, setResultOpen] = useState(false);
  const [job, setJob] = useState<JobMonitorSummary>();
  useEffect(() => () => recoveryRequest.current?.abort(), []);
  useEffect(() => {
    if (recovering || auditOpen || resultOpen || job) return;
    const controller = new AbortController();
    readRequest.current = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checkpointInterval = 1000;
    async function read() {
      const current = pinned.current?.id ?? (typeof target === "object" && "format" in target ? target.receipt.id : target);
      const path = typeof current === "string" ? route("receipts", current) + "?availableJobs=true" : "receipt-lookup?" + new URLSearchParams({ ...current, availableJobs: "true" });
      try {
        const next = reference ? await api<TaskReceipt>("receipts/selected", { method: "POST", body: { reference, availableJobs: true }, signal: controller.signal })
          : await api<TaskReceipt>(path, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!matchesReceiptView(current, next, false, pinned.current)) {
          throw new ApiError(502, "收到的回执与当前查询不匹配。");
        }
        pinned.current ??= receiptIdentity(next);
        setReceipt(next); setProblem("");
        setRecoveryId(next.outcomeSource ? next.id : undefined);
        if (!next.outcomeSource) setRecoveryProblem("");
        if (next.state === "accepted" || next.state === "dispatched") timer = setTimeout(() => void read(), 1000);
        else if (next.outcomeSource) {
          timer = setTimeout(() => void read(), checkpointInterval);
          checkpointInterval = Math.min(checkpointInterval * 2, 10000);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        setReceipt(undefined);
        setProblem(error instanceof ApiError && error.status === 404 ? "尚未找到对应的任务回执。" : message(error));
        setRecoveryId(error instanceof ApiError && error.status === 503 &&
          (typeof current !== "string" || error.receiptId === current) ? error.receiptId : undefined);
      }
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [target, reference, reload, recovering, auditOpen, resultOpen, job]);
  async function recover() {
    if (!recoveryId || recoveryRequest.current) return;
    readRequest.current?.abort();
    const controller = new AbortController();
    recoveryRequest.current = controller; setRecovering(true); setRecoveryProblem(""); setPrimaryConfirmed(false);
    try {
      const stored = await api<TaskReceipt>(reference ? "receipts/recover/if-current" : "receipts/recover", {
        method: "POST", body: reference ? { reference } : { receiptId: recoveryId }, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!matchesReceiptView(recoveryId, stored, false, pinned.current)) throw new ApiError(502, "补记返回的回执与当前查询不匹配。");
      pinned.current ??= receiptIdentity(stored); setReceipt(stored); setProblem(""); setRecoveryId(undefined); setPrimaryConfirmed(true);
    } catch (error) { if (!controller.signal.aborted) setRecoveryProblem(message(error)); }
    finally { recoveryRequest.current = undefined; if (!controller.signal.aborted) setRecovering(false); }
  }
  const retryable = receipt && ["unknown", "failed", "cancelled"].includes(receipt.state);
  const canChoose = retryable && !receipt.jobEvidenceIssues?.length && review && receipt.idempotencyKey === review.scope.idempotencyKey &&
    receipt.packageId === review.scope.packageId && receipt.capabilityId === review.scope.capabilityId && !receipt.retriedBy;
  const link = receipt && receiptLink(receipt.id);
  if (auditOpen && receipt) return <ReceiptAudit id={receipt.id} back={() => setAuditOpen(false)} />;
  if (resultOpen && receipt) return <ReceiptResult original={receipt} reference={reference} back={() => setResultOpen(false)} />;
  if (job && receipt) return <RemoteJob receiptId={receipt.id} monitor={job} back={() => setJob(undefined)} />;
  return <div className="form">
    {problem && <div className="form"><p role="alert" className="error">{problem}</p>
      <button className="button compact" onClick={() => setReload(n => n + 1)}><RefreshCw size={14} />重新查询</button></div>}
    {!receipt && !problem && <p role="status" className="muted">正在读取回执…</p>}
    {receipt?.outcomeSource && <p role="status" className="muted">已从原执行进程的记录核对结果，回执主库待补记。</p>}
    {receipt?.receiptStorage === "session" && <p className="muted">回执保存在本次会话中。</p>}
    {recoveryId && <button type="button" className="button compact" disabled={recovering} onClick={() => void recover()}>{recovering ? "正在补记…" : "补记到回执主库"}</button>}
    {recoveryProblem && <p role="alert" className="error">{recoveryProblem}</p>}
    {primaryConfirmed && <p role="status" className="muted">回执主库已保存当前状态。</p>}
    {receipt && <>
      <div className="row wrap"><strong className="receipt-name">{receipt.packageId} / {receipt.capabilityId}</strong>
        <span aria-live="polite"><StateBadge state={receipt.state} /></span>{receipt.dryRun && <Badge>安全预演</Badge>}</div>
      <dl className="receipt-facts"><dt>回执 ID</dt><dd className="mono">{receipt.id}</dd>
        {receipt.idempotencyKey && <><dt>幂等键</dt><dd className="mono">{receipt.idempotencyKey}</dd></>}
        <dt>调用协议</dt><dd>{receipt.protocol.toUpperCase()}</dd>
        <dt>创建时间</dt><dd>{timestamp(receipt.createdAt)}</dd><dt>最后更新</dt><dd>{timestamp(receipt.updatedAt)}</dd>
        {receipt.durationMs !== undefined && <><dt>耗时</dt><dd>{Math.round(receipt.durationMs)} ms</dd></>}</dl>
      <div className="row wrap">
        <CopyButton value={receipt.id} label="复制回执 ID" className="button compact" />
        {link && <CopyButton value={link} label="复制回执链接" className="button compact" />}
        <button type="button" className="button compact" disabled={recovering} onClick={() => setResultOpen(true)}>读取原调用结果</button>
        <button type="button" className="button compact" disabled={recovering} onClick={() => setAuditOpen(true)}>查看调用审计</button>
        {receipt.retryOf && <button type="button" className="button compact" onClick={() => select(receipt.retryOf!)}>上一次尝试</button>}
        {receipt.retriedBy && <button type="button" className="button compact" onClick={() => select(receipt.retriedBy!)}>下一次尝试</button>}
        {retryable && !receipt.retriedBy && <button type="button" className="button compact" onClick={() => setReload(n => n + 1)}>刷新回执</button>}
      </div>
      {receipt.state === "unknown" && <p className="warning">请先到目标软件核对这次操作的结果，再决定是否重试。</p>}
      {canChoose && <button type="button" className="button compact" onClick={() => review.choose(receipt)}>用此回执准备重试</button>}
      {receipt.error && <p className="receipt-message">{receipt.error}</p>}
      {!!receipt.jobEvidenceIssues?.length && <section className="form" aria-label="无法读取的任务记录">
        <p className="error" role="alert">{receipt.jobEvidenceIssues.length} 条异步任务记录无法校验。</p>
        {receipt.jobEvidenceIssues.map((issue, i) => <span key={i} className="muted break-text">{issue.kind === "handle" ? "任务编号记录 #" + issue.ordinal : "监视器 " + (issue.monitorId ?? "（ID 无法读取）")}</span>)}
      </section>}
      <ReceiptJobs receipt={receipt} open={setJob} />
    </>}
  </div>;
}

function ReceiptList({ filter, select }: { filter: string; select: (id: string) => void }) {
  const [rows, setRows] = useState<TaskReceipt[]>();
  const [problem, setProblem] = useState("");
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setRows(undefined); setProblem("");
    const params = new URLSearchParams({ limit: "30" });
    if (filter) params.set("state", filter);
    void api<TaskReceipt[]>("receipts?" + params, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setRows(result);
    }).catch(error => { if (!controller.signal.aborted) setProblem(message(error)); });
    return () => controller.abort();
  }, [filter, reload]);
  return <section aria-label="最近回执" className="form">
    <div className="row spread"><h3>最近回执</h3><button type="button" className="button compact" onClick={() => setReload(n => n + 1)}>
      <RefreshCw size={14} />刷新</button></div>
    {problem ? <p className="error" role="alert">{problem}</p> : !rows ? <p className="muted" role="status">正在读取回执…</p>
      : rows.length ? <div>{rows.map(row => <button type="button" className="receipt-row" key={row.id} onClick={() => select(row.id)}>
        <span className="audit-name">{row.packageId} / {row.capabilityId}<small>{timestamp(row.updatedAt)} · {row.protocol.toUpperCase()}{row.dryRun ? " · 安全预演" : ""}</small></span>
        <StateBadge state={row.state} /><ChevronRight size={14} /></button>)}</div> : <p className="muted">没有符合条件的回执。</p>}
  </section>;
}

export function ReceiptBrowser({ initial, review }: { initial?: ReceiptTarget; review?: RetrySelection }) {
  const [target, setTarget] = useState(initial);
  const [section, setSection] = useState<"receipts" | "jobs">("receipts");
  const [filter, setFilter] = useState("");
  const [id, setId] = useState("");
  return <div className="form">
    {!target && <div className="segments narrow" role="group" aria-label="回执视图">
      <button type="button" aria-pressed={section === "receipts"} className={section === "receipts" ? "selected" : ""} onClick={() => setSection("receipts")}>调用回执</button>
      <button type="button" aria-pressed={section === "jobs"} className={section === "jobs" ? "selected" : ""} onClick={() => setSection("jobs")}>异步任务</button></div>}
    {section === "jobs" && <JobHistory active={!target} openReceipt={setTarget} />}
    {target ? <>
      <button type="button" className="button compact receipt-back" onClick={() => setTarget(undefined)}><ArrowLeft size={14} />返回列表</button>
      <ReceiptDetail key={JSON.stringify(target)} target={target} select={setTarget} review={review} /></> : section === "receipts" && <>
      <form className="receipt-lookup" onSubmit={event => { event.preventDefault(); if (id.trim()) setTarget(id.trim()); }}>
        <label className="field">回执 ID<input value={id} onChange={event => setId(event.target.value)} spellCheck={false} /></label>
        <button className="button" disabled={!id.trim()}>查询</button>
      </form>
      <label className="field">回执状态<select value={filter} onChange={event => setFilter(event.target.value)}>
        <option value="">全部状态</option>{Object.entries(states).map(([value, [label]]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <ReceiptList key={filter} filter={filter} select={setTarget} />
    </>}
  </div>;
}

export function ReceiptInspector({ initial, close, review }: { initial?: ReceiptTarget; close: () => void; review?: RetrySelection }) {
  return <DialogSurface drawer title="任务回执" close={close}>
    <ReceiptBrowser initial={initial} review={review} />
  </DialogSurface>;
}
