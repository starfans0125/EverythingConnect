import { useEffect, useMemo, useRef, useState } from "react";
import type { JobMonitorSummary, ObservedJob, TaskReceipt } from "@everything-connect/daemon";
import { api, json, message } from "./api.js";
import { CopyButton } from "./ui.js";

export const jobStateLabels = { accepted: "服务已受理", pending: "任务进行中", completed: "远端已完成", failed: "远端报告失败", deferred: "等待查询间隔", unavailable: "暂时无法确认" };
const sources = { recorded: "回执记录", service: "远端服务", schedule: "查询时间限制", observer: "本地观测" };
const jobKey = (j: { packageId: string; capabilityId: string; steps: string[]; handle?: string | number }) => JSON.stringify([j.packageId,j.capabilityId,j.steps,j.handle]);
const jobTitle = (j: { packageId: string; capabilityId: string; steps: string[] }) => j.packageId + " / " + j.capabilityId + (j.steps.length ? " · " + j.steps.join(" / ") : "");

export function ReceiptJobs({ receipt, open }: { receipt: TaskReceipt; open: (monitor: JobMonitorSummary) => void }) {
  const monitors = receipt.jobMonitors ?? [], known = new Set(monitors.map(jobKey));
  const legacy = (receipt.jobs ?? []).filter(j => !known.has(jobKey(j)));
  if (!monitors.length && !legacy.length) return null;
  return <section className="form" aria-label="异步任务"><h3>异步任务</h3>
    {monitors.map(m => <div key={m.id} className="receipt-job"><span>{jobTitle(m)}</span>
      <span className="muted">{jobStateLabels[m.observation?.state ?? "accepted"]}</span>
      <div className="row wrap">{m.handle !== undefined && <><code className="break-text">{String(m.handle)}</code><CopyButton value={String(m.handle)} label="复制任务编号" className="button compact" /></>}
        <button className="button compact" type="button" onClick={() => open(m)}>查看远端任务</button></div>
    </div>)}
    {legacy.map(j => <div className="receipt-job" key={jobKey(j)}><span className="muted">{jobTitle(j)}</span>
      <div className="row wrap"><code className="break-text">{String(j.handle)}</code><CopyButton value={String(j.handle)} label="复制任务编号" className="button compact" /></div></div>)}
  </section>;
}

