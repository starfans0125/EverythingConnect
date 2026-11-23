#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { delimiter, isAbsolute, resolve } from "node:path";
import { Argument, Command, InvalidArgumentError, Option } from "commander";
import {
  DaemonClient, EverythingConnectDaemon, fingerprintCapability, hostLinkTargets, type DestructivePolicy, type ExportRequest,
  type HostLinksRequest, type IngestRequest, type ProtocolExposure,
} from "@everything-connect/daemon";
import { startSelfHostMcpServer } from "@everything-connect/deconstructor/self-host-mcp";
import { errorMessage, parseConnectPackage, type ConnectPackage } from "@everything-connect/ir";
import { AcpGatewayAgent, McpGatewayServer, OpenApiGatewayServer, parseFlagArguments, parseJsonObject, startMcpStdioBridge } from "@everything-connect/transpilers";
import { completionScript, completionShells, type CompletionShell } from "./completion.js";

const program = new Command().name("ec").description("Discover, inspect and connect local capabilities across CLI, MCP, ACP and OpenAPI.")
  .version("0.5.0").enablePositionalOptions();
const bundledLauncher = process.versions.electron && process.env.ECONNECT_BUNDLED_CLI;
const cliLaunch = bundledLauncher && isAbsolute(bundledLauncher)
  ? { command: bundledLauncher } : { command: process.execPath, args: [resolve(process.argv[1])] };
const output = (value: string) => { process.stdout.write(value.endsWith("\n") ? value : value + "\n"); };
const json = (value: unknown) => output(JSON.stringify(value, null, 2) ?? "null");
const formatProtocols = (pkg: ConnectPackage) =>
  (["cli", "mcp", "acp", ...(pkg.exposedProtocols.openapi === undefined ? [] : ["openapi"] as const)] as const)
    .map(key => key.toUpperCase() + ":" + (pkg.exposedProtocols[key] ? "on" : "off")).join("  ");

async function useClient<T>(run: (client: DaemonClient) => Promise<T>): Promise<T> {
  const client = new DaemonClient({ cliLaunch });
  try { return await run(client); }
  finally { await client.close(); }
}

function requirePackage(pkg: ConnectPackage | undefined, id: string): ConnectPackage {
  if (!pkg) throw new Error("Unknown package: " + id);
  return pkg;
}

async function getPackage(client: DaemonClient, id: string): Promise<ConnectPackage> {
  return requirePackage(await client.getPackage(id), id);
}

async function packageCatalog(client: DaemonClient) {
  const packages = await client.listPackages();
  const byId = new Map(packages.map(pkg => [pkg.id, pkg]));
  return { packages, resolvePackage: (id: string) => byId.get(id) };
}

function integer(label: string, minimum: number, maximum: number) {
  return (raw: string): number => {
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
      throw new InvalidArgumentError(label + " must be an integer between " + minimum + " and " + maximum);
    }
    return value;
  };
}
const port = integer("Port", 0, 65535);
const idOption = () => new Option("--id <id>", "Override the generated package ID");
const saveOption = () => new Option("--save", "Register the resulting package");
const argsOption = () => new Option("--args <items...>", "Arguments for the server (use --args=--flag for dash-prefixed values)");
const absoluteCommand = (cmd: string) => /[/\\]/.test(cmd) ? resolve(cmd) : cmd;
const fileOrUrl = (path: string) => /^https?:\/\//i.test(path) ? path : resolve(path);
const cwd = process.cwd();
const ingestResult = (request: IngestRequest) => useClient(async client => json(await client.ingest(request)));
const ingest = program.command("ingest").description("Build an IR package from an existing protocol surface");

ingest.command("cli <binary>").description("Discover capabilities from CLI help")
  .addOption(idOption()).option("--no-subcommands", "Do not probe subcommand help").addOption(saveOption())
  .action((binary: string, options: { id?: string; subcommands: boolean; save?: boolean }) =>
    ingestResult({ kind: "cli", binary: absoluteCommand(binary), discoverSubcommands: options.subcommands, id: options.id, register: options.save, cwd }));

