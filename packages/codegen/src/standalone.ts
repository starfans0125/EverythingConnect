import { readFile } from "node:fs/promises";
import { errorMessage, parseConnectPackage, validateConnectPackage, validatePackageCatalog, type ConnectPackage, type Inputs } from "@everything-connect/ir";
import { DriverDispatcher, type DriverExecutionContext } from "@everything-connect/drivers";
import { AcpGatewayAgent, McpGatewayServer, parseFlagArguments, parseJsonObject } from "@everything-connect/transpilers";

async function readExport(location: URL) {
  const pkg = parseConnectPackage(await readFile(location, "utf8"));
  const bundledFile = await readFile(new URL("./bundled-packages.json", location), "utf8").catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "[]";
  });
  const bundled: unknown = JSON.parse(bundledFile);
  if (!Array.isArray(bundled)) throw new Error("bundled-packages.json must contain an array of packages");
  const catalog = [pkg, ...bundled.map(validateConnectPackage)];
  validatePackageCatalog(catalog);
  const byId = new Map(catalog.map(item => [item.id, item]));
  const context: DriverExecutionContext = { resolvePackage: id => byId.get(id) };
  return { pkg, context };
}

function usage(pkg: ConnectPackage, capability?: string): string {
  const match = pkg.capabilities.find(cap => cap.id === capability);
  return [
    pkg.name + " " + pkg.version,
    "Usage: ec [capability] [--key value ... | --input-json '<object>'] [--json] [--dry-run] [--schema]",
    "", match ? match.id + ": " + match.description + " (" + match.safetyLevel + ")" : "Capabilities:",
    ...(match ? [] : pkg.capabilities.map(cap => "  " + cap.id + "  " + cap.description)), "",
  ].join("\n");
}
function parseCli(argv: readonly string[]) {
  let capability: string | undefined, help = false, schema = false, dryRun = false, json = false;
  let inputJson: string | undefined;
  const flags: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") { flags.push(...argv.slice(i)); break; }
    if (token === "--json") json = true;
    else if (token === "--schema") schema = true;
    else if (token === "--help" || token === "-h") help = true;
    else if (token === "--dry-run") dryRun = true;
    else if (token === "--input-json" || token.startsWith("--input-json=")) {
      if (inputJson !== undefined) throw new Error("Duplicate --input-json");
      inputJson = token === "--input-json" ? argv[++i] : token.slice("--input-json=".length);
      if (inputJson === undefined) throw new Error("--input-json requires an object");
    } else if (capability === undefined && !token.startsWith("-")) capability = token;
    else flags.push(token);
  }
  if (inputJson !== undefined && flags.length) throw new Error("Use either --input-json or flags, not both");
  return { capability, help, schema, dryRun, json, inputJson, flags };
}

export async function runStandaloneCli(location: URL, argv: readonly string[]): Promise<number> {
  try {
    const { pkg, context } = await readExport(location);
    const options = parseCli(argv);
    if (!pkg.exposedProtocols.cli) throw new Error("CLI is disabled in this package");
    if (options.help || (!options.capability && !options.schema && argv.length === 0)) {
      process.stdout.write(usage(pkg, options.capability)); return 0;
    }
    if (!options.capability && options.schema) {
      process.stdout.write(JSON.stringify(Object.fromEntries(pkg.capabilities.map(cap => [cap.id, cap.inputSchema])), null, 2) + "\n");
      return 0;
    }
    const capability = pkg.capabilities.find(cap => cap.id === options.capability);
    if (!capability) throw new Error(options.capability ? "Unknown capability: " + options.capability : "Missing capability; see --help");
    if (options.schema) { process.stdout.write(JSON.stringify(capability.inputSchema, null, 2) + "\n"); return 0; }
    const args: Inputs = options.inputJson === undefined ? parseFlagArguments(options.flags, capability.inputSchema) :
      parseJsonObject(options.inputJson);
    const dispatcher = new DriverDispatcher();
    const controller = capability.binding.type === "pipeline" ? new AbortController() : undefined;
    let signalExitCode: number | undefined;
    const interrupt = () => { signalExitCode = 130; controller?.abort(new Error("Interrupted by SIGINT")); };
    const terminate = () => { signalExitCode = 143; controller?.abort(new Error("Interrupted by SIGTERM")); };
    if (controller) process.once("SIGINT", interrupt).once("SIGTERM", terminate);
    try {
      const result = await dispatcher.executeCapability(pkg, capability.id, args,
        { ...context, dryRun: options.dryRun, signal: controller?.signal });
      if (options.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      else if (result.ok) {
        const text = typeof result.output === "string" ? result.output : JSON.stringify(result.output ?? null, null, 2);
        process.stdout.write(text.endsWith("\n") ? text : text + "\n");
      } else process.stderr.write((result.error ?? "Capability failed") + "\n");
      return signalExitCode ?? (result.ok ? 0 : 1);
    } finally {
      if (controller) process.off("SIGINT", interrupt).off("SIGTERM", terminate);
      await dispatcher.close();
    }
  } catch (error) {
    process.stderr.write(errorMessage(error) + "\n");
    return 2;
  }
}

export async function serveStandaloneMcp(location: URL): Promise<void> {
  const { pkg, context } = await readExport(location);
  const gateway = new McpGatewayServer(pkg, { context });
  const server = await gateway.connect();
  const markClosed = new Promise<void>(resolve => {
    const previous = server.onclose;
    server.onclose = () => { previous?.(); resolve(); };
  });
  const stop = () => { void gateway.close().catch(() => undefined); };
  process.once("SIGTERM", stop).once("SIGINT", stop);
  try { await markClosed; }
  finally {
    process.off("SIGTERM", stop).off("SIGINT", stop);
    await gateway.close();
  }
}

export async function serveStandaloneAcp(location: URL): Promise<void> {
  const { pkg, context } = await readExport(location);
  const gateway = new AcpGatewayAgent(pkg, { context });
  const connection = gateway.start();
  const stop = () => connection.close();
  process.once("SIGTERM", stop).once("SIGINT", stop);
  try { await connection.closed; }
  finally {
    process.off("SIGTERM", stop).off("SIGINT", stop);
    await gateway.close();
  }
}
