import { useEffect, useMemo, useState, type FormEvent } from "react";
import { LoaderCircle } from "lucide-react";
import type { ToolkitInstallation, ToolkitRemoval, ToolkitRemovalRequest } from "@everything-connect/daemon";
import { api, ApiError, message } from "./api.js";
import { useToolkitOperation } from "./ToolkitTransfer.js";

const statuses = { active: "已登记", removed: "已撤回", superseded: "已被新安装替换" } as const;

function reason(item: ToolkitRemoval["retained"][number], installations: ReadonlyMap<string, string>) {
  switch (item.reason) {
    case "preexisting": return "原有连接";
    case "changed": return "已编辑或同名重建";
    case "quarantined": return "仍在隔离区";
    case "dependency": return "工作流依赖 · " + item.requiredBy;
    case "shared": return "其他安装仍在使用 · " + (installations.get(item.requiredBy ?? "") ?? item.requiredBy);
  }
}

export function ToolkitInstallations({ initialId, updated }: { initialId?: string; updated: () => Promise<void> }) {
  const [history, setHistory] = useState(false), [reload, setReload] = useState(0);
  const [items, setItems] = useState<ToolkitInstallation[]>([]), [id, setId] = useState(initialId ?? "");
  const [loading, setLoading] = useState(true), [loadError, setLoadError] = useState("");
  const [result, setResult] = useState<ToolkitRemoval>();
  const operation = useToolkitOperation("可重新预览以核对安装记录。", error => {
    if (error instanceof ApiError && error.status === 412) {
      setReload(value => value + 1);
      return "安装记录或工作流依赖已变化，请重新预览。";
    }
    return message(error);
  });
  useEffect(() => {
    const controller = new AbortController(), signal = controller.signal;
    setLoading(true); setLoadError("");
    void api<ToolkitInstallation[]>("toolkits/installations" + (history ? "?history=true" : ""), { signal }).then(entries => {
      if (signal.aborted) return;
      setItems(entries);
      setId(current => entries.some(item => item.id === current) ? current : entries[0]?.id ?? "");
    }).catch(error => { if (!signal.aborted) setLoadError(message(error)); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [history, reload]);

  const selected = items.find(item => item.id === id), preview = result?.installationId === id ? result : undefined;
  const applying = !!preview && !preview.applied && !preview.alreadyRemoved && selected?.status === "active";
  const roots = useMemo(() => new Map(items.map(item => [item.id, item.rootId])), [items]);
  const busy = loading || operation.busy;
  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || loadError || !selected || selected.status === "superseded") return;
    const request: ToolkitRemovalRequest = { installationId: selected.id, apply: applying,
      ...(applying && preview && { expectedPlanRevision: preview.planRevision }) };
    setResult(undefined);
    void operation.run<ToolkitRemoval>("toolkits/uninstall", request, next => {
      setResult(next);
      if (next.applied || next.alreadyRemoved) {
        setHistory(true); setReload(value => value + 1);
        void updated();
      }
    });
  }
  return <form className="form" onSubmit={submit}>
    <div className="row wrap"><label className="row"><input type="checkbox" checked={history} disabled={busy} onChange={event => {
      setHistory(event.target.checked); setResult(undefined); operation.clear();
    }} />包含历史记录</label>
      <button type="button" className="button compact" disabled={busy} onClick={() => {
        setReload(value => value + 1); setResult(undefined); operation.clear();
      }}>刷新记录</button></div>
    {loadError ? <p className="error" role="alert">{loadError}</p> : loading ? <p className="muted" role="status">正在读取安装记录…</p> : !items.length ?
      <p className="muted" role="status">暂无{history ? "" : "当前"}工具包安装记录。</p> :
      <label className="field">选择安装记录<select value={id} disabled={operation.busy} onChange={event => {
        setId(event.target.value); setResult(undefined); operation.clear();
      }}>{items.map(item => <option value={item.id} key={item.id}>{item.rootId} · {statuses[item.status]} · {new Date(item.installedAt).toLocaleString()} · {item.id.slice(0, 8)}</option>)}</select></label>}
    {selected && !loading && !loadError && <div className="form">
      <span className="muted">安装时新增 {selected.addedCount} 个，复用 {selected.packageCount - selected.addedCount} 个</span>
      <code className="break-text">{selected.id}</code>
      {preview && <div className="form" role="status">
        <strong>{preview.alreadyRemoved ? "已记录的撤回结果" : preview.applied ? "已撤回安装" : "撤回预览"} · {preview.rootId}</strong>
        {preview.removed.length ? <div>{preview.applied || preview.alreadyRemoved ? "已移除" : "将移除"}（{preview.removed.length}）<pre>{preview.removed.join("\n")}</pre></div> :
          <span className="muted">此次撤回只更新安装记录。</span>}
        {preview.retained.length > 0 && <div>保留（{preview.retained.length}）<pre>{preview.retained.map(item => item.id + "  ·  " + reason(item, roots)).join("\n")}</pre></div>}
        {preview.missing.length > 0 && <div>原本已缺失（{preview.missing.length}）<pre>{preview.missing.join("\n")}</pre></div>}
      </div>}
      <div className="row wrap">
        {selected.status !== "superseded" && <button className={applying ? "button danger" : "button primary"} disabled={operation.busy}>
          {operation.busy && <LoaderCircle size={16} className="spin" />}
          {operation.busy ? "正在处理" : applying ? "确认撤回安装" : selected.status === "removed" ? "查看撤回结果" : "预览撤回"}
        </button>}
        {operation.busy && <button type="button" className="button" onClick={operation.cancel} disabled={operation.stopping}>{operation.stopping ? "正在取消" : "取消操作"}</button>}
      </div>
    </div>}
    {operation.notice && <p className="muted" role="status">{operation.notice}</p>}
    {operation.problem && <p className="error" role="alert">{operation.problem}</p>}
  </form>;
}
