import { useEffect, useRef, useState, type FormEvent } from "react";
import { LoaderCircle } from "lucide-react";
import type { ToolkitInstallation, ToolkitRollbackPoint, ToolkitUpgrade, ToolkitUpgradeRequest } from "@everything-connect/daemon";
import { api, ApiError, message } from "./api.js";
import { DirectoryField } from "./ToolkitDirectoryField.js";
import { retainedPackageReason } from "./ToolkitTransfer.js";
import { useToolkitOperation } from "./useToolkitOperation.js";
import { AffectedReceiptButton, ToolkitMembership } from "./ToolkitMembership.js";

function UpgradeDetails({ result, roots }: { result: ToolkitUpgrade; roots: ReadonlyMap<string, string> }) {
  const current = result.installationId === result.fromInstallationId;
  const restore = !!result.restoresInstallationId;
  const title = result.alreadyApplied ? (restore ? "已记录的回退结果" : "已记录的升级结果") : current ? "当前安装已是所选版本" :
    result.applied ? (restore ? "已回退" : "已升级") : (restore ? "回退预览" : "升级预览");
  return <div className="form" role="status">
    <strong>{title} · {result.rootId}</strong>
    {result.rollbackPoint && <span className="muted">{result.applied ? "提交时已保留" : "将保留"} {result.rollbackPoint.packageCount} 个切换前的连接定义</span>}
    {result.added.length > 0 && <div>{result.applied ? "已新增" : "将新增"}（{result.added.length}）<pre>{result.added.join("\n")}</pre></div>}
    {result.updated.map(change => <div key={change.id}>
      <strong>{change.id}</strong> <span className="muted">{change.fromVersion} → {change.toVersion}</span>
      {change.addedCapabilities.length > 0 && <div>新增能力 · {change.addedCapabilities.join("、")}</div>}
      {change.changedCapabilities.length > 0 && <div>变更能力 · {change.changedCapabilities.join("、")}</div>}
      {change.removedCapabilities.length > 0 && <div>移除能力 · {change.removedCapabilities.join("、")}</div>}
      {change.enabledProtocols.length > 0 && <div>开启协议 · {change.enabledProtocols.join("、").toUpperCase()}</div>}
      {change.disabledProtocols.length > 0 && <div>关闭协议 · {change.disabledProtocols.join("、").toUpperCase()}</div>}
    </div>)}
    {result.removed.length > 0 && <div>{result.applied ? "已移除" : "将移除"}（{result.removed.length}）<pre>{result.removed.join("\n")}</pre></div>}
    {result.reused.length > 0 && <div>复用连接（{result.reused.length}）<pre>{result.reused.join("\n")}</pre></div>}
    {result.retained.length > 0 && <div>保留旧版连接（{result.retained.length}）<pre>{result.retained.map(item => item.id + "  ·  " + retainedPackageReason(item, roots)).join("\n")}</pre></div>}
    {result.missing.length > 0 && <div>原本已缺失（{result.missing.length}）<pre>{result.missing.join("\n")}</pre></div>}
  </div>;
}

