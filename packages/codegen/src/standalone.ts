import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { errorMessage, parseConnectPackage, validateConnectPackage, validatePackageCatalog, type ConnectPackage, type Inputs } from "@everything-connect/ir";
import { DriverDispatcher, type DriverExecutionContext } from "@everything-connect/drivers";
import { AcpGatewayAgent, McpGatewayServer, OpenApiGatewayServer, parseFlagArguments, parseJsonObject } from "@everything-connect/transpilers";

async function readExportFile(location: URL): Promise<string> {
  const path = fileURLToPath(location);
  if (await realpath(path) !== path) throw new Error("Symbolic standalone package files are not allowed");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Expected a regular standalone package file");
    return await file.readFile("utf8");
  } finally { await file.close(); }
}
async function readExport(location: URL) {
  const pkg = parseConnectPackage(await readExportFile(location));
  const bundledFile = await readExportFile(new URL("./bundled-packages.json", location)).catch(error => {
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

export async function serveStandaloneOpenApi(location: URL, argv: readonly string[] = []): Promise<void> {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i], value = argv[++i];
    if (!["--port", "--token"].includes(flag) || flags.has(flag) || !value || value.startsWith("--")) {
      throw new Error("Usage: openapi-server.mjs [--port <n>] [--token <t>]");
    }
    flags.set(flag, value);
  }
  const port = flags.get("--port") ?? process.env.EC_OPENAPI_PORT ?? "0";
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error("Invalid OpenAPI port");
  const bearerToken = flags.get("--token") ?? process.env.EC_OPENAPI_TOKEN;
  const { pkg, context } = await readExport(location);
  const gateway = new OpenApiGatewayServer(pkg, { context, bearerToken });
  let stop!: () => void;
  const stopped = new Promise<void>(resolve => { stop = resolve; });
  process.once("SIGTERM", stop).once("SIGINT", stop);
  try {
    const { url, specUrl } = await gateway.listen({ port: Number(port) });
    process.stdout.write("OpenAPI gateway: " + url + "\nOpenAPI spec: " + specUrl + "\n");
    await stopped;
  } finally {
    process.off("SIGTERM", stop).off("SIGINT", stop);
    await gateway.close();
  }
}
