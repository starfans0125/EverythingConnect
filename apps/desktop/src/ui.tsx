import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { AppWindow, Binary, Boxes, Cable, Check, Copy, Database, FileJson2, Fingerprint, Plug2, Terminal, Workflow, X, type LucideIcon } from "lucide-react";
import type { PackageHealthStatus } from "@everything-connect/deconstructor";
import type { ConnectPackage, DriverBinding, Evidence, SafetyLevel } from "@everything-connect/ir";
import { copyText, message } from "./api.js";

export const sourceMeta: Record<ConnectPackage["sourceType"], { label: string; icon: LucideIcon; tone: string }> = {
  cli: { label: "CLI 命令", icon: Terminal, tone: "cyan" },
  mcp: { label: "MCP 服务", icon: Plug2, tone: "mint" },
  acp: { label: "ACP 智能体", icon: Cable, tone: "violet" },
  "deconstructed-app": { label: "macOS 应用", icon: AppWindow, tone: "amber" },
  openapi: { label: "OpenAPI 规范", icon: FileJson2, tone: "cyan" },
  custom: { label: "自定义连接包", icon: Boxes, tone: "violet" },
};
export const protocols = ["cli", "mcp", "acp", "openapi"] as const;
export const safetyLabels: Record<SafetyLevel, string> = { "read-only": "只读", mutating: "有状态变更", destructive: "高危" };
export const safetyTone: Record<SafetyLevel, string> = { "read-only": "mint", mutating: "amber", destructive: "red" };
export const time = (value: string) => new Date(value).toLocaleTimeString("zh-CN", { hour12: false });

export function Badge({ children, tone = "", dot = false }: { children: ReactNode; tone?: string; dot?: boolean }) {
  return <span className={`badge ${tone}`}>{dot && <i />}{children}</span>;
}

export function DriverBadge({ driver }: { driver: DriverBinding["type"] }) {
  if (driver === "sqlite") return <Badge tone="mint"><Database size={13} />SQLite</Badge>;
  if (driver === "plist") return <Badge tone="cyan">Plist</Badge>;
  if (driver === "l4-hook") return <Badge tone="amber"><Binary size={13} />L4 Hook</Badge>;
  if (driver === "pipeline") return <Badge tone="violet"><Workflow size={13} />流水线</Badge>;
  return <Badge>{driver}</Badge>;
}

export function HealthBadge({ status }: { status: PackageHealthStatus }) {
  const { label, tone } = {
    healthy: { label: "健康", tone: "mint" },
    degraded: { label: "降级", tone: "amber" },
    broken: { label: "失效", tone: "red" },
  }[status];
  return <Badge dot tone={tone}>{label}</Badge>;
}

export function VerifyBadge({ status }: { status: "passed" | "partial" | "failed" }) {
  const { label, tone } = {
    passed: { label: "通过", tone: "mint" },
    partial: { label: "部分跳过", tone: "amber" },
    failed: { label: "未通过", tone: "red" },
  }[status];
  return <Badge dot tone={tone}>{label}</Badge>;
}

export function PageHead({ index, title, eyebrow, actions }: { index: string; title: string; eyebrow: string; actions?: ReactNode }) {
  return <div className="page-head"><div><div className="eyebrow"><span>{index}</span><i />{eyebrow}</div><h1>{title}</h1></div>{actions && <div className="head-actions">{actions}</div>}</div>;
}

export function Empty({ icon: Icon = Boxes, title, children }: { icon?: LucideIcon; title: string; children?: ReactNode }) {
  return <div className="empty"><span className="empty-icon"><Icon size={21} /></span><strong>{title}</strong>{children}</div>;
}

export function DialogSurface({ title, close, children, drawer = false }: { title: string; close: () => void; children: ReactNode; drawer?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => { if (dialog.open) dialog.close(); };
  }, []);
  return <dialog ref={ref} className={`dialog modal ${drawer ? "drawer" : ""}`} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="dialog-inner"><header className="section-head"><h2 id={titleId}>{title}</h2><button type="button" className="icon-button" aria-label="关闭" title="关闭" onClick={close}><X size={18} /></button></header>
      <div className="dialog-body">{children}</div></div>
  </dialog>;
}

export function CopyButton({ value, label = "复制", className = "button" }: { value: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const [problem, setProblem] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return <span className="copy-control"><button type="button" className={className} onClick={async () => {
    try { await copyText(value); setProblem(""); setCopied(true); clearTimeout(timer.current); timer.current = setTimeout(() => setCopied(false), 1_800); }
    catch (error) { setProblem(message(error)); }
  }}>{copied ? <Check size={15} /> : <Copy size={15} />}{copied ? "已复制" : label}</button>{problem && <span className="error" role="alert">{problem}</span>}</span>;
}

export function EvidenceList({ evidence }: { evidence: readonly Evidence[] }) {
  if (!evidence.length) return <p className="muted">没有匹配的证据。</p>;
  return <ul className="evidence-list">{evidence.map((item, index) => <li key={`${item.source}:${item.locator}:${index}`}>
    <div className="evidence-head"><Badge tone="cyan"><Fingerprint size={13} />{item.layer}</Badge><span className="mono">{Math.round(item.confidence * 100)}%</span></div>
    <progress aria-label="证据置信度" max={1} value={item.confidence} />
    <dl><dt>来源</dt><dd>{item.source}</dd><dt>定位</dt><dd>{item.locator}</dd>{item.verifiedAt && <><dt>核验时间</dt><dd>{item.verifiedAt}</dd></>}</dl>
    {item.notes && <p className="muted">{item.notes}</p>}
  </li>)}</ul>;
}