ingest.command("mcp").description("Discover an MCP server's advertised tools")
  .addOption(new Option("--transport <transport>", "MCP transport").choices(["stdio", "http"]).makeOptionMandatory())
  .requiredOption("--endpoint <cmdOrUrl>", "Executable for stdio or URL for HTTP").addOption(argsOption()).addOption(idOption()).addOption(saveOption())
  .action((options: { transport: "stdio" | "http"; endpoint: string; args?: string[]; id?: string; save?: boolean }) => {
    if (options.transport === "http" && options.args?.length) throw new Error("--args applies only to the stdio transport");
    return ingestResult({
      kind: "mcp", transport: options.transport, endpoint: options.transport === "stdio" ? absoluteCommand(options.endpoint) : options.endpoint,
      args: options.args, id: options.id, register: options.save, cwd,
    });
  });

ingest.command("acp").description("Discover an ACP agent's available commands")
  .requiredOption("--command <cmd>", "ACP executable").addOption(argsOption()).addOption(idOption()).addOption(saveOption())
  .action((options: { command: string; args?: string[]; id?: string; save?: boolean }) =>
    ingestResult({ kind: "acp", command: absoluteCommand(options.command), args: options.args, id: options.id, register: options.save, cwd }));

ingest.command("openapi <fileOrUrl>").description("Convert an OpenAPI JSON or YAML document")
  .option("--base-url <url>", "Override the API server base URL").addOption(idOption()).addOption(saveOption())
  .action((source: string, options: { baseUrl?: string; id?: string; save?: boolean }) =>
    ingestResult({ kind: "openapi", fileOrUrl: fileOrUrl(source), baseUrl: options.baseUrl, id: options.id, register: options.save, cwd }));

program.command("deconstruct <appPath>").description("Inspect a macOS app or Electron target and produce an IR draft")
  .option("--cdp-port <port>", "Probe a running Electron CDP port", integer("CDP port", 1, 65535))
  .option("--pid <pid>", "Select a running process", integer("PID", 1, 2 ** 31 - 1))
  .option("--sqlite <dbPaths...>", "Inspect the schema of explicitly selected SQLite databases")
  .option("--plist <plistPaths...>", "Inspect the schema of explicitly selected property lists")
  .addOption(saveOption()).option("--json", "Print report and draft package as JSON")
  .action((appPath: string, options: { cdpPort?: number; pid?: number; sqlite?: string[]; plist?: string[]; save?: boolean; json?: boolean }) =>
    useClient(async client => {
      const result = await client.deconstruct({ appPath: resolve(appPath), cdpPort: options.cdpPort, pid: options.pid,
        sqlitePaths: options.sqlite?.map(path => resolve(path)), plistPaths: options.plist?.map(path => resolve(path)), registerDraft: options.save });
      if (options.json) { json(result); return; }
      const { report, draftPackage } = result;
      output(report.target.name + " (" + report.target.appPath + ")");
      for (const probe of report.probes) {
        output(probe.layer + "  " + probe.status + "  " + probe.capabilities.length + " capabilities");
        for (const diagnostic of probe.diagnostics) output("  " + diagnostic);
      }
      output((options.save ? "Registered " : "Draft ") + draftPackage.id + " (" + report.capabilityCount + " capabilities)");
    }));

const hub = program.command("hub").description("Browse and install built-in ConnectHub templates");
hub.command("list").description("List built-in templates").option("--json", "Print JSON")
  .action((options: { json?: boolean }) => useClient(async client => {
    const templates = await client.listHubTemplates();
    if (options.json) json(templates);
    else for (const template of templates) {
      output(template.id + (template.platform ? " (macOS)" : "") + "  " + template.description);
    }
  }));

