import { useEffect, useState, type FormEvent } from "react";
import { LoaderCircle } from "lucide-react";
import type { ToolkitInstallation, ToolkitUpgrade, ToolkitUpgradeRequest } from "@everything-connect/daemon";
import { api, ApiError, message } from "./api.js";
import { DirectoryField, retainedPackageReason, useToolkitOperation } from "./ToolkitTransfer.js";

function UpgradeDetails({ result, roots }: { result: ToolkitUpgrade; roots: ReadonlyMap<string, string> }) {
  const current = result.installationId === result.fromInstallationId;
  return <div className="form" role="status">
    <strong>{result.alreadyApplied ? "已记录的升级结果" : current ? "当前安装已是所选版本" : result.applied ? "已升级" : "升级预览"} · {result.rootId}</strong>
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

export function ToolkitUpgradeView({ installation, roots, back, updated }: { installation: ToolkitInstallation; roots: ReadonlyMap<string, string>;
  back: (id: string) => void; updated: () => Promise<void> }) {
  const historical = installation.status === "superseded";
  const [sourceDir, setSourceDir] = useState(""), [result, setResult] = useState<ToolkitUpgrade>();
  const [reading, setReading] = useState(historical), [readProblem, setReadProblem] = useState("");
  const operation = useToolkitOperation("可在安装记录中核对升级结果。", error =>
    error instanceof ApiError && error.status === 412 ? "工具包、安装记录或工作流已变化，请重新校验升级。" : message(error));
  useEffect(() => {
    if (!historical) return;
    const controller = new AbortController(), signal = controller.signal;
    void api<ToolkitUpgrade>("toolkits/upgrade", { method: "POST", body: { installationId: installation.id }, signal })
      .then(value => { if (!signal.aborted) setResult(value); }).catch(error => {
        if (!signal.aborted) setReadProblem(error instanceof ApiError && error.status === 404 ? "此安装没有已提交的升级回执。" : message(error));
      }).finally(() => { if (!signal.aborted) setReading(false); });
    return () => controller.abort();
  }, [installation.id, historical]);
  const committed = !!result?.applied && result.installationId !== installation.id;
  const applying = !!result && !result.applied && !result.installationId;
  function submit(event: FormEvent) {
    event.preventDefault();
    if (operation.busy || historical || committed || !sourceDir.trim()) return;
    const body: ToolkitUpgradeRequest = { installationId: installation.id, sourceDir: sourceDir.trim(), apply: applying,
      ...(applying && result && { expectedPlanRevision: result.planRevision, expectedToolkitRevision: result.toolkitRevision }) };
    setResult(undefined);
    void operation.run<ToolkitUpgrade>("toolkits/upgrade", body, next => {
      setResult(next);
      if (next.applied) void updated();
    });
  }
  const successor = committed && result?.installationId;
  return <form className="form" onSubmit={submit}>
    <strong>{historical ? "升级记录" : "升级工具包"} · {installation.rootId}</strong>
    <code className="break-text">{installation.id}</code>
    {!historical && !committed && <DirectoryField label="新版工具包目录" source busy={operation.busy} value={sourceDir}
      change={value => { setSourceDir(value); setResult(undefined); operation.clear(); }} report={operation.setProblem} />}
    {reading && <span role="status" className="muted">正在读取升级回执…</span>}
    {result && <UpgradeDetails result={result} roots={roots} />}
    <div className="row wrap">
      {!historical && !committed && <button className={applying ? "button danger" : "button primary"} disabled={operation.busy || !sourceDir.trim()}>
        {operation.busy && <LoaderCircle size={16} className="spin" />}{operation.busy ? "正在处理" : applying ? "确认升级安装" : "校验并预览升级"}
      </button>}
      {operation.busy && <button type="button" className="button" onClick={operation.cancel} disabled={operation.stopping}>{operation.stopping ? "正在取消" : "取消操作"}</button>}
      {successor && <button type="button" className="button primary" onClick={() => back(successor)}>查看新版安装</button>}
      <button type="button" className="button" disabled={operation.busy} onClick={() => back(installation.id)}>返回安装记录</button>
    </div>
    {operation.notice && <p className="muted" role="status">{operation.notice}</p>}
    {(operation.problem || readProblem) && <p className="error" role="alert">{operation.problem || readProblem}</p>}
  </form>;
}
