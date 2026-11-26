import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import type { InstallationVerification } from "@everything-connect/daemon";
import { api, ApiError, message } from "./api.js";
import { useToolkitOperation } from "./useToolkitOperation.js";

const actionLabels = { restore: "恢复缺失项", correct: "更正成员记录", remove: "移除多余项", clear: "清除失效的差异标记" } as const;
const pageSize = 30;

export function AffectedReceiptButton({ id, open }: { id?: string; open: (id: string) => void }) {
  if (!id) return null;
  return <button type="button" className="button compact" onClick={() => open(id)}>检查受影响的回执</button>;
}

export function ToolkitMembership({ id, back }: { id: string; back: () => void }) {
  const [report, setReport] = useState<InstallationVerification>(), [reload, setReload] = useState(0), [page, setPage] = useState(0);
  const [reading, setReading] = useState(true), [readError, setReadError] = useState("");
  const operation = useToolkitOperation("可再次校验成员以核对修复结果。", error => {
    if (error instanceof ApiError && error.status === 412) {
      refresh();
      return "回执在预览后已变化，请核对最新差异。";
    }
    return message(error);
  });
  function refresh() {
    setPage(0); setReport(undefined); setReadError(""); setReading(true); setReload(current => current + 1);
  }
  useEffect(() => {
    const controller = new AbortController(), signal = controller.signal;
    void api<InstallationVerification>("toolkits/verify-installation", { method: "POST", body: { installationId: id }, signal })
      .then(result => { if (!signal.aborted) setReport(result); })
      .catch(error => { if (!signal.aborted) setReadError(message(error)); })
      .finally(() => { if (!signal.aborted) setReading(false); });
    return () => controller.abort();
  }, [id, reload]);
  function repair() {
    if (report?.status !== "repairable" || operation.busy) return;
    const body = { installationId: id, repair: true, expectedPlanRevision: report.planRevision };
    setReport(undefined); setPage(0);
    void operation.run<InstallationVerification>("toolkits/verify-installation", body, setReport);
  }
  const busy = reading || operation.busy;
  const title = report?.repaired ? "回执成员已修复" : report?.status === "verified" ? "回执成员校验通过" :
    report?.status === "repairable" ? "发现可修复的成员差异" : "无法自动修复";
  const changes = report?.changes ?? [];
  return <section className="form" aria-label="安装回执校验">
    <strong>安装回执校验{report && " · " + report.rootId}</strong>
    <code className="break-text">{id}</code>
    {busy && <span className="row muted" role="status"><LoaderCircle size={16} className="spin" />{reading ? "正在校验成员…" : "正在修复回执…"}</span>}
    {report && <div className="form" role="status">
      <strong>{title}</strong>
      <span className="muted">记录应有 {report.expectedCount} 项，现有 {report.observedCount} 项 · {report.verification === "ownership-digest" ? "成员与归属摘要" : "旧格式成员摘要"}</span>
      {changes.length > 0 && <div><span>{report.repaired ? "已处理的差异" : "已定位的差异"}（{changes.length}）</span>
        <pre>{changes.slice(page * pageSize, (page + 1) * pageSize).map(item => actionLabels[item.action] + " · " + item.packageId).join("\n")}</pre>
        {changes.length > pageSize && <nav className="row wrap" aria-label="成员差异分页">
          <button type="button" className="button compact" disabled={!page} onClick={() => setPage(value => value - 1)}>上一页</button>
          <span>{page + 1} / {Math.ceil(changes.length / pageSize)}</span>
          <button type="button" className="button compact" disabled={(page + 1) * pageSize >= changes.length} onClick={() => setPage(value => value + 1)}>下一页</button>
        </nav>}
      </div>}
      {report.status === "unrecoverable" && <span>{report.installationStatus === "active" ? "现有证据无法还原完整的原始成员记录。" : "历史安装回执保留原状。"}</span>}
    </div>}
    <div className="row wrap">
      {report?.status === "repairable" && <button type="button" className="button primary" disabled={busy} onClick={repair}>按预览修复回执</button>}
      {operation.busy && <button type="button" className="button" disabled={operation.stopping} onClick={operation.cancel}>{operation.stopping ? "正在取消" : "取消修复"}</button>}
      <button type="button" className="button" disabled={busy} onClick={() => { operation.clear(); refresh(); }}>重新校验</button>
      <button type="button" className="button" disabled={operation.busy} onClick={back}>返回</button>
    </div>
    {operation.notice && <p className="muted" role="status">{operation.notice}</p>}
    {(readError || operation.problem) && <p className="error" role="alert">{readError || operation.problem}</p>}
  </section>;
}