hub.command("install <templateId>").description("Register a built-in template with the daemon")
  .addOption(idOption()).option("--name <name>", "Override the package name").option("--cwd <dir>", "Git working directory")
  .option("--db-path <file>", "SQLite database file").option("--vault-dir <dir>", "Obsidian vault directory")
  .option("--blender-path <file>", "Override the Blender executable").option("--soffice-path <file>", "Override the LibreOffice executable")
  .option("--json", "Print JSON")
  .action((templateId: string, options: { id?: string; name?: string; cwd?: string; dbPath?: string; vaultDir?: string;
    blenderPath?: string; sofficePath?: string; json?: boolean }) =>
    useClient(async client => {
      const pkg = await client.installHubTemplate({ templateId, id: options.id, name: options.name,
        cwd: options.cwd ? resolve(options.cwd) : templateId === "git-essentials" ? cwd : undefined,
        dbPath: options.dbPath && resolve(options.dbPath), vaultDir: options.vaultDir && resolve(options.vaultDir),
        blenderPath: options.blenderPath && resolve(options.blenderPath), sofficePath: options.sofficePath && resolve(options.sofficePath) });
      if (options.json) json(pkg);
      else output("Registered " + pkg.id + " (" + pkg.capabilities.length + " capabilities)");
    }));

program.command("cdp-capture").description("Preview HTTP route shapes from a local development page without saving or replaying traffic")
  .requiredOption("--port <port>", "Local CDP port", integer("CDP port", 1, 65535))
  .option("--duration <ms>", "Capture duration in milliseconds", integer("Duration", 1, 30_000))
  .option("--max-requests <n>", "Maximum observations", integer("Request limit", 1, 500)).option("--json", "Print JSON")
  .action((options: { port: number; duration?: number; maxRequests?: number; json?: boolean }) => useClient(async client => {
    const preview = await client.synthesizeCdpTraffic({ port: options.port, durationMs: options.duration, maxRequests: options.maxRequests });
    if (options.json) json(preview);
    else {
      output(preview.traceCount + " HTTP observations (preview only)");
      for (const { method, pathTemplate, count } of preview.operations) output(method + " " + pathTemplate + "  " + count);
    }
  }));

program.command("deconstruct-mcp").description("Serve the deconstructor as a stdio MCP server")
  .option("--output-root <dir>", "Allow IR exports to an existing directory")
  .action((options: { outputRoot?: string }) => {
    let server: Awaited<ReturnType<typeof startSelfHostMcpServer>> | undefined;
    return holdServer(async () => {
      server = await startSelfHostMcpServer({
        outputRoot: options.outputRoot ?? process.env.EC_DECONSTRUCT_OUTPUT_ROOT,
        allowedReadRoots: process.env.EC_DECONSTRUCT_READ_ROOTS?.split(delimiter).filter(Boolean),
      });
    }, async () => { await server?.close(); }, true);
  });

program.command("register <irFile>").description("Register a JSON or YAML ConnectIR package")
  .option("--replace", "Replace an already registered package")
  .action((file: string, options: { replace?: boolean }) => useClient(async client => {
    const pkg = await client.register(parseConnectPackage(await readFile(file, "utf8")), { replace: options.replace === true });
    output("Registered " + pkg.id + " (" + pkg.capabilities.length + " capabilities)");
  }));

program.command("doctor [pkgId]").description("Check registered binding and evidence coordinates for drift")
  .option("--json", "Print JSON")
  .action((id: string | undefined, options: { json?: boolean }) => useClient(async client => {
    const report = id ? await client.doctorPackage(id) : await client.doctor();
    if (report.status === "broken") process.exitCode = 1;
    if (options.json) { json(report); return; }
    output("Health: " + report.status);
    for (const pkg of "packages" in report ? report.packages : [report]) {
      const { healthy, degraded, broken } = pkg.summary;
      output(pkg.packageId + ": " + pkg.status + " (" + healthy + " healthy, " + degraded + " degraded, " + broken + " broken)");
      for (const capability of pkg.capabilities) {
        output("  " + capability.capabilityId + ": " + capability.status);
        for (const check of capability.checks) output("    " + (check.ok ? "OK " : "!! ") + check.target + ": " + check.message);
      }
    }
  }));

program.command("verify [pkgId]").description("Verify capability contracts with deterministic sample inputs")
  .option("--live-read-only", "Also execute eligible read-only capabilities and validate output schemas")
  .option("--json", "Print JSON")
  .action((id: string | undefined, options: { liveReadOnly?: boolean; json?: boolean }) => useClient(async client => {
    const request = { liveReadOnly: options.liveReadOnly };
    const report = id ? await client.verifyPackage(id, request) : await client.verify(request);
    if (report.status === "failed") process.exitCode = 1;
    if (options.json) { json(report); return; }
    output("Verification: " + report.status);
    for (const pkg of "packages" in report ? report.packages : [report]) {
      const { verified, skipped, failed } = pkg.summary;
      output(pkg.packageId + ": " + pkg.status + " [" + pkg.mode + "] (" + verified + " verified, " + skipped + " skipped, " + failed + " failed)");
      for (const cap of pkg.capabilities) if (cap.status !== "verified") {
        output("  " + cap.capabilityId + ": " + cap.status + (cap.error ? " - " + cap.error : ""));
      }
    }
  }));

