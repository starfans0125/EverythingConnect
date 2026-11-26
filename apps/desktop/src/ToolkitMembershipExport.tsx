import { useState, type FormEvent } from "react";
import type { MembershipBackupFileResult } from "@everything-connect/daemon";
import { message } from "./api.js";
import { DirectoryField } from "./ToolkitDirectoryField.js";
import { CopyButton } from "./ui.js";
import { useToolkitOperation } from "./useToolkitOperation.js";

export function ToolkitMembershipExport({ id, rootId, back }: { id: string; rootId: string; back: () => void }) {
  const [directory, setDirectory] = useState(""), [saved, setSaved] = useState<MembershipBackupFileResult>();
  const operation = useToolkitOperation("可再次保存到同一目录以核对文件。");
  function save(event: FormEvent) {
    event.preventDefault();
    if (!directory.trim() || operation.busy) return;
    setSaved(undefined);
    void operation.run<MembershipBackupFileResult>("toolkits/backup-membership", { installationId: id, outDir: directory.trim() }, setSaved);
  }
  return <form className="form" aria-label="保存成员备份" onSubmit={save}>
    <strong>保存成员备份 · {rootId}</strong>
    <DirectoryField label="备份保存目录" value={directory} busy={operation.busy} report={operation.setProblem}
      change={value => { setDirectory(value); setSaved(undefined); operation.clear(); }} />
    <div className="row wrap">
      <button type="submit" className="button primary" disabled={operation.busy || !directory.trim()}>{operation.busy ? "正在保存…" : "保存到此目录"}</button>
      {operation.busy && <button type="button" className="button" disabled={operation.stopping} onClick={operation.cancel}>{operation.stopping ? "正在取消" : "取消保存"}</button>}
      <button type="button" className="button" disabled={operation.busy} onClick={back}>返回成员校验</button>
    </div>
    {saved && <div className="form" role="status">
      <strong>{saved.alreadyPresent ? "已核对现有备份" : "成员备份已保存"}</strong>
      <code className="break-text">{saved.filePath}</code>
      <span className="muted">{saved.packageCount} 个成员 · {saved.bytes.toLocaleString()} 字节</span>
      <div className="row wrap"><CopyButton value={saved.filePath} label="复制文件路径" className="button compact" />
        {window.ecDesktop && <button type="button" className="button compact" onClick={() => void window.ecDesktop?.revealInFinder(saved.filePath).catch(error => operation.setProblem(message(error)))}>在文件夹中显示</button>}
      </div>
      <details className="details"><summary>文件 SHA-256</summary><code className="break-text">{saved.sha256}</code></details>
    </div>}
    {operation.notice && <p role="status" className="muted">{operation.notice}</p>}
    {operation.problem && <p role="alert" className="error">{operation.problem}</p>}
  </form>;
}
