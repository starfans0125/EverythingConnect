import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import type { InstallationVerification } from "@everything-connect/daemon";
import { api, ApiError, message } from "./api.js";
import { useToolkitOperation } from "./useToolkitOperation.js";
import { DirectoryField, ToolkitPathField } from "./ToolkitDirectoryField.js";
import { ToolkitMembershipExport } from "./ToolkitMembershipExport.js";
import { MembershipChanges, ToolkitRepairHistory } from "./ToolkitRepairHistory.js";

export function AffectedReceiptButton({ id, open }: { id?: string; open: (id: string) => void }) {
  if (!id) return null;
  return <button type="button" className="button compact" onClick={() => open(id)}>检查受影响的回执</button>;
}

export function ToolkitMembership({ id, back }: { id: string; back: () => void }) {
  const [report, setReport] = useState<InstallationVerification>(), [reload, setReload] = useState(0), [history, setHistory] = useState<{ plan?: string }>();
  const [reading, setReading] = useState(true), [readError, setReadError] = useState("");
  const [sourceDir, setSourceDir] = useState(""), [backupFile, setBackupFile] = useState("");
  const [repairing, setRepairing] = useState(false), [exporting, setExporting] = useState(false);
  const evidence = { sourceDir: sourceDir.trim() || undefined, backupFile: backupFile.trim() || undefined };
  const operation = useToolkitOperation("可再次校验成员以核对修复结果。", error => {
    if (error instanceof ApiError && error.status === 412) {
      if (evidence.backupFile) return "回执或所选文件在预览后已变化，请重新校验。";
      if (evidence.sourceDir) return "回执或原版工具包在预览后已变化，请重新校验原版工具包。";
      refresh();
      return "回执在预览后已变化，请核对最新差异。";
    }
    if (error instanceof ApiError && /backup/i.test(error.message)) {
      if (error.status === 422) return "成员备份文件无法完整校验。" + error.message;
      if (error.status === 409 && error.message.includes("no independent ownership digest")) return "这份旧格式回执缺少原始归属摘要，无法用成员备份核对。";
      if (error.status === 409) return "成员备份与这份安装的原始归属摘要不匹配。";
    }
    if (evidence.sourceDir && error instanceof ApiError && error.status === 422) return "原版工具包完整性校验失败。" + error.message;
    if (error instanceof ApiError && error.status === 409 && error.message.includes("Original toolkit")) return "原版工具包与这份安装记录不匹配。";
    return message(error);
  });
  function refresh() {
    setReport(undefined); setReadError(""); setReading(true); setReload(current => current + 1);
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
    const body = { installationId: id, repair: true, expectedPlanRevision: report.planRevision, ...evidence };
    setReport(undefined); setRepairing(true);
    void operation.run<InstallationVerification>("toolkits/verify-installation", body, setReport);
  }
  function clearPlan() { operation.clear(); setReadError(""); setReport(undefined); setRepairing(false); }
  function recheck() {
    clearPlan();
    if (!evidence.sourceDir && !evidence.backupFile) { refresh(); return; }
    void operation.run<InstallationVerification>("toolkits/verify-installation", { installationId: id, ...evidence }, setReport);
  }
  const busy = reading || operation.busy;
  const title = report?.alreadyRepaired ? "已找回修复记录，当前成员校验通过" : report?.repaired ? "回执成员已修复" : report?.status === "verified" ? "回执成员校验通过" :
    report?.status === "repairable" ? "发现可修复的成员差异" : "无法自动修复";
  if (history) return <ToolkitRepairHistory id={id} initialPlan={history.plan} back={() => setHistory(undefined)} />;
  if (exporting && report) return <ToolkitMembershipExport id={id} rootId={report.rootId} back={() => setExporting(false)} />;
  return <section className="form" aria-label="安装回执校验">
    <strong>安装回执校验{report && " · " + report.rootId}</strong>
    <code className="break-text">{id}</code>
    <DirectoryField label="原版工具包目录（可选）" source required={false} value={sourceDir} busy={busy} report={operation.setProblem}
      change={value => { setSourceDir(value); clearPlan(); }} />
    <ToolkitPathField kind="membership-backup" label="成员备份文件（可选）" required={false} value={backupFile} busy={busy} report={operation.setProblem}
      change={value => { setBackupFile(value); clearPlan(); }} />
    {busy && <span className="row muted" role="status"><LoaderCircle size={16} className="spin" />{operation.busy && repairing ? "正在修复回执…" : "正在校验成员…"}</span>}
    {report && <div className="form" role="status">
      <strong>{title}</strong>
      <span className="muted">记录应有 {report.expectedCount} 项，现有 {report.observedCount} 项 · {report.verification === "ownership-digest" ? "成员与归属摘要" : "旧格式成员摘要"}</span>
      {report.originalToolkit && <span className="muted">已匹配原版工具包的 {report.originalToolkit.matchedDefinitions} 个连接定义</span>}
      {report.membershipBackup && <span className="muted">已匹配成员备份中的 {report.membershipBackup.matchedMembers} 项原始归属</span>}
      <MembershipChanges key={report.planRevision} changes={report.changes} completed={report.repaired} />
      {report.status === "unrecoverable" && <span>{report.installationStatus !== "active" ? "历史安装回执保留原状。" :
        report.originalToolkit ? "原版定义已匹配，现有证据不足以还原全部归属。可继续校验成员备份。" : "本地证据不足，可选择原版工具包或成员备份继续校验。"}</span>}
    </div>}
    <div className="row wrap">
      {report?.status === "repairable" && <button type="button" className="button primary" disabled={busy} onClick={repair}>按预览修复回执</button>}
      {operation.busy && <button type="button" className="button" disabled={operation.stopping} onClick={operation.cancel}>{operation.stopping ? "正在取消" : repairing ? "取消修复" : "取消校验"}</button>}
      <button type="button" className={(evidence.sourceDir || evidence.backupFile) && !report ? "button primary" : "button"} disabled={busy} onClick={recheck}>
        {evidence.backupFile ? (evidence.sourceDir ? "校验原版与备份" : "校验成员备份") : evidence.sourceDir ? "校验原版工具包" : "重新校验"}
      </button>
      {report?.status === "verified" && report.verification === "ownership-digest" &&
        <button type="button" className="button" disabled={busy} onClick={() => setExporting(true)}>保存成员备份</button>}
      <button type="button" className="button" disabled={operation.busy} onClick={() => setHistory({ plan: report?.repairReceipt?.planRevision })}>
        {report?.repairReceipt ? "查看本次修复记录" : "修复记录"}
      </button>
      <button type="button" className="button" disabled={operation.busy} onClick={back}>返回</button>
    </div>
    {operation.notice && <p className="muted" role="status">{operation.notice}</p>}
    {(readError || operation.problem) && <p className="error" role="alert">{readError || operation.problem}</p>}
  </section>;
}
