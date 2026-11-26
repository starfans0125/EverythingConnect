import { useEffect, useState } from "react";
import type { InstallationRepairReceipt, InstallationVerification } from "@everything-connect/daemon";
import { api, ApiError, message } from "./api.js";

const actionLabels = { restore: "恢复缺失项", correct: "更正成员记录", remove: "移除多余项", clear: "清除失效的差异标记" } as const;
const pageSize = 30;

export function MembershipChanges({ changes, completed }: { changes: InstallationVerification["changes"]; completed: boolean }) {
  const [page, setPage] = useState(0);
  if (!changes.length) return null;
  return <div><span>{completed ? "已处理的差异" : "已定位的差异"}（{changes.length}）</span>
    <pre>{changes.slice(page * pageSize, (page + 1) * pageSize).map(item => actionLabels[item.action] + " · " + item.packageId).join("\n")}</pre>
    {changes.length > pageSize && <nav className="row wrap" aria-label="成员差异分页">
      <button type="button" className="button compact" disabled={!page} onClick={() => setPage(value => value - 1)}>上一页</button>
      <span>{page + 1} / {Math.ceil(changes.length / pageSize)}</span>
      <button type="button" className="button compact" disabled={(page + 1) * pageSize >= changes.length} onClick={() => setPage(value => value + 1)}>下一页</button>
    </nav>}
  </div>;
}

type HistoryState = { receipt: InstallationRepairReceipt } | { missing: string } | { error: string };
export function ToolkitRepairHistory({ id, initialPlan, back }: { id: string; initialPlan?: string; back: () => void }) {
  const [plan, setPlan] = useState(initialPlan), [reload, setReload] = useState(0), [state, setState] = useState<HistoryState>();
  useEffect(() => {
    const controller = new AbortController(), signal = controller.signal;
    const query = plan ? "?" + new URLSearchParams({ planRevision: plan }) : "";
    void api<InstallationRepairReceipt>("toolkits/installations/" + encodeURIComponent(id) + "/repair-receipt" + query, { signal })
      .then(receipt => { if (!signal.aborted) setState({ receipt }); }).catch(error => {
        if (signal.aborted) return;
        setState(error instanceof ApiError && error.status === 404 ?
          { missing: plan ? "找不到该计划对应的修复记录。" : "此安装暂无已提交的修复记录。" } : { error: message(error) });
      });
    return () => controller.abort();
  }, [id, plan, reload]);
  function read(next?: string) { setState(undefined); setPlan(next); setReload(n => n + 1); }
  const receipt = state && "receipt" in state ? state.receipt : undefined;
  return <section className="form" aria-label="已提交的修复记录">
    <strong>{receipt ? "第 " + receipt.sequence + " 笔修复 · " + receipt.rootId : "已提交的修复记录"}</strong>
    <code className="break-text">{id}</code>
    {!state && <span className="muted" role="status">正在读取修复记录…</span>}
    {state && "missing" in state && <span className="muted" role="status">{state.missing}</span>}
    {state && "error" in state && <p className="error" role="alert">{state.error}</p>}
    {receipt && <div className="form" role="status">
      <time className="muted" dateTime={receipt.completedAt}>提交于 {new Date(receipt.completedAt).toLocaleString()}</time>
      <span>成员记录 {receipt.beforeCount} 项 → {receipt.afterCount} 项</span>
      {receipt.originalToolkit && <span>提交时已匹配原版工具包的 {receipt.originalToolkit.matchedDefinitions} 个定义</span>}
      {receipt.membershipBackup && <span>提交时已核对备份中的 {receipt.membershipBackup.matchedMembers} 项成员归属</span>}
      <MembershipChanges key={receipt.receiptRevision} changes={receipt.changes} completed />
      <details className="details"><summary>校验摘要</summary>
        <div className="form"><span>原计划</span><code className="break-text">{receipt.planRevision}</code>
          <span>修复记录</span><code className="break-text">{receipt.receiptRevision}</code>
          {receipt.membershipBackup && <><span>成员备份</span><code className="break-text">{receipt.membershipBackup.backupRevision}</code></>}</div>
      </details>
    </div>}
    <div className="row wrap">
      {receipt?.previousPlanRevision && <button type="button" className="button" onClick={() => read(receipt.previousPlanRevision)}>上一笔修复</button>}
      <button type="button" className="button" disabled={!state} onClick={() => read()}>读取最近一次</button>
      <button type="button" className="button" onClick={back}>返回成员校验</button>
    </div>
  </section>;
}
