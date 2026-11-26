import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowDownToLine, FolderOpen, LoaderCircle, RotateCcw } from "lucide-react";
import type { ExportRequest, ToolkitRecoveryRequest } from "@everything-connect/daemon";
import type { ConnectPackage } from "@everything-connect/ir";
import { api, message, type ExportResult } from "./api.js";
import { Badge, protocols } from "./ui.js";

type Cancellation = { state: "cancelled-before-start" | "cancellation-requested" | "not-active" };
interface Transfer { controller: AbortController; ticket: Promise<{ id: string }>; cancellation?: Promise<Cancellation> }

function requestCancellation(transfer: Transfer): void {
  if (transfer.cancellation) return;
  transfer.cancellation = transfer.ticket.then(({ id }) => api<Cancellation>("toolkits/operations/" + encodeURIComponent(id),
    { method: "DELETE", keepalive: true, signal: AbortSignal.timeout(5000) }));
  void transfer.cancellation.catch(() => undefined);
  transfer.controller.abort();
}

function DirectoryField({ label, value, source, busy, change, report }: { label: string; value: string; source?: boolean; busy: boolean;
  change: (value: string) => void; report: (problem: string) => void }) {
  return <div className="toolkit-path"><label className="field">{label}<input value={value} required disabled={busy}
    onChange={event => change(event.target.value)} spellCheck={false} /></label>
    {window.ecDesktop && <button type="button" className="button compact" disabled={busy} aria-label={"选择" + label} onClick={async () => {
      try { const selected = await window.ecDesktop?.pickExportDirectory(source ? "source" : "destination"); if (selected) change(selected); }
      catch (error) { report(message(error)); }
    }}><FolderOpen size={15} />选择目录</button>}
  </div>;
}

export function ToolkitTransfer({ pkg }: { pkg?: ConnectPackage }) {
  const [sourceDir, setSourceDir] = useState(""), [outDir, setOutDir] = useState("");
  const [target, setTarget] = useState<ExportRequest["target"]>("all");
  const [recovery, setRecovery] = useState<"in-place" | "copy" | "exact">("in-place");
  const [busy, setBusy] = useState(false), [stopping, setStopping] = useState(false), [notice, setNotice] = useState("");
  const [problem, setProblem] = useState(""), [done, setDone] = useState<ExportResult>();
  const active = useRef<Transfer>(undefined);
  useEffect(() => () => { if (active.current) requestCancellation(active.current); active.current = undefined; }, []);
  const enabled = protocols.filter(protocol => pkg?.exposedProtocols[protocol]);
  const needsDestination = !!pkg || recovery !== "in-place";
  const ready = (pkg ? enabled.length > 0 : !!sourceDir.trim()) && (!needsDestination || !!outDir.trim());
  const clearFeedback = () => { setDone(undefined); setProblem(""); setNotice(""); };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (active.current || !ready) return;
    const controller = new AbortController();
    const transfer: Transfer = { controller, ticket: api("toolkits/operations", { method: "POST", signal: AbortSignal.timeout(10_000) }) };
    active.current = transfer; setBusy(true); setStopping(false); clearFeedback();
    try {
      const { id } = await transfer.ticket;
      controller.signal.throwIfAborted();
      const body = pkg ? { packageId: pkg.id, outDir: outDir.trim(), target } satisfies ExportRequest
        : { sourceDir: sourceDir.trim(), ...(needsDestination && { outDir: outDir.trim() }), exact: recovery === "exact" } satisfies ToolkitRecoveryRequest;
      const result = await api<ExportResult>(pkg ? "export" : "toolkits/recover", { method: "POST", body, toolkitOperation: id, signal: controller.signal });
      if (active.current === transfer && !controller.signal.aborted) setDone(result);
    } catch (error) {
      if (active.current === transfer && !controller.signal.aborted) setProblem(message(error));
    } finally {
      if (transfer.cancellation) {
        try {
          const { state } = await transfer.cancellation;
          if (active.current === transfer) setNotice(state === "cancelled-before-start" ? "已在开始前取消。"
            : state === "not-active" ? "服务端已没有活动操作，请核对目标目录。"
            : "服务端已收到取消请求。若发布已开始，可从该目录继续恢复。");
        } catch (error) { if (active.current === transfer) setProblem("取消未获服务端确认。" + message(error)); }
      }
      if (active.current === transfer) {
        active.current = undefined; setBusy(false); setStopping(false);
      }
    }
  }

  return <form className="form" onSubmit={event => void submit(event)}>
    {pkg ? <label className="field">导出协议<select value={target} disabled={busy} onChange={event => { clearFeedback(); setTarget(event.target.value as ExportRequest["target"]); }}>
      <option value="all">全部已启用协议</option>{enabled.map(protocol => <option value={protocol} key={protocol}>{protocol.toUpperCase()}</option>)}</select></label>
      : <>
        <DirectoryField label="工具包原目录" value={sourceDir} source busy={busy} change={value => { clearFeedback(); setSourceDir(value); }} report={setProblem} />
        <label className="field">恢复方式<select value={recovery} disabled={busy} onChange={event => { clearFeedback(); setRecovery(event.target.value as typeof recovery); }}>
          <option value="in-place">在原目录继续</option><option value="copy">恢复到其他目录</option><option value="exact">按原字节归档到其他目录</option>
        </select></label>
      </>}
    {needsDestination && <DirectoryField label={pkg ? "新目录或空目录的路径" : "副本目录"} value={outDir} busy={busy}
      change={value => { clearFeedback(); setOutDir(value); }} report={setProblem} />}
    <div className="row wrap"><button className="button primary" disabled={busy || !ready}>
      {busy ? <LoaderCircle size={16} className="spin" /> : pkg ? <ArrowDownToLine size={16} /> : <RotateCcw size={16} />}
      {pkg ? (busy ? "正在导出" : "导出独立代码包") : (busy ? "正在恢复" : "开始恢复")}</button>
      {busy && <button className="button" type="button" disabled={stopping} onClick={() => {
        if (active.current) { setStopping(true); requestCancellation(active.current); }
      }}>{stopping ? "正在取消" : pkg ? "取消导出" : "取消恢复"}</button>}</div>
    {notice && <p role="status" className="muted">{notice}</p>}
    {problem && <p className="error" role="alert">{problem}</p>}
    {done && <div className="form">
      <div className="row wrap" role="status"><Badge tone="mint">{done.alreadyPublished ? "已校验现有工具包" : pkg ? "已导出工具包" : "已恢复工具包"}</Badge>
        <span className="muted">{done.integrity.packageId}</span></div>
      <code className="break-text">{done.outDir}</code>
      {done.cleanupWarning && <p className="warning" role="status">{done.cleanupWarning}</p>}
      <details className="details"><summary>文件清单（{done.files.length}）</summary><pre>{done.files.join("\n")}</pre></details>
      {window.ecDesktop && <button type="button" className="button compact" onClick={() => void window.ecDesktop?.revealInFinder(done.outDir).catch(error => setProblem(message(error)))}>
        <FolderOpen size={16} />在访达中显示</button>}
    </div>}
  </form>;
}
