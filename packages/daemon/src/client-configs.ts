import type { ConnectPackage } from "@everything-connect/ir";

export interface ClientConfigOptions {
  stateDir: string;
  package?: ConnectPackage;
  mcpEndpoint?: string;
  openapiEndpoint?: string;
  cliLaunch?: { command: string; args?: readonly string[] };
}

const shell = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

export function generateClientConfigs({ stateDir, package: pkg, mcpEndpoint, openapiEndpoint, cliLaunch }: ClientConfigOptions) {
  const id = pkg?.id ?? "everything-connect";
  const selection = pkg ? ["--", pkg.id] : ["--all"];
  const launch = cliLaunch ?? { command: "ec" };
  const prefix = [...launch.args ?? []];
  const env = { ECONNECT_HOME: stateDir };
  const stdio = (protocol: "mcp" | "acp") => ({ command: launch.command, args: [...prefix, "serve", protocol, ...selection], env });
  const command = (...args: string[]) => "ECONNECT_HOME=" + shell(stateDir) + " " + [launch.command, ...prefix, ...args].map(shell).join(" ");
  const mcp = <T>(entry: T) => ({ mcpServers: { [id]: entry } });
  const mcpEnabled = pkg?.exposedProtocols.mcp !== false;
  const startHttp = !pkg && mcpEndpoint ? null : command("serve", "mcp", "--http-port", "43901", ...selection);
  const endpoint = !pkg && mcpEndpoint ? mcpEndpoint : "http://127.0.0.1:43901/mcp";
  const openapi = openapiEndpoint ?? "http://127.0.0.1:43902";
  const local = mcpEnabled ? mcp(stdio("mcp")) : null;
  const notes = [
    "Claude remote connectors cannot reach loopback. Its HTTP snippet launches a local stdio-to-HTTP bridge.",
    ...(mcpEnabled && startHttp ? ["Start the local HTTP endpoint before using an HTTP configuration."] : []),
    ...(!mcpEnabled ? ["Enable MCP exposure to configure an MCP client."] : []),
  ];
  const stringify = JSON.stringify;
  const toml = mcpEnabled ? [
    "[mcp_servers." + stringify(id) + "]", "command = " + stringify(launch.command),
    "args = " + stringify(stdio("mcp").args), "",
    "[mcp_servers." + stringify(id) + ".env]", "ECONNECT_HOME = " + stringify(stateDir), "",
  ].join("\n") : null;

  return {
    packageId: pkg?.id ?? null,
    claudeDesktop: {
      stdio: local,
      http: mcpEnabled ? mcp({ command: launch.command, args: [...prefix, "serve", "mcp", "--upstream", endpoint], env }) : null,
    },
    cursor: { stdio: local, http: mcpEnabled ? mcp({ url: endpoint }) : null },
    antigravity: { stdio: local, http: mcpEnabled ? mcp({ serverUrl: endpoint }) : null },
    zed: pkg?.exposedProtocols.acp !== false ? { agent_servers: { [id]: { type: "custom", ...stdio("acp") } } } : null,
    cli: { list: command("list"), calls: pkg?.exposedProtocols.cli ? pkg.capabilities.map(capability => ({
      capabilityId: capability.id, dryRun: command("call", pkg.id, capability.id, "--dry-run", "--json"),
    })) : [] },
    http: mcpEnabled ? { endpoint, start: startHttp } : null,
    openapi: !pkg || Boolean(pkg.exposedProtocols.openapi) ? {
      endpoint: openapi, specUrl: openapi + "/openapi.json",
      start: openapiEndpoint ? null : command("serve", "openapi", "--port", "43902", ...selection),
    } : null,
    deconstructor: { mcpServers: { "everything-connect-deconstructor": { command: launch.command, args: [...prefix, "deconstruct-mcp"], env } } },
    controlMcp: {
      stdio: { mcpServers: { "everything-connect": { command: launch.command, args: [...prefix, "mcp"], env } } },
      httpStart: command("mcp", "--http-port", "43905"),
      httpEndpoint: "http://127.0.0.1:43905/mcp",
    },
    toml,
    notes,
  };
}
export type ClientConfigs = ReturnType<typeof generateClientConfigs>;
