import { useEffect, useState } from "react";
import type { AuditEntry } from "@everything-connect/daemon";
import { getAudit, json, message } from "./api.js";
import { Badge, EvidenceList, safetyLabels, time } from "./ui.js";

export const auditLabels = { completed: "已完成", failed: "失败", blocked: "已拦截", "pending-approval": "待审批" };

export function CallAuditEntry({ item, showReceipt, expanded }: { item: AuditEntry; showReceipt?: (id: string) => void; expanded?: boolean }) {
  return <details className="audit-row" open={expanded || undefined}><summary>
    <time>{time(item.timestamp)}</time><span className="audit-name">{item.packageId} / {item.capabilityId}
      <small>{item.protocol.toUpperCase()} · {safetyLabels[item.safetyLevel]}{item.dryRun ? " · 安全预演" : ""}</small></span>
    <Badge tone={item.status === "completed" ? "mint" : item.status === "pending-approval" ? "amber" : "red"}>{auditLabels[item.status]}</Badge>
    </summary><div className="audit-details form">
      <dl className="receipt-facts"><dt>审计 ID</dt><dd className="mono">{item.id}</dd>
        {item.receiptId && <><dt>回执 ID</dt><dd className="mono">{item.receiptId}</dd></>}
        {item.status !== "pending-approval" && <><dt>保存位置</dt><dd>{item.auditSource === "writer-checkpoint" ? "独立审计记录（待补记）" : item.auditSource === "session" ? "当前会话" : "审计主库"}</dd></>}
        <dt>耗时</dt><dd>{Math.round(item.durationMs)} ms</dd></dl>
      {item.observedOutcome === "unknown" && <p className="warning">外部操作结果待核对。</p>}
      {item.receiptId && showReceipt && <button type="button" className="button compact" onClick={() => showReceipt(item.receiptId!)}>查看关联回执</button>}
      <p>{item.resultSummary}</p><pre>{json(item.args)}</pre><EvidenceList evidence={item.evidenceUsed} />
    </div></details>;
}

export function ReceiptAudit({ id, back }: { id: string; back: () => void }) {
  const [entries, setEntries] = useState<AuditEntry[]>(), [problem, setProblem] = useState(""), [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController(), signal = controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined, interval = 1000;
    async function read() {
      try {
        const snapshot = await getAudit({ receiptId: id, limit: 20 }, signal);
        if (signal.aborted) return;
        setEntries(snapshot.entries); setProblem("");
        if (snapshot.entries.some(e => e.auditSource || e.status === "pending-approval")) {
          timer = setTimeout(() => void read(), interval);
          interval = Math.min(10000, interval * 2);
        }
      } catch (error) { if (!signal.aborted) setProblem(message(error)); }
    }
    void read(); return () => { controller.abort(); clearTimeout(timer); };
  }, [id, reload]);
  return <section className="form" aria-label="关联调用审计">
    <div className="row spread wrap"><h3>关联调用审计</h3>
      <button type="button" className="button compact" onClick={() => setReload(n => n + 1)}>刷新审计</button></div>
    {problem && <p className="error" role="alert">{problem}</p>}
    {!problem && !entries && <p className="muted" role="status">正在读取审计记录…</p>}
    {!problem && entries?.length === 0 && <p className="muted" role="status">当前保留的历史中没有与这张回执关联的审计记录。</p>}
    {entries?.map(entry => <CallAuditEntry key={entry.id} item={entry} expanded />)}
    <button type="button" className="button compact" onClick={back}>返回回执详情</button>
  </section>;
}
