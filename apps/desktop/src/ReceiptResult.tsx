import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReceiptReference, TaskReceipt } from "@everything-connect/daemon";
import { matchesReceiptView } from "@everything-connect/daemon/studio-receipt";
import { api, ApiError, json, message } from "./api.js";
import { CopyButton } from "./ui.js";

const evidence = { verified: "主库结果摘要已核对", unsealed: "原记录没有结果摘要", "writer-checkpoint": "已核对原写入方的独立记录", session: "本次会话记录" };
const states = { accepted: "调用已受理", dispatched: "调用已派发", completed: "调用已完成", failed: "调用失败", cancelled: "调用已取消", unknown: "调用结果待核对" };

export function ReceiptResult({ original, reference, back }: { original: TaskReceipt; reference?: ReceiptReference; back: () => void }) {
  const active = useRef<AbortController>(undefined);
  const [receipt, setReceipt] = useState<TaskReceipt>(), [busy, setBusy] = useState<"read" | "wait">();
  const [problem, setProblem] = useState(""), [notice, setNotice] = useState(""), [expanded, setExpanded] = useState(false);
  const [full, setFull] = useState(false);
  const id = original.id, state = receipt?.state ?? original.state;
  const saved = receipt?.cachedResult;
  const driver = saved && typeof saved === "object" && "ok" in saved && saved.ok === true && "durationMs" in saved &&
    typeof saved.durationMs === "number" && "output" in saved ? saved : undefined;
  const body = useMemo(() => receipt?.resultAvailable ? json(driver && !full ? driver.output : saved) : undefined, [receipt, saved, driver, full]);
  const read = useCallback(async (wait: boolean) => {
    if (active.current) return;
    const controller = new AbortController(); active.current = controller;
    setBusy(wait ? "wait" : "read"); setProblem(""); setNotice(""); setExpanded(false); setFull(false); setReceipt(undefined);
    try {
      const path = reference ? (wait ? "receipts/selected/wait" : "receipts/selected") : "receipts/result";
      const next = await api<TaskReceipt>(path, { method: "POST", signal: controller.signal,
        body: { ...(reference ? { reference, includeResult: true } : { receiptId: id }), availableJobs: true, ...(wait && { waitMs: 30000 }) } });
      if (controller.signal.aborted) return;
      if (!matchesReceiptView(id, next, true, original)) throw new ApiError(502, "回执身份或结果记录与本次请求不符。");
      setReceipt(next);
    } catch (error) {
      if (!controller.signal.aborted) {
        if (wait && error instanceof ApiError && error.status === 408) setNotice("本次等待已到期。");
        else setProblem(message(error));
      }
    } finally { if (active.current === controller) { active.current = undefined; setBusy(undefined); } }
  }, [id, original, reference]);
  useEffect(() => {
    void read(false);
    return () => { active.current?.abort(); active.current = undefined; };
  }, [read]);
  return <section className="form" aria-label="原调用结果">
    <div className="row spread wrap"><strong>原调用结果</strong><button type="button" className="button compact" onClick={back}>返回回执详情</button></div>
    <span className="receipt-name">{original.packageId} / {original.capabilityId}</span>
    {busy && <p className="muted" role="status">{busy === "wait" ? "正在等待原调用结束…" : "正在读取回执结果…"}</p>}
    {notice && <p className="muted" role="status">{notice}</p>}
    {problem && <p className="error" role="alert">{problem}</p>}
    {receipt && <div className="form" role="status"><strong>{states[receipt.state]}</strong>
      {receipt.resultEvidence && <span className="muted">{evidence[receipt.resultEvidence]}</span>}
      {body !== undefined ? <>{driver && <div className="segments narrow" role="group" aria-label="结果视图">
        <button type="button" aria-pressed={!full} className={!full ? "selected" : ""} onClick={() => { setFull(false); setExpanded(false); }}>调用输出</button>
        <button type="button" aria-pressed={full} className={full ? "selected" : ""} onClick={() => { setFull(true); setExpanded(false); }}>完整记录</button>
      </div>}<pre>{expanded || body.length <= 16000 ? body : body.slice(0, 16000) + "…"}</pre>
        <div className="row wrap"><CopyButton value={body} label={driver && !full ? "复制调用输出" : "复制原调用结果"} className="button compact" />
          {body.length > 16000 && <button type="button" className="button compact" onClick={() => setExpanded(v => !v)}>{expanded ? "收起结果" : "显示完整结果"}</button>}</div></> :
        <span className="muted">{receipt.resultOmitted === "size-limit" ? "结果正文超过回执读取上限。" : "这张回执目前没有可读取的结果正文。"}</span>}
      {receipt.error && <p className="receipt-message">{receipt.error}</p>}
    </div>}
    <div className="row wrap">
      {(state === "accepted" || state === "dispatched") && <button type="button" className="button primary" disabled={!!busy} onClick={() => void read(true)}>等待原调用（30 秒）</button>}
      <button type="button" className="button" disabled={!!busy} onClick={() => void read(false)}>重新读取结果</button>
      {busy === "wait" && <button type="button" className="button compact" onClick={() => { active.current?.abort(); setNotice("已停止本次等待。"); }}>停止等待</button>}
    </div>
  </section>;
}
