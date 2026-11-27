import type { Resource } from "@modelcontextprotocol/sdk/types.js";
import { serializeConnectPackage, type ConnectPackage } from "@everything-connect/ir";
import { exportSkillMarkdown, exportToolsManualMarkdown } from "./exporters.js";

/** Build read-only descriptors and text readers over the owner's immutable catalog snapshot. */
export function mcpPackageDocuments(packages: readonly ConnectPackage[], supplement: "evidence" | "tools") {
  let cached: { render: () => string; body: string } | undefined;
  const reader = (render: () => string) => () => {
    if (cached?.render === render) return cached.body;
    const body = render();
    if (Buffer.byteLength(body) <= 1024 * 1024) cached = { render, body };
    return body;
  };
  const resources = new Map<string, { resource: Resource; read: () => string }>();
  for (const pkg of packages) {
    const add = (key: string, title: string, mimeType: string, render: () => string) => {
      const name = pkg.id + "/" + key;
      const uri = "econnect://packages/" + name;
      resources.set(uri, { resource: { uri, name, title: pkg.name + " " + title, mimeType }, read: reader(render) });
    };
    add("ir", "ConnectIR", "application/json", () => serializeConnectPackage(pkg));
    add("skill", "SKILL.md", "text/markdown", () => exportSkillMarkdown(pkg));
    if (supplement === "tools") add("tools", "TOOLS.md", "text/markdown", () => exportToolsManualMarkdown(pkg));
    else add("evidence", "Evidence", "application/json", () => JSON.stringify({ packageId: pkg.id,
      capabilities: pkg.capabilities.map(cap => ({ capabilityId: cap.id, evidence: cap.evidence })) }, null, 2));
  }
  return { resources, reader };
}