type JobLink = Pick<JobMonitorSummary, "id" | "method" | "packageId" | "capabilityId" | "steps">;
export function RemoteJob({ receiptId, monitor, back, openReceipt }: { receiptId: string; monitor: JobLink; back: () => void; openReceipt?: () => void }) {
  const active = useRef<AbortController>(undefined), [report, setReport] = useState<ObservedJob>();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(""), [notice, setNotice] = useState("");
  const [statusUrl, setStatusUrl] = useState(""), [inputs, setInputs] = useState(""), [expanded, setExpanded] = useState(false);
  const output = useMemo(() => report && Object.hasOwn(report, "output") ? json(report.output) : undefined, [report]);
  useEffect(() => {
    const controller = new AbortController(); active.current = controller; setBusy(true);
    void api<ObservedJob>("jobs/observe", { method: "POST", body: { receiptId, monitorId: monitor.id, recordedOnly: true }, signal: controller.signal })
      .then(next => { if (!controller.signal.aborted) setReport(next); })
      .catch(error => { if (!controller.signal.aborted) setProblem(message(error)); })
      .finally(() => { if (active.current === controller) { active.current = undefined; setBusy(false); } });
    return () => { active.current?.abort(); active.current = undefined; };
  }, [receiptId, monitor.id]);

  async function observe(mode: "read" | "check" | "wait" | "waitForRecord") {
    if (active.current) return;
    const local = mode === "read" || mode === "waitForRecord";
    let args: unknown;
    try {
      if (!local && inputs.trim()) {
        args = JSON.parse(inputs); if (!args || Array.isArray(args) || typeof args !== "object") throw new Error();
      }
    } catch { setProblem("原步骤参数需要是 JSON 对象。"); return; }
    const controller = new AbortController();
    active.current = controller; setBusy(true); setProblem(""); setExpanded(false);
    setNotice(mode === "waitForRecord" ? "正在等待任务结果写入本地回执…" : "");
    try {
      const next = await api<ObservedJob>("jobs/observe", { method: "POST", signal: controller.signal, body: { receiptId, monitorId: monitor.id,
        ...(local ? { recordedOnly: true, ...(mode === "waitForRecord" && { waitMs: 30000 }) } : { refresh: true, ...(mode === "wait" && { save: true, waitMs: 30000 }),
          ...((args || statusUrl.trim()) && { context: { args, statusUrl: statusUrl.trim() || undefined } }) }) } });
      if (!controller.signal.aborted) { setReport(next); setNotice(""); }
    } catch (error) { if (!controller.signal.aborted) { setProblem(message(error)); setNotice(""); } }
    finally { if (active.current === controller) { active.current = undefined; setBusy(false); } }
  }
  function cancel() { active.current?.abort(); setNotice("已停止本次观测。"); }
  return <section className="form" aria-label="远端任务观测">
    <div className="row spread wrap"><strong>远端任务 · {jobTitle(monitor)}</strong><div className="row wrap">
      {openReceipt && <button type="button" className="button compact" onClick={openReceipt}>查看原调用回执</button>}
      <button type="button" className="button compact" onClick={back}>{openReceipt ? "返回任务列表" : "返回回执详情"}</button></div></div>
    <details className="details"><summary>监视器 ID</summary><code className="break-text">{monitor.id}</code></details>
    {monitor.method === "GET" && <details className="details"><summary>原查询上下文（可选）</summary>
      <div className="form"><label className="field">原状态地址<input type="password" autoComplete="off" spellCheck={false} value={statusUrl}
        disabled={busy} onChange={e => setStatusUrl(e.target.value)} /></label>
        <label className="field">原步骤参数（JSON）<textarea value={inputs} rows={3} autoComplete="off" spellCheck={false} disabled={busy} onChange={e => setInputs(e.target.value)} /></label></div>
    </details>}
    <div className="row wrap">
      {monitor.method === "GET" && <><button type="button" className="button primary" disabled={busy} onClick={() => void observe("check")}>核对远端状态</button>
        <button type="button" className="button" disabled={busy} onClick={() => void observe("wait")}>等待并保存（30 秒）</button></>}
      <button type="button" className="button" disabled={busy} onClick={() => void observe("read")}>读取已保存观测</button>
      {(report?.source !== "recorded" || !["completed", "failed"].includes(report.state)) &&
        <button type="button" className="button" disabled={busy} onClick={() => void observe("waitForRecord")}>等待回执结果（30 秒）</button>}
      {busy && <button type="button" className="button compact" onClick={cancel}>停止观测</button>}
    </div>
    {monitor.method !== "GET" && <p className="muted">此任务通过 POST 查询状态，可在此等候原执行进程写入结果。</p>}
    {problem && <p className="error" role="alert">{problem}</p>}
    {notice && <p className="muted" role="status">{notice}</p>}
    {report && <div className="form" role="status"><strong>{jobStateLabels[report.state]}</strong>
      <dl className="receipt-facts"><dt>来源</dt><dd>{sources[report.source]}</dd>
        {report.observedAt && <><dt>观测时间</dt><dd>{new Date(report.observedAt).toLocaleString()}</dd></>}
        {report.nextCheckAt !== undefined && <><dt>下次可查</dt><dd>{new Date(report.nextCheckAt).toLocaleString()}</dd></>}</dl>
      {report.saved && <span className="muted">本次观测已保存。</span>}
      {report.receiptStorage === "session" && <span className="muted">任务记录位于当前会话中。</span>}
      {report.saveError && <p className="error" role="alert">本次观测未能保存（{report.saveStatus}）。{report.saveError}</p>}
      {report.waitExpired && <span className="muted">本次等待已到期。</span>}
      {report.pollLimitReached && <span className="muted">已达到此任务的轮询次数上限。</span>}
      {report.error && <p className="receipt-message">{report.error}</p>}
      {output !== undefined && <><pre>{expanded || output.length <= 16000 ? output : output.slice(0,16000) + "…"}</pre>
        <div className="row wrap"><CopyButton value={output} label="复制任务结果" className="button compact" />
          {output.length > 16000 && <button type="button" className="button compact" onClick={() => setExpanded(!expanded)}>{expanded ? "收起结果" : "显示完整结果"}</button>}</div></>}
      {report.state === "completed" && report.outputAvailable === false && <span className="muted">已记录完成状态，回执中没有缓存结果正文。</span>}
    </div>}
  </section>;
}
