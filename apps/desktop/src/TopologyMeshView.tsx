import { useState, type CSSProperties } from "react";
import { Activity, AppWindow, ArrowDownUp, ArrowRight, ArrowUpRight, Cable, ChevronLeft, ChevronRight, FileJson2, GitBranch, Plug2, Plus, Terminal } from "lucide-react";
import type { ConnectPackage } from "@everything-connect/ir";
import { MobiusMark } from "./MobiusMark.js";
import { Badge, PageHead, protocols, sourceMeta, time } from "./ui.js";
import type { Studio } from "./useStudio.js";

const inputs = [
  { icon: AppWindow, title: "macOS 应用", caption: "L1–L4 · 本地拆解", tone: "amber" },
  { icon: Terminal, title: "CLI 命令", caption: "L0 · 命令行", tone: "cyan" },
  { icon: Plug2, title: "MCP 服务", caption: "L0 · stdio / HTTP", tone: "mint" },
  { icon: Cable, title: "ACP 智能体", caption: "L0 · Agent 协议", tone: "violet" },
] as const;
const outputs = [
  { icon: Terminal, title: "CLI", caption: "命令行接口", tone: "cyan" },
  { icon: Plug2, title: "MCP", caption: "工具与上下文", tone: "mint" },
  { icon: Cable, title: "ACP", caption: "智能体客户端", tone: "violet" },
  { icon: FileJson2, title: "OpenAPI", caption: "HTTP 能力接口", tone: "amber" },
] as const;
const leftY = [67, 149, 231, 313];
const rightY = [67, 149, 231, 313];
const incoming = leftY.map(y => `M 270 ${y} C 375 ${y}, 393 190, 530 190`);
const outgoing = rightY.map(y => `M 530 190 C 667 190, 685 ${y}, 790 ${y}`);
const hosts = [
  ["Antigravity", "antigravity"], ["Claude", "claude"], ["Cursor", "cursor"], ["Codex", "codex"],
  ["Gemini", "gemini"], ["Copilot", "copilot"], ["Zed", "zed"], ["OpenAPI", "openapi"],
] as const;