export function ToolkitUpgradeView({ installation, initialPoint, roots, back, updated }: { installation: ToolkitInstallation; initialPoint?: ToolkitRollbackPoint; roots: ReadonlyMap<string, string>;
  back: (id: string) => void; updated: () => Promise<void> }) {
  const rollback = !!initialPoint, historical = !rollback && installation.status === "superseded";
  const [sourceDir, setSourceDir] = useState(""), [result, setResult] = useState<ToolkitUpgrade>();
  const [verifyId, setVerifyId] = useState<string>();
  const [reading, setReading] = useState(historical), [readProblem, setReadProblem] = useState("");
  const [keepPrevious, setKeepPrevious] = useState(false), [point, setPoint] = useState(initialPoint);
  const [pointRefresh, setPointRefresh] = useState(0);
  const [confirmDiscard, setConfirmDiscard] = useState(false), [discarding, setDiscarding] = useState(false), [pointNotice, setPointNotice] = useState("");
  const discardController = useRef<AbortController>(undefined);
  useEffect(() => () => discardController.current?.abort(), []);
  const operation = useToolkitOperation("可在安装记录中核对版本变更结果。", error => {
    if (rollback && error instanceof ApiError && (error.status === 409 || error.status === 412)) setPointRefresh(value => value + 1);
    if (error instanceof ApiError && error.status === 412) return rollback ? "安装记录或工作流已变化，请重新预览回退。" : "工具包、安装记录或工作流已变化，请重新校验升级。";
    if (rollback && error instanceof ApiError && error.status === 409 && error.message.includes("Previous definition unavailable")) return "本地缺少上一版的完整定义，请选择原版工具包目录。";
    return message(error);
  });
  useEffect(() => {
    if (!rollback || !pointRefresh) return;
    const controller = new AbortController(), signal = controller.signal;
    void api<ToolkitRollbackPoint>("toolkits/installations/" + encodeURIComponent(installation.id) + "/rollback-point", { signal })
      .then(value => { if (!signal.aborted) setPoint(value); }).catch(error => { if (!signal.aborted) setReadProblem(message(error)); });
    return () => controller.abort();
  }, [installation.id, rollback, pointRefresh]);
  useEffect(() => {
    if (!historical) return;
    const controller = new AbortController(), signal = controller.signal;
    void api<ToolkitUpgrade>("toolkits/upgrade", { method: "POST", body: { installationId: installation.id }, signal })
      .then(value => { if (!signal.aborted) setResult(value); }).catch(error => {
        if (!signal.aborted) setReadProblem(error instanceof ApiError && error.status === 404 ? "此安装没有已提交的版本变更回执。" : message(error));
      }).finally(() => { if (!signal.aborted) setReading(false); });
    return () => controller.abort();
  }, [installation.id, historical]);
  const committed = !!result?.applied && result.installationId !== installation.id;
  const applying = !!result && !result.applied && !result.installationId;
  const busy = operation.busy || discarding;
  function clearPlan() { setResult(undefined); setConfirmDiscard(false); setPointNotice(""); operation.clear(); }
  async function discard() {
    if (!point?.retained || busy || discardController.current) return;
    const controller = new AbortController();
    discardController.current = controller; setDiscarding(true); clearPlan();
    try {
      const next = await api<ToolkitRollbackPoint>("toolkits/installations/" + encodeURIComponent(installation.id) + "/rollback-point",
        { method: "DELETE", signal: controller.signal });
      if (!controller.signal.aborted) { setPoint(next); setPointNotice("已释放本地还原点。"); }
    } catch (error) { if (!controller.signal.aborted) operation.setProblem(message(error)); }
    finally { if (!controller.signal.aborted) { discardController.current = undefined; setDiscarding(false); } }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || confirmDiscard || historical || committed || (!rollback && !sourceDir.trim())) return;
    const body: ToolkitUpgradeRequest = { installationId: installation.id, sourceDir: sourceDir.trim() || undefined, apply: applying, keepPrevious,
      ...(applying && result && { expectedPlanRevision: result.planRevision, expectedToolkitRevision: result.toolkitRevision }) };
    clearPlan();
    void operation.run<ToolkitUpgrade>(rollback ? "toolkits/rollback" : "toolkits/upgrade", body, next => {
      setResult(next);
      if (next.applied) void updated();
    });
  }
  const successor = committed && result?.installationId;
  if (verifyId) return <ToolkitMembership id={verifyId} back={() => {
    setVerifyId(undefined); clearPlan(); if (rollback) setPointRefresh(value => value + 1);
  }} />;
  return <form className="form" onSubmit={submit}>
    <strong>{historical ? "版本记录" : rollback ? "回退上一版" : "升级工具包"} · {installation.rootId}</strong>
    <code className="break-text">{installation.id}</code>
    {point && !committed && <div className="form">
      <span className="muted">上一版安装</span><code className="break-text">{point.previousInstallationId}</code>
      {point.retained ? <div className="row wrap"><span>本地还原点 · {point.packageCount} 个包 · {point.definitionBytes.toLocaleString()} 字节</span>
        {confirmDiscard ? <>
          <button className="button compact danger" type="button" disabled={busy} onClick={() => void discard()}>确认释放已保存的定义</button>
          <button className="button compact" type="button" onClick={() => setConfirmDiscard(false)}>取消释放</button>
        </> : <button className="button compact" type="button" disabled={busy} onClick={() => { clearPlan(); setConfirmDiscard(true); }}>释放本地还原点</button>}
      </div> : <span className="muted">可从仍与上一版匹配的连接定义或原版工具包恢复。</span>}
    </div>}
    {!historical && !committed && <>
      <DirectoryField label={rollback ? "原版工具包目录（可选）" : "新版工具包目录"} source required={!rollback} busy={busy} value={sourceDir}
        change={value => { setSourceDir(value); clearPlan(); }} report={operation.setProblem} />
      <label className="row"><input type="checkbox" checked={keepPrevious} disabled={busy} onChange={event => { setKeepPrevious(event.target.checked); clearPlan(); }} />
        保留当前版定义以便离线回退</label>
    </>}
    {reading && <span role="status" className="muted">正在读取版本回执…</span>}
    {result && <UpgradeDetails result={result} roots={roots} />}
    <div className="row wrap">
      {!historical && !committed && <button className={applying ? "button danger" : "button primary"} disabled={busy || confirmDiscard || (!rollback && !sourceDir.trim())}>
        {operation.busy && <LoaderCircle size={16} className="spin" />}{operation.busy ? "正在处理" : applying ? (rollback ? "确认回退安装" : "确认升级安装") : rollback ? "预览回退" : "校验并预览升级"}
      </button>}
      {operation.busy && <button type="button" className="button" onClick={operation.cancel} disabled={operation.stopping}>{operation.stopping ? "正在取消" : "取消操作"}</button>}
      {successor && <button type="button" className="button primary" onClick={() => back(successor)}>{result?.restoresInstallationId ? "查看恢复后的安装" : "查看新版安装"}</button>}
      <button type="button" className="button" disabled={busy} onClick={() => back(installation.id)}>返回安装记录</button>
    </div>
    {operation.notice && <p className="muted" role="status">{operation.notice}</p>}
    {pointNotice && <p className="muted" role="status">{pointNotice}</p>}
    {(operation.problem || readProblem) && <p className="error" role="alert">{operation.problem || readProblem}</p>}
    <AffectedReceiptButton id={operation.affectedInstallationId} open={setVerifyId} />
  </form>;
}
