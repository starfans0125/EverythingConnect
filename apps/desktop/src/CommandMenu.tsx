import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ArrowRight, ChevronRight, Search, ShieldAlert, X, type LucideIcon } from "lucide-react";
import type { Capability, ConnectPackage } from "@everything-connect/ir";
import { ApprovalDecision } from "./PlaygroundAuditView.js";
import type { Studio } from "./useStudio.js";
import { Badge, DriverBadge, Empty, protocols, safetyLabels, safetyTone, sourceMeta } from "./ui.js";

export type CommandAction = {
  id: string;
  label: string;
  description: string;
  icon: LucideIcon;
  run: () => void;
  disabled?: boolean;
  keywords?: string;
};

type Pending = Studio["pending"][number];
type CommandItem =
  | ({ kind: "action" } & CommandAction)
  | { kind: "approval"; id: string; label: string; icon: LucideIcon; item: Pending; keywords: string }
  | { kind: "package" | "capability"; id: string; label: string; icon: LucideIcon; pkg: ConnectPackage; cap?: Capability; keywords: string };

export function CommandMenu({ studio, views, actions, close, inspect, play }: {
  studio: Studio;
  views: readonly CommandAction[];
  actions: readonly CommandAction[];
  close: () => void;
  inspect: (packageId: string, capabilityId?: string) => void;
  play: (packageId: string, capabilityId: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const titleId = useId();
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);

  const groups: { label: string; items: CommandItem[] }[] = [
    { label: "待批高危操作", items: studio.pending.map(item => ({
      kind: "approval", id: "pending:" + item.id, label: item.capabilityId, icon: ShieldAlert, keywords: item.packageId + " " + item.id, item,
    })) },
    { label: "工作台导航", items: views.map(item => ({ kind: "action", ...item })) },
    { label: "快捷动作与外观", items: actions.map(item => ({ kind: "action", ...item })) },
    { label: "已注册连接包与能力", items: studio.packages.flatMap((pkg): CommandItem[] => {
      const meta = sourceMeta[pkg.sourceType];
      const keywords = [pkg.id, pkg.name, pkg.description, pkg.sourceType, meta.label].join(" ");
      return [
        { kind: "package", id: "pkg:" + pkg.id, label: pkg.name, icon: meta.icon, pkg, keywords },
        ...pkg.capabilities.map((cap): CommandItem => ({
          kind: "capability", id: "cap:" + JSON.stringify([pkg.id, cap.id]), label: cap.name, icon: meta.icon, pkg, cap,
          keywords: [keywords, cap.id, cap.name, cap.description, cap.binding.type, safetyLabels[cap.safetyLevel],
            ...cap.evidence.flatMap(item => [item.layer, item.source, item.locator, item.notes, item.verifiedAt, Math.round(item.confidence * 100) + "%"])].join(" "),
        })),
      ];
    }) },
  ];
  const filtered = groups.map(group => ({
    ...group,
    items: group.items.filter(item => {
      const haystack = [group.label, item.label, item.keywords, item.kind === "action" ? item.description : ""].join(" ").toLocaleLowerCase();
      return terms.every(term => haystack.includes(term));
    }),
  })).filter(group => group.items.length);
  const items = filtered.flatMap(group => group.items);
  const index = Math.max(0, items.findIndex(item => item.id === selectedId));
  const active = items[index];
  const optionId = (item: CommandItem) => `${listId}-${encodeURIComponent(item.id)}`;
  const activeId = active ? optionId(active) : undefined;
  const declaredRequired = active?.kind === "capability" ? active.cap?.inputSchema.required : undefined;
  const required = Array.isArray(declaredRequired) ? declaredRequired.filter(field => typeof field === "string") : [];

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    input.current?.focus();
    return () => { if (dialog.open) dialog.close(); };
  }, []);

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId, active?.id]);

  function activate(item: CommandItem) {
    if (item.kind === "approval" || (item.kind === "action" && item.disabled)) return;
    close();
    if (item.kind === "action") item.run();
    else inspect(item.pkg.id, item.cap?.id);
  }

  function keys(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !items.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setSelectedId(items[(index + step + items.length) % items.length].id);
    } else if (event.key === "Enter" && !event.repeat && active) {
      event.preventDefault();
      // An approval is never an implicit default action.
      if (active.kind === "approval") ref.current?.querySelector<HTMLDetailsElement>(".command-seal summary")?.focus();
      else activate(active);
    }
  }

  return <dialog ref={ref} className="dialog modal command-menu" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="command-shell">
      <header className="command-head">
        <h2 id={titleId}>搜索与命令</h2>
        <button className="icon-button quiet" type="button" aria-label="关闭" title="关闭" onClick={close}><X size={17} /></button>
      </header>
      <div className="command-body">
        <div className="command-list">
          <label className="search command-search"><Search size={18} /><input ref={input} type="search" role="combobox" aria-label="搜索命令、连接包或能力"
            aria-autocomplete="list" aria-expanded={true} aria-controls={listId} aria-activedescendant={activeId}
            placeholder="搜索命令、连接包或能力" value={query} onChange={event => { setQuery(event.target.value); setSelectedId(undefined); }} onKeyDown={keys} /></label>
          <div id={listId} className="command-results" role="listbox" aria-label="搜索结果">
            {filtered.map(group => <div role="group" aria-label={group.label} key={group.label}>
              <p className="command-group-label" aria-hidden="true">{group.label}</p>
              {group.items.map(item => {
                const Icon = item.icon;
                const selected = active?.id === item.id;
                return <div key={item.id} id={optionId(item)} role="option" aria-selected={selected}
                  aria-disabled={item.kind === "action" && item.disabled ? true : undefined}
                  className={`command-item${item.kind === "approval" ? " command-item-human" : ""}`}
                  onMouseDown={event => event.preventDefault()} onClick={() => { setSelectedId(item.id); input.current?.focus(); }}
                  onDoubleClick={() => activate(item)}>
                  <Icon size={16} /><span><strong>{item.label}</strong>{item.kind === "capability" && <small>{item.pkg.name} · {item.cap?.id}</small>}
                    {item.kind === "approval" && <small>{item.item.packageId}</small>}</span>
                  {selected && <ChevronRight size={14} />}
                </div>;
              })}
            </div>)}
          </div>
          {!active && <p className="command-no-results muted" role="status">没有匹配的命令或能力</p>}
        </div>
        <div className="command-preview" aria-label="命令预览">
          {active ? active.kind === "approval" ?
            <div className="command-seal"><ApprovalDecision key={active.id} item={active.item} decide={studio.decide} /></div> : <>
              <h3>{active.label}</h3>
              {active.kind === "action" ? <>
                <p>{active.description}</p>
                <button type="button" className="button primary" disabled={active.disabled} onClick={() => activate(active)}><ArrowRight size={16} />{active.label}</button>
              </> : <>
                <code className="muted break-text">{active.pkg.id}{active.cap ? " / " + active.cap.id : ""}</code>
                {active.cap ? <>
                  <div className="row wrap"><Badge dot tone={safetyTone[active.cap.safetyLevel]}>{safetyLabels[active.cap.safetyLevel]}</Badge><DriverBadge driver={active.cap.binding.type} /></div>
                  {active.cap.description && <p>{active.cap.description}</p>}
                  <div className="command-required"><strong>必填字段</strong>
                    {required.length ? <ul>{required.map(field => <li key={field}><code>{field}</code></li>)}</ul> : <p className="muted">无</p>}</div>
                </> : <>
                  <p>{active.pkg.description || `${active.pkg.capabilities.length} 项已注册能力`}</p>
                  <div className="row wrap">{protocols.filter(protocol => active.pkg.exposedProtocols[protocol]).map(protocol => <Badge key={protocol}>{protocol === "openapi" ? "OpenAPI" : protocol.toUpperCase()}</Badge>)}</div>
                </>}
                <div className="row wrap">{active.cap && <button type="button" className="button primary" onClick={() => { close(); play(active.pkg.id, active.cap!.id); }}><ArrowRight size={16} />前往调试</button>}
                  <button type="button" className="button" onClick={() => activate(active)}>查看详情</button></div>
              </>}
            </> : <Empty icon={Search} title="没有可预览的结果" />}
        </div>
      </div>
    </div>
  </dialog>;
}
