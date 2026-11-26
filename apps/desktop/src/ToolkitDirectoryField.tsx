import { FolderOpen } from "lucide-react";
import { message } from "./api.js";

export function DirectoryField({ label, value, source, required = true, busy, change, report }: { label: string; value: string; source?: boolean; required?: boolean; busy: boolean;
  change: (value: string) => void; report: (problem: string) => void }) {
  return <div className="toolkit-path"><label className="field">{label}<input value={value} required={required} disabled={busy}
    onChange={event => change(event.target.value)} spellCheck={false} /></label>
    {window.ecDesktop && <button type="button" className="button compact" disabled={busy} aria-label={"选择" + label} onClick={async () => {
      try { const selected = await window.ecDesktop?.pickExportDirectory(source ? "source" : "destination"); if (selected) change(selected); }
      catch (error) { report(message(error)); }
    }}><FolderOpen size={15} />选择目录</button>}
  </div>;
}