program.command("link").description("Preview or install registered packages in a host project")
  .requiredOption("--dir <targetDir>", "Existing project directory")
  .option("--targets <items...>", "Targets: " + hostLinkTargets.join(", "))
  .option("--pkg <ids...>", "Limit to these package IDs")
  .option("--apply", "Write the planned files")
  .option("--overwrite", "Allow replacing existing managed entries")
  .option("--json", "Print JSON")
  .action((options: { dir: string; targets?: string[]; pkg?: string[]; apply?: boolean; overwrite?: boolean; json?: boolean }) =>
    useClient(async client => {
      const targets = options.targets?.flatMap(group => group.split(",")).map(value => {
        const target = hostLinkTargets.find(item => item === value);
        if (!target) throw new InvalidArgumentError("Unknown host link target: " + value);
        return target;
      }) ?? [...hostLinkTargets];
      const request: HostLinksRequest = { targetDir: resolve(options.dir), targets: [...new Set(targets)], packageIds: options.pkg };
      if (!options.apply) {
        const plan = await client.planHostLinks(request);
        if (options.json) { json(plan); return; }
        output("Preview: " + plan.targetDir);
        for (const file of plan.files) output("  " + file.action + "  " + file.path);
        if (!plan.files.length) output("  No files planned.");
        return;
      }
      const result = await client.applyHostLinks({ ...request, overwrite: options.overwrite });
      if (options.json) { json(result); return; }
      for (const path of result.written) output("Written: " + path);
      for (const path of result.unchanged) output("Unchanged: " + path);
      for (const warning of result.warnings) output("Warning: " + warning);
    }));

program.command("list").description("List registered packages").option("--json", "Print JSON")
  .action((options: { json?: boolean }) => useClient(async client => {
    const packages = await client.listPackages();
    if (options.json) { json(packages); return; }
    if (!packages.length) output("No packages registered.");
    else for (const pkg of packages) output(pkg.id + "  " + pkg.capabilities.length + " capabilities  " + formatProtocols(pkg));
  }));

program.command("inspect <pkgId>").description("Inspect a package, capability bindings and their evidence")
  .addOption(new Option("--skill", "Print SKILL.md").conflicts(["openapi", "json"]))
  .addOption(new Option("--openapi", "Print the OpenAPI document").conflicts(["skill", "json"]))
  .option("--json", "Print JSON")
  .action((id: string, options: { skill?: boolean; openapi?: boolean; json?: boolean }) => useClient(async client => {
    if (options.skill) { output(await client.skill(id)); return; }
    if (options.openapi) { json(await client.openApi(id)); return; }
    const pkg = await getPackage(client, id);
    if (options.json) { json(pkg); return; }
    output(pkg.name + " (" + pkg.id + ") v" + pkg.version + "  " + formatProtocols(pkg));
    if (pkg.description) output(pkg.description);
    if (pkg.targetApp?.appPath) output("Target: " + pkg.targetApp.appPath);
    for (const cap of pkg.capabilities) {
      output("\n" + cap.id + "  " + cap.safetyLevel + "  " + cap.binding.type);
      if (cap.description) output("  " + cap.description);
      for (const evidence of cap.evidence) {
        output("  " + evidence.layer + " " + evidence.source + " at " + evidence.locator + " (confidence " + evidence.confidence + ")");
      }
    }
  }));

const switchOption = (protocol: string) => new Option("--" + protocol + " <on|off>", "Set " + protocol.toUpperCase() + " exposure")
  .choices(["on", "off"]);
