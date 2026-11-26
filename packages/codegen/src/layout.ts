export const protocols = ["cli", "mcp", "acp", "openapi"] as const;
export type Protocol = typeof protocols[number];

export const protocolEntries: Record<Protocol, string> = {
  cli: "bin/cli.mjs", mcp: "src/mcp-server.mjs", acp: "src/acp-agent.mjs", openapi: "src/openapi-server.mjs",
};

// Files shipped by every target since integrity manifest v1.0.
export const sharedFiles = [
  "connect.ir.json", "src/runtime.mjs", "package.json", "README.md", "SKILL.md", "TOOLS.md",
  "scripts/invoke.mjs", "scripts/invoke.sh", "scripts/invoke.py", "scripts/invoke.ps1", "scripts/invoke.cmd",
  "schemas/tools.openai.json", "schemas/tools.anthropic.json", "schemas/tools.gemini.json", "schemas/openapi.json",
  "schemas/mcp-config.json", "schemas/acp-client.json",
] as const;
