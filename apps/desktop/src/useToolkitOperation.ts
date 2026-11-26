import { useEffect, useRef, useState } from "react";
import { api, ApiError, message } from "./api.js";

type Cancellation = { state: "cancelled-before-start" | "cancellation-requested" | "not-active" };
interface Transfer { controller: AbortController; ticket: Promise<{ id: string }>; cancellation?: Promise<Cancellation> }

function requestCancellation(transfer: Transfer): void {
  if (transfer.cancellation) return;
  transfer.cancellation = transfer.ticket.then(({ id }) => api<Cancellation>("toolkits/operations/" + encodeURIComponent(id),
    { method: "DELETE", keepalive: true, signal: AbortSignal.timeout(5000) }));
  void transfer.cancellation.catch(() => undefined);
  transfer.controller.abort();
}

export function useToolkitOperation(cancelHint: string, describeError = message) {
  const [busy, setBusy] = useState(false), [stopping, setStopping] = useState(false), [notice, setNotice] = useState("");
  const [problem, setProblem] = useState("");
  const [affectedInstallationId, setAffectedInstallationId] = useState<string>();
  const active = useRef<Transfer>(undefined);
  useEffect(() => () => { if (active.current) requestCancellation(active.current); active.current = undefined; }, []);
  const clear = () => { setProblem(""); setNotice(""); setAffectedInstallationId(undefined); };

  async function run<T>(path: string, body: unknown, receive: (result: T) => void) {
    if (active.current) return;
    const controller = new AbortController();
    const transfer: Transfer = { controller, ticket: api("toolkits/operations", { method: "POST", signal: AbortSignal.timeout(10_000) }) };
    active.current = transfer; setBusy(true); setStopping(false); clear();
    try {
      const { id } = await transfer.ticket;
      controller.signal.throwIfAborted();
      const result = await api<T>(path, { method: "POST", body, toolkitOperation: id, signal: controller.signal });
      if (active.current === transfer && !controller.signal.aborted) receive(result);
    } catch (error) {
      if (active.current === transfer && !controller.signal.aborted) {
        setAffectedInstallationId(error instanceof ApiError ? error.affectedInstallationId : undefined);
        setProblem(describeError(error));
      }
    } finally {
      if (transfer.cancellation) {
        try {
          const { state } = await transfer.cancellation;
          if (active.current === transfer) setNotice(state === "cancelled-before-start" ? "已在开始前取消。"
            : (state === "not-active" ? "服务端已没有活动操作。" : "服务端已收到取消请求。") + cancelHint);
        } catch (error) { if (active.current === transfer) setProblem("取消未获服务端确认。" + message(error)); }
      }
      if (active.current === transfer) {
        active.current = undefined; setBusy(false); setStopping(false);
      }
    }
  }
  function cancel() {
    if (active.current) { setStopping(true); requestCancellation(active.current); }
  }
  return { busy, stopping, notice, problem, affectedInstallationId, setProblem, clear, run, cancel };
}
