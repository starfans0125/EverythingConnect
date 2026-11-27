import type { Capability, ConnectPackage } from "@everything-connect/ir";

export type GatewayProtocol = "mcp" | "acp" | "openapi";
export interface GatewayCommand { name: string; pkg: ConnectPackage; capability: Capability }

/** Build the name index from a snapshot already checked by validateConnectPackage. */
export function indexGatewayCatalog(packages: readonly ConnectPackage[], protocol: GatewayProtocol, qualifyNames = false) {
  const selected = packages.filter(pkg => Boolean(pkg.exposedProtocols[protocol]));
  if (new Set(selected.map(pkg => pkg.id)).size !== selected.length) throw new Error("Duplicate package ID in gateway");
  const commands = new Map<string, GatewayCommand>();
  for (const pkg of selected) for (const capability of pkg.capabilities) {
    const qualified = pkg.id + "." + capability.id;
    const name = qualifyNames || selected.length > 1 || (protocol === "acp" && ["help", "schema"].includes(capability.id)) ? qualified : capability.id;
    if (commands.has(name)) throw new Error("Duplicate gateway command: " + name);
    if (protocol === "mcp" && name.length > 128) throw new Error("MCP tool name exceeds 128 characters: " + name);
    commands.set(name, { name, pkg, capability });
  }
  return { selected, commands };
}
