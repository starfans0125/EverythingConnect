import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { JobHandlePage, JobHandleQuery, JobHistoryItem, JobHistoryPage } from "@everything-connect/daemon";
import { api, ApiError, message } from "./api.js";
import { jobStateLabels, RemoteJob } from "./ReceiptJobs.js";

const filters = { open: "未记录终态", all: "全部状态", accepted: jobStateLabels.accepted, pending: jobStateLabels.pending,
  unavailable: jobStateLabels.unavailable, completed: jobStateLabels.completed, failed: jobStateLabels.failed, handles: "服务编号记录（含旧版）" };
const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

export function JobHistory({ active, openReceipt }: { active: boolean; openReceipt: (id: string) => void }) {
  const [state, setState] = useState<keyof typeof filters>("open"), [handle, setHandle] = useState(""), [pkg, setPkg] = useState(""), [cap, setCap] = useState("");
  const [query, setQuery] = useState<JobHandleQuery & { state: keyof typeof filters }>({ state: "open" }), [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [page, setPage] = useState<JobHistoryPage | JobHandlePage>(), [problem, setProblem] = useState(""), [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<JobHistoryItem>();
  const cursor = cursors.at(-1);
  useEffect(() => {
    if (!active || selected) return;
    const controller = new AbortController(); setPage(undefined); setProblem("");
    const { state: scope, ...rest } = query;
    void api<JobHistoryPage | JobHandlePage>(scope === "handles" ? "jobs/handles" : "jobs/search", { method: "POST",
      body: { ...rest, ...(scope !== "handles" && { state: scope }), cursor, limit: 20 }, signal: controller.signal })
      .then(next => { if (!controller.signal.aborted) setPage(next); })
      .catch(error => { if (!controller.signal.aborted) setProblem(error instanceof ApiError && error.status === 409 ? "分页起点已变化，请重新查询。" : message(error)); });
    return () => controller.abort();
  }, [active, query, cursor, reload, selected]);

  if (!active) return null;
  if (selected) return <RemoteJob key={selected.monitorId} receiptId={selected.receiptId} monitor={{ ...selected, id: selected.monitorId }}
    openReceipt={() => { setSelected(undefined); openReceipt(selected.receiptId); }} back={() => setSelected(undefined)} />;
  function search() {
    setCursors([undefined]); setQuery({ state, handle: handle || undefined, packageId: pkg.trim() || undefined, capabilityId: cap.trim() || undefined });
  }
  return <section className="form" aria-label="异步任务列表">
    <form className="form" onSubmit={event => { event.preventDefault(); search(); }}>
      <label className="field">查找范围<select value={state} onChange={e => setState(e.target.value as keyof typeof filters)}>
        {Object.entries(filters).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label className="field">服务任务编号<input value={handle} autoComplete="off" spellCheck={false} onChange={e => setHandle(e.target.value)} /></label>
      <details className="details"><summary>按执行步骤筛选</summary><div className="form">
        <label className="field">执行包 ID<input value={pkg} onChange={e => setPkg(e.target.value)} spellCheck={false} /></label>
        <label className="field">能力 ID<input value={cap} onChange={e => setCap(e.target.value)} spellCheck={false} /></label>
      </div></details>
      <div className="row"><button type="submit" className="button primary">查询任务</button></div>
    </form>
    {problem ? <div className="form"><p className="error" role="alert">{problem}</p><button type="button" className="button compact"
      onClick={() => { setCursors([undefined]); setReload(n => n + 1); }}>重新查询</button></div> :
      !page ? <p className="muted" role="status">正在读取任务记录…</p> : <>
        {page.items.length === 0 && !page.unreadable?.length && <p className="muted">没有符合条件的任务记录。</p>}
        <div>{page.items.map(job => <button key={"monitorId" in job ? job.monitorId : JSON.stringify([job.receiptId, job.packageId, job.capabilityId, job.steps, job.handle])}
          type="button" className="receipt-row" onClick={() => "monitorId" in job ? setSelected(job) : openReceipt(job.receiptId)}>
          <span className="audit-name">{job.packageId} / {job.capabilityId}{(job.handle !== undefined || job.steps.length > 0) &&
            <small>{[job.handle, job.steps.join(" / ")].filter(v => v !== undefined && v !== "").join(" · ")}</small>}
            <small>回执创建于 {date.format(new Date(job.receiptCreatedAt))}</small></span>
          <span>{"state" in job ? jobStateLabels[job.state] : "查看回执"}</span><ChevronRight size={14} /></button>)}</div>
        {page.unreadable?.map(issue => <div className="form" key={"monitorId" in issue ? issue.monitorId : issue.receiptId + "/" + issue.ordinal}><span role="alert" className="error">这条任务记录无法校验。</span>
          <button type="button" className="button compact" onClick={() => openReceipt(issue.receiptId)}>查看关联回执</button></div>)}
      </>}
    {(cursors.length > 1 || page?.nextCursor) && <div className="row spread">
      <button type="button" className="button compact" disabled={cursors.length === 1 || !page} onClick={() => setCursors(values => values.slice(0,-1))}>上一页</button>
      <span className="muted">第 {cursors.length} 页</span>
      <button type="button" className="button compact" disabled={!page?.nextCursor} onClick={() => { if (page?.nextCursor) setCursors(values => [...values, page.nextCursor]); }}>下一页</button>
    </div>}
  </section>;
}
