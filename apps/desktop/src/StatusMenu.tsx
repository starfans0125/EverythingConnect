import { useEffect, useRef, useState } from "react";
import { Activity, ChevronDown, Database, FileJson2, RefreshCw, Server, ShieldCheck, Unplug } from "lucide-react";
import { Badge, CopyButton } from "./ui.js";
import type { Studio } from "./useStudio.js";

/** A single connection pill in the top bar; endpoint details stay one click away. */
export function StatusMenu({ studio }: { studio: Studio }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onPointer); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const online = Boolean(studio.health);
  const live = online && studio.ws === "online";
  const observation = studio.health?.registryObservation;
  const unavailable = observation?.state === "unavailable";
  const tone = !online ? "red" : live && !unavailable ? "mint" : "amber";
  const label = !online ? "未连接" : unavailable ? "注册表暂不可读" : live ? "已连接" : "连接中";
  const ax = studio.running?.accessibilityTrusted;
  const mcp = studio.health?.mcpEndpoint;
  const openapi = studio.health?.openapiEndpoint;

  return (
    <div className="status-menu" ref={root}>
      <button
        type="button"
        className={`status-pill ${tone}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="查看本机网关与端点"
        onClick={() => setOpen(value => !value)}
      >
        <i className="status-dot" />
        <span>{label}</span>
        {ax === false && <i className="status-flag" title="辅助功能未授权" />}
        <ChevronDown size={14} />
      </button>
      {open && (
        <div className="status-popover" role="dialog" aria-label="连接状态">
          <header>
            <div><strong>本机网关</strong><small>所有协议都在本机回环地址上运行</small></div>
            <Badge dot tone={tone}>{label}</Badge>
          </header>
          <div className="status-row">
            <Server size={16} />
            <span>守护进程<small>{online ? `PID ${studio.health!.pid}` : "尚未连接，请从桌面应用或终端启动"}</small></span>
            <Badge tone={online ? "mint" : "red"}>{online ? "在线" : "离线"}</Badge>
          </div>
          <div className="status-row">
            <Activity size={16} />
            <span>实时事件流<small>调用、审批与拆解进度实时推送</small></span>
            <Badge tone={live ? "mint" : "amber"}>{studio.ws === "online" ? "实时" : studio.ws === "connecting" ? "连接中" : "重连中"}</Badge>
          </div>
          {unavailable && <div className="status-row"><Database size={16} />
            <span>连接包注册表<small>{observation.snapshotAt ? "最近完整快照 " + new Date(observation.snapshotAt).toLocaleString("zh-CN") : "尚未取得完整快照"}</small></span>
            <Badge tone="amber">自动重试中</Badge></div>}
          <div className="status-row">
            <ShieldCheck size={16} />
            <span>辅助功能权限<small>{ax === false ? "拆解原生界面控件时需要授权" : ax ? "可读取原生界面控件" : "正在检测…"}</small></span>
            <Badge tone={ax === false ? "amber" : ax ? "mint" : ""}>{ax === false ? "未授权" : ax ? "已授权" : "检测中"}</Badge>
          </div>
          {mcp && (
            <div className="status-row">
              <Unplug size={16} />
              <span>MCP 端点<small title={mcp}>{mcp.replace(/^https?:\/\//, "")}</small></span>
              <CopyButton value={mcp} label="复制" className="button compact quiet" />
            </div>
          )}
          {openapi && (
            <div className="status-row">
              <FileJson2 size={16} />
              <span>OpenAPI 端点<small title={openapi + "/openapi.json"}>{openapi.replace(/^https?:\/\//, "")}</small></span>
              <CopyButton value={openapi + "/openapi.json"} label="复制" className="button compact quiet" />
            </div>
          )}
          <footer>
            <small>{unavailable ? (observation.snapshotAt ? `上次快照含 ${studio.health!.packageCount} 个连接` : "连接包数量待核对")
              : `${studio.packages.length} 个连接 · ${studio.packages.reduce((n, pkg) => n + pkg.capabilities.length, 0)} 项能力`}</small>
            <button
              type="button"
              className="button compact"
              disabled={studio.appsLoading}
              onClick={() => { void studio.reloadApps(); void studio.reloadPackages(); }}
            >
              <RefreshCw size={14} className={studio.appsLoading ? "spin" : ""} />刷新状态
            </button>
          </footer>
        </div>
      )}
    </div>
  );
}
