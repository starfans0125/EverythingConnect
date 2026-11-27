import { Activity, AppWindow, ArrowDownUp, ArrowRight, Cable, Plus, ShieldAlert, Terminal } from "lucide-react";
import type { ConnectPackage } from "@everything-connect/ir";
import { ApprovalDecision, type AuditSection } from "./AuditCenterView.js";
import { TopologyPanel } from "./TopologyMeshView.js";
import { Badge, PageHead, protocols, time } from "./ui.js";
import type { Studio } from "./useStudio.js";

const hosts = [
  ["Antigravity", "antigravity"], ["Claude", "claude"], ["Cursor", "cursor"], ["Codex", "codex"],
  ["Gemini", "gemini"], ["Copilot", "copilot"], ["Zed", "zed"], ["OpenAPI", "openapi"],
] as const;

export function OverviewView({ studio, inspect, go, goAudit, git, mac }: {
  studio: Studio;
  inspect: (pkg: ConnectPackage) => void;
  go: (tab: "connect" | "packages" | "play" | "audit" | "lab") => void;
  goAudit: (section: AuditSection) => void;
  git: () => void;
  mac: () => void;
}) {
  const { packages, lastCall, audit, pending } = studio;
  const totalCaps = packages.reduce((count, pkg) => count + pkg.capabilities.length, 0);
  const protoCounts = protocols.map(protocol => ({
    protocol,
    count: packages.filter(pkg => Boolean(pkg.exposedProtocols[protocol])).length,
  }));
  const totalExposures = protoCounts.reduce((sum, item) => sum + item.count, 0);
  const recentActivity = (lastCall ? [lastCall, ...audit.filter(item => item.id !== lastCall.id)] : audit).slice(0, 6);

  return <div className="overview-page">
    <PageHead
      eyebrow="总览"
      title="工作台总览"
      actions={<button type="button" className="button primary" onClick={() => go("connect")}><Plus size={17} />连接新应用</button>}
    />

    <section className="overview-stats" aria-label="关键运行指标">
      <button type="button" className="overview-stat" onClick={() => go("packages")}>
        <span className="stat-label">已连接应用</span>
        <strong className="mono">{packages.length}</strong>
        <small>查看连接包与协议矩阵</small>
      </button>
      <button type="button" className="overview-stat" onClick={() => go("play")}>
        <span className="stat-label">可调用能力</span>
        <strong className="mono">{totalCaps}</strong>
        <small>前往能力试调台验证</small>
      </button>
      <button type="button" className="overview-stat" onClick={() => go("packages")}>
        <span className="stat-label">已开启协议出口</span>
        <strong className="mono">{totalExposures}</strong>
        <small className="mono">
          {protoCounts.map(({ protocol, count }) => `${protocol === "openapi" ? "OpenAPI" : protocol.toUpperCase()} ${count}`).join(" · ")}
        </small>
      </button>
      <button type="button" className={`overview-stat ${pending.length > 0 ? "amber" : ""}`} onClick={() => goAudit("approvals")}>
        <span className="stat-label">待审批</span>
        <strong className="mono">{pending.length}</strong>
        <small>{pending.length > 0 ? "有高危操作待处理" : "暂无高危待批项"}</small>
      </button>
      <button type="button" className="overview-stat" onClick={() => goAudit("calls")}>
        <span className="stat-label">审计流</span>
        <span className="overview-stat-badge">
          <Badge dot tone={studio.ws === "online" ? "mint" : ""}>{studio.ws === "online" ? "在线" : "未连接"}</Badge>
        </span>
        <small>查看近期调用与审计</small>
      </button>
    </section>

    {pending.length > 0 && (
      <section className="surface overview-approvals" aria-label="高危操作待审批">
        <header className="section-head">
          <div className="section-title">
            <ShieldAlert size={18} />
            <h2>高危操作待审批</h2>
            <Badge tone="amber">{pending.length}</Badge>
          </div>
          <button type="button" className="button quiet compact" onClick={() => goAudit("approvals")}>
            全部 <ArrowRight size={14} />
          </button>
        </header>
        <div className="overview-approvals-body">
          <div className="approval-grid">
            {pending.map(item => <ApprovalDecision key={item.id} item={item} decide={studio.decide} />)}
          </div>
        </div>
      </section>
    )}

    <TopologyPanel
      studio={studio}
      inspect={inspect}
      goLab={() => go("connect")}
      goMatrix={() => go("packages")}
    />

    <div className="overview-split">
      <section className="bottom-panel">
        <header className="section-title"><Activity size={17} /><h2>近期协议活动</h2></header>
        {recentActivity.length ? (
          <div className="recent-list">
            {recentActivity.map(item => (
              <button type="button" className="recent-row" key={item.id} onClick={() => goAudit("calls")}>
                <time>{time(item.timestamp)}</time>
                <span title={`${item.packageId}/${item.capabilityId}`}>{item.packageId} / {item.capabilityId}</span>
                <Badge>{item.protocol.toUpperCase()}</Badge>
              </button>
            ))}
          </div>
        ) : (
          <div className="quiet-state"><Activity size={16} /><span>尚无调用记录</span><small>等待首次调用</small></div>
        )}
      </section>
      <section className="bottom-panel">
        <header className="section-title"><ArrowDownUp size={17} /><h2>快捷接入</h2></header>
        <button type="button" className="quick-row" onClick={git}>
          <span className="quick-icon cyan"><Terminal size={16} /></span>
          <span><strong>导入本机 Git CLI</strong><small>手动确认后接入 CLI / MCP / ACP</small></span>
          <ArrowRight size={16} />
        </button>
        <button type="button" className="quick-row" onClick={mac}>
          <span className="quick-icon violet"><AppWindow size={16} /></span>
          <span><strong>拆解 macOS 备忘录 / 访达</strong><small>从本机应用提取可验证的能力</small></span>
          <ArrowRight size={16} />
        </button>
        <button type="button" className="quick-row" onClick={() => go("connect")}>
          <span className="quick-icon mint"><Plus size={16} /></span>
          <span><strong>更多接入方式</strong><small>三步智能识别、OpenAPI 或常用精选模板</small></span>
          <ArrowRight size={16} />
        </button>
      </section>
    </div>

    <section className="host-strip" aria-label="生态宿主与协议直连">
      <header className="section-title"><Cable size={16} /><h2>生态宿主与协议直连</h2></header>
      <ul>
        {hosts.map(([name, asset]) => (
          <li key={asset}>
            <span className="host-icon"><img className="agent-icon" src={`/agents/${asset}.svg`} width={16} height={16} alt="" /></span>
            {name}
          </li>
        ))}
      </ul>
    </section>
  </div>;
}