export function TopologyMeshView({ studio, inspect, goLab, git, mac, goMatrix }: {
  studio: Studio; inspect: (pkg: ConnectPackage) => void; goLab: () => void; git: () => void; mac: () => void; goMatrix: () => void;
}) {
  const [page, setPage] = useState(0);
  const { packages, lastCall, audit } = studio;
  const safePage = Math.min(page, Math.max(0, Math.ceil(packages.length / 4) - 1));
  const recent = packages.slice(safePage * 4, safePage * 4 + 4);
  const totals = protocols.map(protocol => packages.filter(pkg => Boolean(pkg.exposedProtocols[protocol])).length);
  const activeInput = recent.findIndex(pkg => pkg.id === lastCall?.packageId);
  const activeOutput = protocols.findIndex(protocol => protocol === lastCall?.protocol);
  const caps = packages.reduce((count, pkg) => count + pkg.capabilities.length, 0);
  const currentCall = lastCall?.type === "call:started" ? lastCall : undefined;
  const flowing = studio.liveCalls.length > 0;
  return <>
    <PageHead index="04" eyebrow="全景路由" title="星图与高级工具" actions={<button className="button primary" onClick={goLab}><Plus size={17} />连接新应用</button>} />
    <section className="mesh-panel" aria-label="ConnectIR 协议路由图">
      <header className="mesh-head section-head">
        <div><div className="section-title"><GitBranch size={16} /><h2>连接拓扑</h2></div>
          <p className="mesh-statement"><em lang="en">Everything is connectable</em><span>万物皆可连接</span></p></div>
        <Badge tone={studio.ws === "online" ? "mint" : ""} dot>{studio.ws === "online" ? "实时同步" : "实时流未连接"}</Badge>
      </header>
      <div className="mesh-scroll"><div className="mesh-labels"><span><b>01</b> 已注册来源</span><span><b>02</b> 统一中间层</span><span><b>03</b> 协议出口</span></div>
        <div className="mesh-stage">
          <svg className="mesh-wires" viewBox="0 0 1060 380" preserveAspectRatio="none" aria-hidden="true">
            {incoming.map((d, i) => <path key={d} d={d} className={recent[i] ? "wire linked" : "wire"} />)}
            {outgoing.map((d, i) => <path key={d} d={d} className={totals[i] ? "wire linked" : "wire"} />)}
            {incoming.map((d, i) => recent[i] && <path key={`in${i}`} d={d} pathLength={100} className="flow" style={{ "--delay": `${-i * 1.4}s` } as CSSProperties} />)}
            {outgoing.map((d, i) => totals[i] > 0 && <path key={`out${i}`} d={d} pathLength={100} className="flow" style={{ "--delay": `${-i * 1.7}s` } as CSSProperties} />)}
            {lastCall && activeInput >= 0 && <path key={`${lastCall.id}:${lastCall.type}:in`} d={incoming[activeInput]} pathLength={100} className="call-pulse" />}
            {lastCall && activeOutput >= 0 && <path key={`${lastCall.id}:${lastCall.type}:out`} d={outgoing[activeOutput]} pathLength={100} className="call-pulse" />}
          </svg>
          {inputs.map((slot, i) => {
            const pkg = recent[i];
            const meta = pkg ? sourceMeta[pkg.sourceType] : slot;
            const Icon = meta.icon;
            const layers = pkg?.capabilities.flatMap(cap => cap.evidence.map(e => e.layer.split("-")[0]));
            const layerBadge = layers?.length ? [...new Set(layers)].sort().join(" / ") : "无证据";
            return <button key={i} className={`mesh-node input-node ${meta.tone} ${pkg ? "registered" : "vacant"} ${activeInput === i && currentCall ? "working" : ""}`}
              style={{ top: `${leftY[i] / 3.8}%` }} onClick={() => pkg ? inspect(pkg) : goLab()} title={pkg ? `查看 ${pkg.name}` : `接入${slot.title}`}>
              <span className="node-icon"><Icon size={18} /></span><span className="node-copy"><strong>{pkg?.name ?? slot.title}</strong><small>{pkg ? `${pkg.capabilities.length} 项能力 · ${layerBadge}` : slot.caption}</small></span>{pkg ? <ArrowUpRight size={14} className="node-end" /> : <span className="node-end empty-port" />}
            </button>;
          })}
          <div className={`mesh-core ${flowing ? "working" : ""}`}>
            <svg className="core-outline" viewBox="0 0 200 156" aria-hidden="true" fill="none">
              <path d="M42 11h116l37 34v66l-37 34H42L5 111V45Z" fill="var(--mesh-ground)" stroke="var(--border-strong)" strokeDasharray="3 5" />
              <path d="M49 22h102l32 29v54l-32 29H49l-32-29V51Z" fill="var(--bg-elevated)" stroke="var(--tide-deep)" />
              <path d="M5 78h12m166 0h12M100 11v11m0 112v11" stroke="var(--border-strong)" />
              <g fill="var(--tide)" stroke="var(--tide-deep)"><circle cx="17" cy="78" r="3" /><circle cx="183" cy="78" r="3" /></g>
            </svg>
            <div className="core-copy"><MobiusMark size={57} flowing={flowing} /><strong lang="en">ConnectIR</strong><small>统一中间层枢纽</small></div>
          </div>
          {outputs.map(({ icon: Icon, title, caption, tone }, i) => <button key={title} className={`mesh-node output-node ${tone}`} onClick={goMatrix}
            style={{ top: `${rightY[i] / 3.8}%` }} title={`查看 ${title} 转换矩阵`}><span className="node-icon"><Icon size={18} /></span><span className="node-copy"><strong>{title}</strong><small>{caption}</small></span><span className="node-count mono">{totals[i]}</span></button>)}
        </div>
      </div>
      <footer className="mesh-footer"><div className="mesh-key"><span><i className="key-line" />已启用链路</span><span><i className="key-line dashed" />未连接</span></div>
        {packages.length > 4 ? <div className="row"><button className="icon-button" title="上一页" aria-label="上一页" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}><ChevronLeft size={16} /></button><span className="mono">{safePage + 1} / {Math.ceil(packages.length / 4)}</span><button className="icon-button" title="下一页" aria-label="下一页" disabled={(safePage + 1) * 4 >= packages.length} onClick={() => setPage(safePage + 1)}><ChevronRight size={16} /></button></div> : <span className="mono">{packages.length} 个连接包 · {caps} 项能力</span>}
      </footer>
    </section>
    <div className="topology-bottom">
      <section className="bottom-panel"><header className="section-title"><ArrowDownUp size={17} /><h2>快捷接入</h2></header>
        <button className="quick-row" onClick={git}><span className="quick-icon cyan"><Terminal size={16} /></span><span><strong>导入本机 Git CLI</strong><small>手动确认后接入 CLI / MCP / ACP</small></span><ArrowRight size={16} /></button>
        <button className="quick-row" onClick={mac}><span className="quick-icon violet"><AppWindow size={16} /></span><span><strong>拆解 macOS 备忘录 / 访达</strong><small>从本机应用提取可验证的能力</small></span><ArrowRight size={16} /></button>
      </section>
      <section className="bottom-panel"><header className="section-title"><Activity size={17} /><h2>近期协议活动</h2></header>
        {lastCall || audit.length ? <div className="recent-list">{(lastCall ? [lastCall, ...audit.filter(item => item.id !== lastCall.id)] : audit).slice(0, 3).map(item => <div key={item.id}><time>{time(item.timestamp)}</time><span title={`${item.packageId}/${item.capabilityId}`}>{item.packageId} / {item.capabilityId}</span><Badge>{item.protocol.toUpperCase()}</Badge></div>)}</div> : <div className="quiet-state"><Activity size={16} /><span>尚无调用记录</span><small>等待首次调用</small></div>}
      </section>
    </div>
    <section className="host-strip" aria-label="生态宿主与协议直连">
      <header className="section-title"><Cable size={16} /><h2>生态宿主与协议直连</h2></header>
      <ul>{hosts.map(([name, asset]) => <li key={asset}><span className="host-icon"><img className="agent-icon" src={`/agents/${asset}.svg`} width={16} height={16} alt="" /></span>{name}</li>)}</ul>
    </section>
  </>;
}
