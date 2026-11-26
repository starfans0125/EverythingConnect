import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { LoaderCircle } from "lucide-react";
import type { InstallationPage, ToolkitInstallation, ToolkitRemoval, ToolkitRemovalRequest, ToolkitRollbackPoint } from "@everything-connect/daemon";
import { api, ApiError, message } from "./api.js";
import { retainedPackageReason } from "./ToolkitTransfer.js";
import { useToolkitOperation } from "./useToolkitOperation.js";
import { ToolkitUpgradeView } from "./ToolkitUpgrade.js";
import { AffectedReceiptButton, ToolkitMembership } from "./ToolkitMembership.js";

const statuses = { active: "已登记", removed: "已撤回", superseded: "已被新安装替换" } as const;

export function ToolkitInstallations({ initialId, updated }: { initialId?: string; updated: () => Promise<void> }) {
  const [history, setHistory] = useState(false), [reload, setReload] = useState(0);
  const [items, setItems] = useState<ToolkitInstallation[]>([]), [id, setId] = useState(initialId ?? "");
  const [pages, setPages] = useState<string[]>([]), [nextCursor, setNextCursor] = useState<string>();
  const cursor = pages.at(-1), focusId = useRef(initialId);
  const [loading, setLoading] = useState(true), [loadError, setLoadError] = useState("");
  const [result, setResult] = useState<ToolkitRemoval>();
  const [versionView, setVersionView] = useState<{ installation: ToolkitInstallation; point?: ToolkitRollbackPoint }>();
  const [verifyId, setVerifyId] = useState<string>();
  const [recovery, setRecovery] = useState<{ id: string; point?: ToolkitRollbackPoint; error?: string }>();
  const operation = useToolkitOperation("可重新预览以核对安装记录。", error => {
    if (error instanceof ApiError && error.status === 412) {
      focusId.current = id;
      setLoading(true);
      setReload(value => value + 1);
      return "安装记录或工作流依赖已变化，请重新预览。";
    }
    return message(error);
  });
  useEffect(() => {
    const controller = new AbortController(), signal = controller.signal;
    setLoading(true); setLoadError("");
    const params = new URLSearchParams({ limit: "30", history: String(history) });
    if (cursor) params.set("cursor", cursor);
    const preferred = focusId.current;
    void api<InstallationPage>("toolkits/installations?" + params, { signal }).then(async page => {
      let entries = page.items;
      if (preferred && !entries.some(item => item.id === preferred)) {
        const focused = await api<ToolkitInstallation>("toolkits/installations/" + encodeURIComponent(preferred), { signal });
        if (signal.aborted) return;
        if (!history && focused.status !== "active") { setHistory(true); return; }
        entries = [focused, ...entries];
      }
      if (signal.aborted) return;
      focusId.current = undefined;
      setNextCursor(page.nextCursor);
      setItems(entries);
      setId(current => preferred ?? (entries.some(item => item.id === current) ? current : entries[0]?.id ?? ""));
    }).catch(error => { if (!signal.aborted) setLoadError(message(error)); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [history, cursor, reload]);

  const selected = items.find(item => item.id === id), preview = result?.installationId === id ? result : undefined;
  const activeId = selected?.status === "active" ? selected.id : undefined;
  useEffect(() => {
    if (!activeId) return;
    const controller = new AbortController(), signal = controller.signal;
    void api<ToolkitRollbackPoint>("toolkits/installations/" + encodeURIComponent(activeId) + "/rollback-point", { signal })
      .then(point => { if (!signal.aborted) setRecovery({ id: activeId, point }); })
      .catch(error => { if (!signal.aborted) setRecovery({ id: activeId, error: error instanceof ApiError && error.status === 404 ? undefined : message(error) }); });
    return () => controller.abort();
  }, [activeId, reload]);
  const point = activeId && recovery?.id === activeId ? recovery.point : undefined;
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
        focusId.current = next.installationId;
        setLoading(true);
        setPages([]); setHistory(true); setReload(value => value + 1);
        void updated();
      }
    });
  }
  if (verifyId) return <ToolkitMembership id={verifyId} back={() => {
    setVerifyId(undefined); operation.clear(); setResult(undefined); focusId.current = id; setLoading(true); setReload(value => value + 1);
  }} />;
  if (versionView) return <ToolkitUpgradeView key={versionView.installation.id} installation={versionView.installation} initialPoint={versionView.point} roots={roots} updated={updated} back={target => {
    focusId.current = target; setId(target); setPages([]); setLoading(true); setReload(value => value + 1);
    setResult(undefined); operation.clear(); setVersionView(undefined);
  }} />;
  return <form className="form" onSubmit={submit}>
    <div className="row wrap"><label className="row"><input type="checkbox" checked={history} disabled={busy} onChange={event => {
      focusId.current = undefined; setLoading(true); setPages([]); setHistory(event.target.checked); setResult(undefined); operation.clear();
    }} />包含历史记录</label>
      <button type="button" className="button compact" disabled={busy} onClick={() => {
        focusId.current = id || undefined; setLoading(true); setPages([]); setReload(value => value + 1); setResult(undefined); operation.clear();
      }}>刷新记录</button></div>
    {loadError ? <p className="error" role="alert">{loadError}</p> : loading ? <p className="muted" role="status">正在读取安装记录…</p> : !items.length ?
      <p className="muted" role="status">暂无{history ? "" : "当前"}工具包安装记录。</p> :
      <label className="field">选择安装记录<select value={id} disabled={operation.busy} onChange={event => {
        setId(event.target.value); setResult(undefined); operation.clear();
      }}>{items.map(item => <option value={item.id} key={item.id}>{item.rootId} · {statuses[item.status]} · {new Date(item.installedAt).toLocaleString()} · {item.id.slice(0, 8)}</option>)}</select></label>}
    {!loading && !loadError && (pages.length > 0 || nextCursor) && <nav className="row wrap" aria-label="安装记录分页">
      <button type="button" className="button compact" disabled={busy || !pages.length} onClick={() => {
        setLoading(true); setPages(current => current.slice(0, -1)); setResult(undefined); operation.clear();
      }}>上一页</button>
      <button type="button" className="button compact" disabled={busy || !nextCursor} onClick={() => {
        if (!nextCursor) return;
        setLoading(true); setPages(current => [...current, nextCursor]);
        setResult(undefined); operation.clear();
      }}>下一页</button>
    </nav>}
    {selected && !loading && !loadError && <div className="form">
      <div className="row wrap"><span className="muted">共 {selected.packageCount} 个连接包，安装时新增 {selected.addedCount} 个</span>
        <button className="button compact" type="button" disabled={busy} onClick={() => setVerifyId(selected.id)}>校验成员记录</button>
      </div>
      <code className="break-text">{selected.id}</code>
      {preview && <div className="form" role="status">
        <strong>{preview.alreadyRemoved ? "已记录的撤回结果" : preview.applied ? "已撤回安装" : "撤回预览"} · {preview.rootId}</strong>
        {preview.removed.length ? <div>{preview.applied || preview.alreadyRemoved ? "已移除" : "将移除"}（{preview.removed.length}）<pre>{preview.removed.join("\n")}</pre></div> :
          <span className="muted">此次撤回只更新安装记录。</span>}
        {preview.retained.length > 0 && <div>保留（{preview.retained.length}）<pre>{preview.retained.map(item => item.id + "  ·  " + retainedPackageReason(item, roots)).join("\n")}</pre></div>}
        {preview.missing.length > 0 && <div>原本已缺失（{preview.missing.length}）<pre>{preview.missing.join("\n")}</pre></div>}
      </div>}
      <div className="row wrap">
        {selected.status !== "removed" && !applying && <button type="button" className="button" disabled={operation.busy} onClick={() => setVersionView({ installation: selected })}>
          {selected.status === "active" ? "升级工具包" : "查看版本记录"}
        </button>}
        {point && !applying && <button type="button" className="button" disabled={operation.busy} onClick={() => setVersionView({ installation: selected, point })}>回退上一版</button>}
        {selected.status !== "superseded" && <button className={applying ? "button danger" : "button primary"} disabled={operation.busy}>
          {operation.busy && <LoaderCircle size={16} className="spin" />}
          {operation.busy ? "正在处理" : applying ? "确认撤回安装" : selected.status === "removed" ? "查看撤回结果" : "预览撤回"}
        </button>}
        {operation.busy && <button type="button" className="button" onClick={operation.cancel} disabled={operation.stopping}>{operation.stopping ? "正在取消" : "取消操作"}</button>}
      </div>
    </div>}
    {activeId && recovery?.id === activeId && recovery.error && <p className="error" role="alert">{recovery.error}</p>}
    {operation.notice && <p className="muted" role="status">{operation.notice}</p>}
    {operation.problem && <p className="error" role="alert">{operation.problem}</p>}
    <AffectedReceiptButton id={operation.affectedInstallationId} open={setVerifyId} />
  </form>;
}
