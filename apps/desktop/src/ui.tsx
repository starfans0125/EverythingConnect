import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { AppWindow, Binary, Boxes, Cable, Check, ChevronDown, Copy, Database, FileJson2, Fingerprint, LoaderCircle, Plug2, Terminal, Workflow, X, type LucideIcon } from "lucide-react";
import type { PackageHealthStatus } from "@everything-connect/deconstructor";
import type { ConnectPackage, DriverBinding, Evidence, SafetyLevel } from "@everything-connect/ir";
import { copyText, message } from "./api.js";

export const sourceMeta: Record<ConnectPackage["sourceType"], { label: string; icon: LucideIcon; tone: string }> = {
  cli: { label: "CLI 命令", icon: Terminal, tone: "cyan" },
  mcp: { label: "MCP 服务", icon: Plug2, tone: "mint" },
  acp: { label: "ACP 智能体", icon: Cable, tone: "violet" },
  "deconstructed-app": { label: "macOS 应用", icon: AppWindow, tone: "amber" },
  openapi: { label: "OpenAPI 规范", icon: FileJson2, tone: "cyan" },
  graphql: { label: "GraphQL 规范", icon: FileJson2, tone: "violet" },
  protobuf: { label: "Protobuf RPC", icon: Binary, tone: "cyan" },
  asyncapi: { label: "AsyncAPI / RPC", icon: Cable, tone: "mint" },
  archive: { label: "归档解包目标", icon: Boxes, tone: "amber" },
  project: { label: "源码工程目录", icon: Workflow, tone: "cyan" },
  vm: { label: "虚拟机 (UTM)", icon: Boxes, tone: "violet" },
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
  if (driver === "jsonl") return <Badge tone="cyan">JSONL</Badge>;
  if (driver === "pty") return <Badge tone="amber">PTY</Badge>;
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

export function PageHead({ index, title, eyebrow, actions }: { index?: string; title: string; eyebrow: string; actions?: ReactNode }) {
  return <div className="page-head"><div><div className="eyebrow">{index && <><span>{index}</span><i /></>}{eyebrow}</div><h1>{title}</h1></div>{actions && <div className="head-actions">{actions}</div>}</div>;
}

export interface TabItem<T extends string> {
  id: T;
  label: ReactNode;
  count?: number;
  tone?: string;
}

export function Tabs<T extends string>({ items, value, onChange, label }: {
  items: readonly TabItem<T>[];
  value: T;
  onChange: (next: T) => void;
  label: string;
}) {
  return <div className="segments tabs" role="tablist" aria-label={label}>
    {items.map(item => {
      const selected = item.id === value;
      return <button type="button" role="tab" key={item.id} aria-selected={selected} className={selected ? "selected" : ""} onClick={() => onChange(item.id)}>
        {item.label}
        {item.count !== undefined && <small className={`nav-count ${item.tone ?? ""}`}>{item.count}</small>}
      </button>;
    })}
  </div>;
}

/** Collapsible secondary content; closed by default so each view only shows what is needed now. */
export function Disclosure({ title, hint, icon: Icon, children, defaultOpen = false, mountOnOpen = false, plain = false, className = "" }: {
  title: ReactNode; hint?: ReactNode; icon?: LucideIcon; children: ReactNode; defaultOpen?: boolean; mountOnOpen?: boolean; plain?: boolean; className?: string;
}) {
  const [opened, setOpened] = useState(defaultOpen);
  return <details className={`disclosure ${plain ? "plain" : ""} ${className}`} open={defaultOpen || undefined}
    onToggle={mountOnOpen ? event => { if (event.target === event.currentTarget && event.currentTarget.open) setOpened(true); } : undefined}>
    <summary>{Icon && <Icon size={15} />}<span>{title}</span>{hint && <small>{hint}</small>}<ChevronDown size={15} className="disclosure-chevron" /></summary>
    <div className="disclosure-body">{(!mountOnOpen || opened) && children}</div>
  </details>;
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

export type MenuItem = { id: string; label: ReactNode; icon?: LucideIcon; hint?: ReactNode; disabled?: boolean; busy?: boolean; onSelect: () => void };

/** Compact overflow menu: rarely used actions stay out of sight until asked for. */
export function PopoverMenu({ label, icon: Icon, items, align = "end", className = "button compact quiet", title }: {
  label?: ReactNode; icon?: LucideIcon; items: readonly MenuItem[]; align?: "start" | "end"; className?: string; title?: string;
}) {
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
  return <div className="popover-menu" ref={root}>
    <button type="button" className={className} aria-haspopup="menu" aria-expanded={open} title={title} aria-label={title}
      onClick={() => setOpen(value => !value)}>{Icon && <Icon size={15} />}{label}</button>
    {open && <div className={`popover-menu-list ${align}`} role="menu">
      {items.map(({ id, label: itemLabel, icon: ItemIcon, hint, disabled, busy, onSelect }) =>
        <button type="button" role="menuitem" key={id} disabled={disabled || busy} onClick={() => { setOpen(false); onSelect(); }}>
          {busy ? <LoaderCircle size={15} className="spin" /> : ItemIcon ? <ItemIcon size={15} /> : <span />}
          <span>{itemLabel}{hint && <small>{hint}</small>}</span>
        </button>)}
    </div>}
  </div>;
}