program.command("toggle <pkgId>").description("Set protocol exposure on a registered package")
  .addOption(switchOption("cli")).addOption(switchOption("mcp")).addOption(switchOption("acp")).addOption(switchOption("openapi"))
  .action((id: string, options: Partial<Record<keyof ProtocolExposure, "on" | "off">>) => useClient(async client => {
    const exposure: ProtocolExposure = {};
    for (const key of ["cli", "mcp", "acp", "openapi"] as const) if (options[key]) exposure[key] = options[key] === "on";
    const pkg = await client.setProtocolExposure(id, exposure);
    output(pkg.id + "  " + formatProtocols(pkg));
  }));

class CapabilityCommand extends Command {
  override parseOptions(argv: string[]): { operands: string[]; unknown: string[] } {
    const marker = argv.indexOf("--");
    if (marker < 0) return super.parseOptions(argv);
    const parsed = super.parseOptions(argv.slice(0, marker));
    const tail = argv.slice(marker + 1), count = parsed.operands.length + parsed.unknown.length;
    const destination = parsed.unknown.length ? parsed.unknown : parsed.operands;
    if (count >= 2) destination.push("--", ...tail);
    else destination.push(...tail);
    return parsed;
  }
}

const call = new CapabilityCommand("call").description("Execute a capability, or preview it without driver side effects")
  .argument("<pkgId>").argument("<capabilityId>").argument("[extraFlags...]").allowUnknownOption()
  .option("--input-json <json>", "Provide an object matching the capability input schema")
  .option("--dry-run", "Preview without executing").option("--yes", "Approve this destructive call once")
  .option("--json", "Print the full driver result as JSON");
program.addCommand(call);
call.action((id: string, capabilityId: string, flags: string[],
  options: { inputJson?: string; dryRun?: boolean; yes?: boolean; json?: boolean }) => useClient(async client => {
  const { resolvePackage } = await packageCatalog(client);
  const pkg = requirePackage(resolvePackage(id), id);
  const cap = pkg.capabilities.find(item => item.id === capabilityId);
  if (!cap) throw new Error("Unknown capability: " + capabilityId);
  const args = {
    ...(options.inputJson === undefined ? {} : parseJsonObject(options.inputJson)),
    ...parseFlagArguments(flags, cap.inputSchema),
  };
  const result = await client.call({
    packageId: id, capabilityId, args, dryRun: options.dryRun, approveDestructive: options.yes, protocol: "cli",
    expectedCapability: fingerprintCapability(cap, pkg, resolvePackage),
  });
  if (options.json) json(result);
  else if (!result.ok) process.stderr.write((result.error ?? "Capability call failed") + "\n");
  else if (result.rawText !== undefined) output(result.rawText);
  else if (typeof result.output === "string") output(result.output);
  else json(result.output);
  if (!result.ok) process.exitCode = 1;
}));

async function holdServer(start: (stop: () => void) => void | Promise<void>, close: () => Promise<void>, stdio = false): Promise<void> {
  let stop!: () => void;
  const stopped = new Promise<void>(resolve => { stop = resolve; });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (stdio) process.stdin.once("end", stop);
  try {
    await start(stop);
    if (stdio && process.stdin.readableEnded) stop();
    await stopped;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    if (stdio) process.stdin.off("end", stop);
    await close();
  }
}

const serve = program.command("serve").description("Run an EverythingConnect service");
interface ServeOptions {
  port: number; stateDir?: string; unixSocket?: boolean; mcpPort?: number; openapiPort?: number; destructivePolicy?: DestructivePolicy;
  studioDist?: string; open?: boolean;
}

function daemonOptions(command: Command): Command {
  return command.option("--port <port>", "Loopback control port (0 picks a free port)", port, 43900)
    .option("--state-dir <dir>", "Registry and daemon state directory")
    .option("--unix-socket", "Also listen on the state directory's daemon.sock")
    .option("--mcp-port <port>", "Enable a dedicated loopback MCP HTTP endpoint", port)
    .option("--openapi-port <port>", "Enable a dedicated loopback OpenAPI endpoint", port)
    .addOption(new Option("--destructive-policy <mode>", "Set destructive capability policy").choices(["prompt", "allow", "deny"]));
}

