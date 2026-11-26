import { join } from "node:path";

export const protocols = ["cli", "mcp", "acp", "openapi"] as const;
export type Protocol = typeof protocols[number];
export type ToolkitClientProtocol = "mcp" | "acp";

export const protocolEntries: Record<Protocol, string> = {
  cli: "bin/cli.mjs", mcp: "src/mcp-server.mjs", acp: "src/acp-agent.mjs", openapi: "src/openapi-server.mjs",
};

export function toolkitClientConfig(id: string, dir: string, protocol: ToolkitClientProtocol, enabled: boolean,
  launch: { command: string; env?: Record<string, string> } = { command: "node" }) {
  const entry = { ...launch, args: [join(dir, protocolEntries[protocol])] };
  return protocol === "mcp" ? { mcpServers: enabled ? { [id]: entry } : {} }
    : { agent_servers: enabled ? { [id]: { type: "custom", ...entry } } : {} };
}

// Files shipped by every target since integrity manifest v1.0.
export const sharedFiles = [
  "connect.ir.json", "src/runtime.mjs", "package.json", "README.md", "SKILL.md", "TOOLS.md",
  "scripts/invoke.mjs", "scripts/invoke.sh", "scripts/invoke.py", "scripts/invoke.ps1", "scripts/invoke.cmd",
  "schemas/tools.openai.json", "schemas/tools.anthropic.json", "schemas/tools.gemini.json", "schemas/openapi.json",
  "schemas/mcp-config.json", "schemas/acp-client.json",
] as const;
