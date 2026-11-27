import { useState } from "react";
import { Activity, CircleSlash2, ShieldAlert, ShieldCheck } from "lucide-react";
import { json, message, type AuditFilter } from "./api.js";
import { auditLabels, CallAuditEntry } from "./CallAuditView.js";
import { ReceiptBrowser, type ReceiptTarget } from "./ReceiptInspector.js";
import { Badge, PageHead, Tabs, time } from "./ui.js";
import type { Studio } from "./useStudio.js";

export type AuditSection = "approvals" | "calls" | "receipts";
type Decision = Studio["pending"][number];

const callStates = { ...auditLabels, active: "调用中" };
const auditProtocols = ["cli", "mcp", "acp", "openapi", "http", "studio"] as const;
const auditStatuses = ["completed", "failed", "blocked", "pending-approval"] as const;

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

export function AuditCenterView({ studio, section, setSection, receiptTarget, showReceipt }: {
  studio: Studio;
  section: AuditSection;
  setSection: (section: AuditSection) => void;
  receiptTarget?: { target?: ReceiptTarget; nonce: number };
  showReceipt: (target?: ReceiptTarget) => void;
}) {
  const { audit, auditFilter, auditError, auditLoading, changeAuditFilter } = studio;
  const live = auditFilter.status ? [] : studio.liveCalls.filter(event =>
    (!auditFilter.protocol || auditFilter.protocol === event.protocol) && !studio.pending.some(item => item.id === event.id));

  return <>
    <PageHead eyebrow="运行" title="审批与审计" actions={
      <Badge dot tone={studio.ws === "online" ? "mint" : ""}>{studio.ws === "online" ? "审计流在线" : "审计流未连接"}</Badge>
    } />

    <Tabs
      label="审批与审计视图"
      value={section}
      onChange={setSection}
      items={[
        { id: "approvals", label: "审批队列", count: studio.pending.length, tone: studio.pending.length ? "alert" : "" },
        { id: "calls", label: "调用审计" },
        { id: "receipts", label: "任务回执" },
      ]}
    />

    {section === "approvals" && (
      studio.pending.length > 0 ? (
        <div className="approval-grid">
          {studio.pending.map(item => <ApprovalDecision key={item.id} item={item} decide={studio.decide} />)}
        </div>
      ) : (
        <section className="surface approval-empty">
          <p className="inline-empty"><ShieldCheck size={16} />暂无待审批操作</p>
        </section>
      )
    )}

    {section === "calls" && (
      <section className="surface audit-panel-full" aria-label="调用审计">
        <div className="audit-toolbar">
          <div className="section-title"><Activity size={17} /><h2>调用审计流</h2></div>
          <div className="audit-filters">
            <label className="field">
              审计协议
              <select aria-label="审计协议" value={auditFilter.protocol ?? ""} onChange={event =>
                changeAuditFilter({ ...auditFilter, protocol: (event.target.value || undefined) as AuditFilter["protocol"] })}>
                <option value="">全部协议</option>
                {auditProtocols.map(protocol => <option key={protocol} value={protocol}>{protocol === "studio" ? "Studio" : protocol.toUpperCase()}</option>)}
              </select>
            </label>
            <label className="field">
              审计状态
              <select aria-label="审计状态" value={auditFilter.status ?? ""} onChange={event =>
                changeAuditFilter({ ...auditFilter, status: (event.target.value || undefined) as AuditFilter["status"] })}>
                <option value="">全部状态</option>
                {auditStatuses.map(status => <option key={status} value={status}>{callStates[status]}</option>)}
              </select>
            </label>
          </div>
        </div>
        {auditError && <p className="error" role="alert">{auditError}</p>}
        <div className="audit-list">
          {live.map(item => (
            <div className="audit-row live-row" key={item.id}>
              <time>{time(item.timestamp)}</time>
              <span className="audit-name">{item.packageId} / {item.capabilityId}</span>
              <Badge tone="cyan" dot>{callStates.active}</Badge>
            </div>
          ))}
          {audit.map(item => <CallAuditEntry key={item.id + ":" + item.entryRevision} item={item} showReceipt={id => showReceipt(id)} />)}
          {!audit.length && !live.length && !auditError && (
            <p className="inline-empty">
              {auditLoading ? "正在读取审计记录…" : auditFilter.protocol || auditFilter.status ? "没有符合筛选条件的调用记录" : "尚无调用记录"}
            </p>
          )}
        </div>
      </section>
    )}

    {section === "receipts" && (
      <section className="surface receipts-panel" aria-label="任务回执">
        <ReceiptBrowser key={receiptTarget?.nonce ?? 0} initial={receiptTarget?.target} />
      </section>
    )}
  </>;
}