function openBrowser(url: string): void {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    process.stderr.write("Automatic Studio launch is unavailable on this platform.\n");
    return;
  }
  const child = spawn(process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", [url], {
    stdio: "ignore", detached: true,
  });
  child.once("error", error => process.stderr.write("Could not open Studio: " + errorMessage(error) + "\n"));
  child.once("exit", code => { if (code) process.stderr.write("Could not open Studio in the default browser.\n"); });
  child.unref();
}

function runDaemon(options: ServeOptions, studio = false) {
  const daemon = new EverythingConnectDaemon({
    port: options.port, stateDir: options.stateDir, unixSocket: options.unixSocket,
    mcp: options.mcpPort === undefined ? (studio ? { port: 0 } : undefined) : { port: options.mcpPort },
    openapi: options.openapiPort === undefined && !studio ? undefined : { port: options.openapiPort ?? 0 },
    destructivePolicy: options.destructivePolicy, studioDistDir: options.studioDist, cliLaunch,
  });
  return holdServer(async () => {
    await daemon.start();
    if (studio) {
      if (!daemon.studioUrl) throw new Error("Studio build not found. Build apps/desktop/dist or use --studio-dist <dir>.");
      output("Studio: " + daemon.studioUrl);
      if (options.open !== false) {
        const url = daemon.createStudioLaunchUrl();
        if (url) openBrowser(url);
      }
    } else output("Daemon: " + daemon.url);
    if (daemon.mcpEndpoint) output("MCP: " + daemon.mcpEndpoint);
    if (daemon.openapiEndpoint) output("OpenAPI: " + daemon.openapiEndpoint + "/openapi.json");
  }, () => daemon.close());
}

daemonOptions(serve.command("daemon").description("Run the local loopback control daemon"))
  .action((options: ServeOptions) => runDaemon(options));
daemonOptions(serve.command("studio").description("Run the daemon and open the built Studio UI"))
  .option("--studio-dist <dir>", "Directory containing the built Studio UI")
  .option("--no-open", "Do not launch a browser")
  .action((options: ServeOptions) => runDaemon(options, true));

async function selectPackages(client: DaemonClient, protocol: "mcp" | "acp" | "openapi", id?: string, all?: boolean) {
  if (id && all) throw new Error("Pass either a package ID or --all, not both");
  const { packages, resolvePackage } = await packageCatalog(client);
  if (!id) return { selected: packages.filter(pkg => Boolean(pkg.exposedProtocols[protocol])), resolvePackage };
  const pkg = requirePackage(resolvePackage(id), id);
  if (!pkg.exposedProtocols[protocol]) throw new Error(protocol.toUpperCase() + " exposure is disabled for " + id);
  return { selected: [pkg], resolvePackage };
}

serve.command("mcp [pkgId]").description("Serve registered capabilities over MCP")
  .option("--all", "Expose all MCP-enabled packages (the default without a package ID)")
  .option("--http-port <port>", "Use Streamable HTTP instead of stdio", port)
  .option("--upstream <url>", "Bridge stdio to an existing loopback MCP HTTP endpoint")
  .action((id: string | undefined, options: { all?: boolean; httpPort?: number; upstream?: string }) => {
    if (options.upstream !== undefined) {
      if (id || options.all || options.httpPort !== undefined) throw new Error("--upstream cannot be combined with a package ID, --all, or --http-port");
      let bridge: Awaited<ReturnType<typeof startMcpStdioBridge>> | undefined;
      return holdServer(async stop => {
        bridge = await startMcpStdioBridge(options.upstream!);
        void bridge.closed.then(stop);
      }, async () => { await bridge?.close(); }, true);
    }
    return useClient(async client => {
      const { selected, resolvePackage } = await selectPackages(client, "mcp", id, options.all);
      const gateway = new McpGatewayServer(selected, {
        executor: (pkg, capabilityId, args, context) => client.call({
          packageId: pkg.id, capabilityId, args, protocol: "mcp", dryRun: context.dryRun,
          expectedCapability: fingerprintCapability(pkg.capabilities.find(cap => cap.id === capabilityId)!, pkg, resolvePackage),
        }, context.signal),
      });
      return holdServer(async stop => {
        if (options.httpPort !== undefined) output((await gateway.listen({ port: options.httpPort })).url);
        else {
          const server = await gateway.connect();
          const close = server.onclose;
          server.onclose = () => { close?.(); stop(); };
        }
      }, () => gateway.close(), options.httpPort === undefined);
    });
  });

