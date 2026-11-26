import { FileText, FolderOpen } from "lucide-react";
import { message } from "./api.js";

interface PathFieldProps { label: string; value: string; required?: boolean; busy: boolean; change: (value: string) => void; report: (problem: string) => void }

export function DirectoryField({ source, ...props }: PathFieldProps & { source?: boolean }) {
  return <ToolkitPathField {...props} kind={source ? "source" : "destination"} />;
}

export function ToolkitPathField({ label, value, kind, required = true, busy, change, report }: PathFieldProps & { kind: "source" | "destination" | "membership-backup" }) {
  const file = kind === "membership-backup", Icon = file ? FileText : FolderOpen;
  return <div className="toolkit-path"><label className="field">{label}<input value={value} required={required} disabled={busy}
    onChange={event => change(event.target.value)} spellCheck={false} /></label>
    {window.ecDesktop && <button type="button" className="button compact" disabled={busy} aria-label={"选择" + label} onClick={async () => {
      try {
        const selected = file ? await window.ecDesktop?.pickAppOrFile("membership-backup") : await window.ecDesktop?.pickExportDirectory(kind);
        if (selected) change(selected);
      }
      catch (error) { report(message(error)); }
    }}><Icon size={15} />{file ? "选择文件" : "选择目录"}</button>}
  </div>;
}