serve.command("acp [pkgId]").description("Serve a deterministic ACP agent over stdio")
  .option("--all", "Expose all ACP-enabled packages (the default without a package ID)")
  .option("--no-confirm", "Explicitly permit destructive ACP commands without host confirmation")
  .action((id: string | undefined, options: { all?: boolean; confirm: boolean }) => useClient(async client => {
    const { selected, resolvePackage } = await selectPackages(client, "acp", id, options.all);
    const agent = new AcpGatewayAgent(selected, {
      requireConfirmation: options.confirm,
      executor: (pkg, capabilityId, args, context) => {
        const capability = pkg.capabilities.find(cap => cap.id === capabilityId)!;
        return client.call({
          packageId: pkg.id, capabilityId, args, protocol: "acp", dryRun: context.dryRun,
          approveDestructive: capability.safetyLevel === "destructive", expectedCapability: fingerprintCapability(capability, pkg, resolvePackage),
        }, context.signal);
      },
    });
    return holdServer(stop => { void agent.start().closed.then(stop, stop); }, () => agent.close(), true);
  }));

serve.command("openapi [pkgId]").description("Serve registered capabilities as a loopback OpenAPI gateway")
  .option("--all", "Expose all OpenAPI-enabled packages (the default without a package ID)")
  .option("--port <port>", "Loopback port (0 picks a free port)", port, 0)
  .option("--token <token>", "Require bearer authentication (defaults to EC_OPENAPI_TOKEN)")
  .action((id: string | undefined, options: { all?: boolean; port: number; token?: string }) => useClient(async client => {
    const { selected, resolvePackage } = await selectPackages(client, "openapi", id, options.all);
    const gateway = new OpenApiGatewayServer(selected, {
      bearerToken: options.token ?? process.env.EC_OPENAPI_TOKEN,
      executor: (pkg, capabilityId, args, context) => client.call({
        packageId: pkg.id, capabilityId, args, protocol: "openapi", dryRun: context.dryRun,
        expectedCapability: fingerprintCapability(pkg.capabilities.find(cap => cap.id === capabilityId)!, pkg, resolvePackage),
      }, context.signal),
    });
    return holdServer(async () => {
      const listener = await gateway.listen({ port: options.port });
      output("OpenAPI: " + listener.url);
      output("OpenAPI spec: " + listener.specUrl);
    }, () => gateway.close());
  }));

program.command("export <pkgId>").description("Export a standalone protocol package")
  .requiredOption("--out <dir>", "New or empty output directory")
  .addOption(new Option("--target <protocol>", "Export target").choices(["cli", "mcp", "acp", "openapi", "all"]).default("all"))
  .action((packageId: string, options: { out: string; target: ExportRequest["target"] }) => useClient(async client => {
    const result = await client.export({ packageId, outDir: resolve(options.out), target: options.target });
    output("Exported " + result.files.length + " files to " + result.outDir);
  }));

program.command("apps").description("List running macOS GUI apps and Accessibility permission")
  .option("--json", "Print JSON")
  .action((options: { json?: boolean }) => useClient(async client => {
    const result = await client.runningApps();
    if (options.json) json(result);
    else {
      output("Accessibility: " + (result.accessibilityTrusted === null ? "unknown" : result.accessibilityTrusted ? "granted" : "not granted"));
      for (const app of result.apps) output(app.pid + "  " + app.name + "  " + app.bundleId + (app.bundlePath ? "  " + app.bundlePath : ""));
      for (const error of result.errors) process.stderr.write(error + "\n");
    }
    if (result.errors.length) process.exitCode = 1;
  }));

program.command("completion").description("Print a shell completion script")
  .addArgument(new Argument("<shell>").choices([...completionShells]))
  .action((shell: CompletionShell) => output(completionScript(program, shell)));

// Electron's RunAsNode mode supplies Node-style argv, not packaged GUI argv.
await program.parseAsync(process.argv, { from: "node" }).catch(error => {
  process.stderr.write("ec: " + errorMessage(error) + "\n");
  process.exitCode = 1;
});
