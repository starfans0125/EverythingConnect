#!/usr/bin/env node
import manifest from "../package.json" with { type: "json" };
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, isAbsolute, resolve } from "node:path";
import { Argument, Command, InvalidArgumentError, Option } from "commander";
import { generateToolkitClientConfig, recoverStandaloneToolkit, verifyStandaloneToolkit, type ToolkitClientProtocol } from "@everything-connect/codegen";
import {
  conversionProfiles, DaemonClient, DaemonRequestError, TaskReceiptError, EverythingConnectControlMcpServer, EverythingConnectDaemon, fingerprintCapability, isPackageId, packageRevision,
  hostLinkTargets, studioReceiptFragment, type ControlToolMode, type DestructivePolicy, type ExportRequest, type HostLinksRequest, type IngestRequest,
  jobHistoryStates, parseJobObservationContext, receiptReference, receiptReferenceSchema, taskReceiptStates, type ReceiptSelector,
  type AuditFilter, type JobHistoryQuery, type NativeControlRequest, type ProtocolExposure, type TaskReceipt, type TaskReceiptState,
} from "@everything-connect/daemon";
import { startSelfHostMcpServer } from "@everything-connect/deconstructor/self-host-mcp";
import { compileConnectPackage, errorMessage, parseConnectPackage, type ConnectPackage } from "@everything-connect/ir";
import { stringifyStructuredDocument } from "@everything-connect/ir/document";
import { AcpGatewayAgent, McpGatewayServer, OpenApiGatewayServer, parseFlagArguments, readCliJsonObject, readCliJsonStream, startMcpStdioBridge, withCliSignals } from "@everything-connect/transpilers";
import { checkCompileOutput, readCompileInput, writeCompileOutput } from "./compile-output.js";
import { completionScript, completionShells, type CompletionShell } from "./completion.js";

const program = new Command().name("ec").description("Discover, inspect and connect local capabilities across CLI, MCP, ACP and OpenAPI.")
  .version(manifest.version).enablePositionalOptions();
const bundledLauncher = process.versions.electron && process.env.ECONNECT_BUNDLED_CLI;
const cliLaunch = bundledLauncher && isAbsolute(bundledLauncher)
  ? { command: bundledLauncher } : { command: process.execPath, args: [resolve(process.argv[1])] };
const output = (value: string) => { process.stdout.write(value.endsWith("\n") ? value : value + "\n"); };
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err?.code === "EPIPE") process.exit(0);
  throw err;
});
const json = (value: unknown) => output(JSON.stringify(value, null, 2) ?? "null");
const formatProtocols = (pkg: ConnectPackage) =>
  (["cli", "mcp", "acp", ...(pkg.exposedProtocols.openapi === undefined ? [] : ["openapi"] as const)] as const)
    .map(key => key.toUpperCase() + ":" + (pkg.exposedProtocols[key] ? "on" : "off")).join("  ");

async function useClient<T>(run: (client: DaemonClient) => Promise<T>, options: { persistLocalAudit?: boolean; stateDir?: string } = {}): Promise<T> {
  const client = new DaemonClient({ cliLaunch, ...options });
  try { return await run(client); }
  finally { await client.close(); }
}

async function withInterrupts(run: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const code = await withCliSignals(async signal => { await run(signal); return 0; });
  if (code) process.exitCode = code;
}

function requirePackage(pkg: ConnectPackage | undefined, id: string): ConnectPackage {
  if (!pkg) throw new Error("Unknown package: " + id);
  return pkg;
}

async function getPackage(client: DaemonClient, id: string): Promise<ConnectPackage> {
  return requirePackage(await client.getPackage(id), id);
}

async function packageCatalog(client: DaemonClient, signal?: AbortSignal) {
  const packages = await client.listPackages(signal);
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
function localPath(value: string): string {
  if (!value.trim() || value.includes("\0")) throw new InvalidArgumentError("Expected a local path");
  return resolve(value);
}
const idOption = () => new Option("--id <id>", "Override the generated package ID");
const saveOption = () => new Option("--save", "Register the resulting package");
const argsOption = () => new Option("--args <items...>", "Arguments for the server (use --args=--flag for dash-prefixed values)");
const absoluteCommand = (cmd: string) => /[/\\]/.test(cmd) ? resolve(cmd) : cmd;
const fileOrUrl = (path: string) => /^https?:\/\//i.test(path) ? path : resolve(path);
const cwd = process.cwd();
const ingestResult = (request: IngestRequest) => useClient(async client => json(await client.ingest(request)));
const ingest = program.command("ingest").description("Build an IR package from an existing protocol surface");

ingest.command("cli <binary>").description("Discover capabilities from CLI help")
  .option("--entry-file <file>", "Pass a local CLI script to the interpreter", localPath)
  .addOption(idOption()).option("--no-subcommands", "Do not probe subcommand help").addOption(saveOption())
  .action((binary: string, options: { id?: string; entryFile?: string; subcommands: boolean; save?: boolean }) =>
    ingestResult({ kind: "cli", binary: absoluteCommand(binary), entryFile: options.entryFile, discoverSubcommands: options.subcommands, id: options.id, register: options.save, cwd }));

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

program.command("convert <target>").description("Auto-detect and convert any software (.app, CLI, OpenAPI/Swagger, MCP, SQLite, Plist, ASAR) into ConnectIR — works standalone with zero AI")
  .addOption(idOption())
  .option("--name <name>", "Override the package display name")
  .option("--base-url <url>", "Override base URL for OpenAPI/Swagger targets")
  .option("--cdp-port <port>", "Probe a running Electron/Chromium CDP port", integer("CDP port", 1, 65535))
  .option("--pid <pid>", "Select a running process", integer("PID", 1, 2 ** 31 - 1))
  .option("--sqlite <dbPaths...>", "Attach additional SQLite databases")
  .option("--plist <plistPaths...>", "Attach additional property lists")
  .option("--protocols <list>", "Comma-separated protocols to enable (cli,mcp,acp,openapi)")
  .addOption(new Option("--profile <profile>", "Filter capabilities for a target requirement profile").choices([...conversionProfiles]))
  .option("--goal <instruction>", "Deterministic requirement/goal (CN/EN) to prioritize matching capabilities and compile a native multi-step workflow without AI")
  .option("--launch", "Launch the target macOS .app if not running so live menus and UI controls are captured")
  .option("--attach-cdp", "When launching an Electron .app, attach a local loopback CDP debugging port")
  .option("--verify-native", "Run live read-only native OS control readiness verification")
  .option("--export-out <dir>", "Also export a standalone runnable bundle to this directory")
  .addOption(new Option("--export-target <target>", "Standalone export target").choices(["cli", "mcp", "acp", "openapi", "all"]))
  .option("--no-infer-safety", "Keep conservative destructive safety level on discovered CLI commands")
  .option("--no-verify", "Skip dry-run contract verification")
  .addOption(saveOption())
  .option("--replace", "Replace an existing package when saving")
  .option("--json", "Print full conversion report as JSON")
  .action((target: string, options: {
    id?: string; name?: string; baseUrl?: string; cdpPort?: number; pid?: number; sqlite?: string[]; plist?: string[];
    protocols?: string; profile?: (typeof conversionProfiles)[number]; goal?: string; launch?: boolean; attachCdp?: boolean;
    verifyNative?: boolean; exportOut?: string; exportTarget?: ExportRequest["target"];
    inferSafety: boolean; verify: boolean; save?: boolean; replace?: boolean; json?: boolean;
  }) => useClient(async client => {
    let exposeProtocols: ProtocolExposure | undefined;
    if (options.protocols !== undefined) {
      const enabled = new Set(options.protocols.split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
      for (const item of enabled) {
        if (!["cli", "mcp", "acp", "openapi"].includes(item)) throw new InvalidArgumentError("Unknown protocol: " + item);
      }
      exposeProtocols = { cli: enabled.has("cli"), mcp: enabled.has("mcp"), acp: enabled.has("acp"), openapi: enabled.has("openapi") };
    }
    const result = await client.convert({
      target, id: options.id, name: options.name, baseUrl: options.baseUrl, cdpPort: options.cdpPort, pid: options.pid,
      sqlitePaths: options.sqlite?.map(p => resolve(p)), plistPaths: options.plist?.map(p => resolve(p)),
      exposeProtocols, profile: options.profile, goal: options.goal, launchIfNeeded: options.launch, attachCdp: options.attachCdp,
      verifyNative: options.verifyNative, exportOutDir: options.exportOut && resolve(options.exportOut), exportTarget: options.exportTarget,
      inferSafety: options.inferSafety, verify: options.verify,
      register: options.save, replace: options.replace, cwd,
    });
    if (options.json) { json(result); return; }
    output(result.package.name + " [" + result.detectedKind + "]  readiness " + result.fusion.readinessScore + "/100");
    if (result.archiveDirectory) output("Extracted files: " + result.archiveDirectory);
    output("Strategies: " + result.strategies.join(", "));
    output("Capabilities: " + result.package.capabilities.length + " (" +
      Object.entries(result.fusion.byDriver).map(([k, v]) => k + ":" + v).join(", ") + ")");
    if (result.verification) {
      const { verified, skipped, failed } = result.verification.summary;
      output("Contracts: " + result.verification.status + " (" + verified + " verified, " + skipped + " skipped, " + failed + " failed)");
    }
    if (result.nativeControl) {
      const nc = result.nativeControl;
      output("Native control: " + (nc.guaranteedNativeControl ? "VERIFIED" : "NOT READY") +
        " (menus:" + nc.menuCommandCount + ", ui:" + nc.interactiveElementCount + ", windows:" + nc.windowCount + ")");
      for (const diag of nc.diagnostics) output("  Note: " + diag);
    }
    if (result.goalPlan?.pipelineCapability) {
      output("Goal workflow: " + result.goalPlan.pipelineCapability.id + " (" + result.goalPlan.steps.length + " deterministic step(s))");
    }
    if (result.exported) {
      output("Exported: " + result.exported.files.length + " files to " + result.exported.outDir);
      if (result.exported.cleanupWarning) process.stderr.write(result.exported.cleanupWarning + "\n");
    }
    for (const rec of result.fusion.recommendations) output("  Tip: " + rec);
    output((options.save ? "Registered " : "Converted ") + result.package.id + "  " + formatProtocols(result.package));
  }));

program.command("unpack <target>").description("Zero-AI full unpack & conversion workspace: extracts ASAR sources, menus, ConnectIR, SKILL.md, OpenAPI & standalone bundle")
  .requiredOption("--out <dir>", "Output directory for unpacked artifacts")
  .addOption(idOption())
  .option("--name <name>", "Override the package display name")
  .addOption(new Option("--profile <profile>", "Filter capabilities for a requirement profile").choices([...conversionProfiles]))
  .option("--goal <instruction>", "Deterministic requirement/goal (CN/EN) to compile into a native workflow")
  .option("--launch", "Launch target macOS .app if not running to capture live menus and UI controls")
  .option("--attach-cdp", "When launching an Electron .app, attach loopback CDP debugging")
  .option("--no-asar", "Skip extracting Electron .asar files to disk")
  .option("--asar-filter <text>", "Only unpack ASAR members matching substring")
  .option("--no-standalone", "Skip generating standalone executable bundle")
  .addOption(new Option("--export-target <target>", "Standalone export target").choices(["cli", "mcp", "acp", "openapi", "all"]).default("all"))
  .option("--no-save", "Do not register the converted package in EverythingConnect")
  .option("--json", "Print full unpack result as JSON")
  .action((target: string, options: {
    out: string; id?: string; name?: string; profile?: (typeof conversionProfiles)[number]; goal?: string;
    launch?: boolean; attachCdp?: boolean; asar: boolean; asarFilter?: string; standalone: boolean;
    exportTarget: ExportRequest["target"]; save: boolean; json?: boolean;
  }) => useClient(async client => {
    const result = await client.unpack({
      target, outDir: resolve(options.out), id: options.id, name: options.name, profile: options.profile,
      goal: options.goal, launchIfNeeded: options.launch, attachCdp: options.attachCdp,
      extractAsar: options.asar, asarFilter: options.asarFilter, exportStandalone: options.standalone,
      exportTarget: options.exportTarget, register: options.save, verifyNative: true, cwd,
    });
    if (options.json) { json(result); return; }
    output("Unpacked " + result.conversion.package.name + " -> " + result.outDir);
    output("Package: " + result.conversion.package.id + " (" + result.conversion.package.capabilities.length + " capabilities)");
    if (result.unpackedAsars.length) {
      const files = result.unpackedAsars.reduce((sum, a) => sum + a.extracted.length, 0);
      output("ASAR extracted: " + files + " file(s) from " + result.unpackedAsars.length + " archive(s)");
    }
    if (result.conversion.nativeControl) {
      const nc = result.conversion.nativeControl;
      output("Native control: " + (nc.guaranteedNativeControl ? "VERIFIED" : "NOT READY") +
        " (menus:" + nc.menuCommandCount + ", ui:" + nc.interactiveElementCount + ", windows:" + nc.windowCount + ")");
    }
    if (result.standaloneExport) output("Standalone bundle: " + result.standaloneExport.outDir);
  }));

const controlCmd = program.command("control").description("Zero-AI native macOS app control (menus, buttons, text fields, shortcuts, window text & deterministic workflows)");
function runNativeControlCli(
  target: string,
  action: NativeControlRequest["action"],
  extra: Partial<NativeControlRequest>,
  opts: { launch?: boolean; dryRun?: boolean; yes?: boolean; json?: boolean },
) {
  return useClient(async client => {
    const res = await client.nativeControl({
      target, action, ...extra, launchIfNeeded: opts.launch, dryRun: opts.dryRun, approveDestructive: opts.yes, cwd,
    });
    if (opts.json) json(res);
    else if (!res.ok) process.stderr.write((res.error ?? "Native control failed") + "\n");
    else json(res.data);
    if (!res.ok) process.exitCode = 1;
  });
}
const controlOpts = (cmd: Command) => cmd
  .option("--launch", "Launch the target macOS .app if not running")
  .option("--dry-run", "Preview without side effects")
  .option("--yes", "Approve destructive actions")
  .option("--json", "Print full response JSON");

controlOpts(controlCmd.command("status <target>").description("Verify live native OS control readiness on the target app"))
  .action((target: string, opts) => runNativeControlCli(target, "verify", {}, opts));
controlOpts(controlCmd.command("verify <target>").description("Verify live native OS control readiness on the target app"))
  .action((target: string, opts) => runNativeControlCli(target, "verify", {}, opts));
controlOpts(controlCmd.command("menus <target>").description("List all live native macOS Menu Bar commands and shortcuts"))
  .action((target: string, opts) => runNativeControlCli(target, "menus", {}, opts));
controlOpts(controlCmd.command("ui <target> [query]").description("Snapshot or search live UI controls"))
  .action((target: string, query: string | undefined, opts) => runNativeControlCli(target, "ui", { query }, opts));
controlOpts(controlCmd.command("read <target>").description("Read visible text from the active window (excludes password fields)"))
  .action((target: string, opts) => runNativeControlCli(target, "read", {}, opts));
controlOpts(controlCmd.command("menu <target> <menuPath>").description("Click a native macOS menu bar item (e.g. 'File > New')"))
  .action((target: string, menuPath: string, opts) => runNativeControlCli(target, "menu", { value: menuPath }, opts));
controlOpts(controlCmd.command("click <target> <textOrSelector>").description("Click a UI button/control by visible text, label, id, or AX selector"))
  .action((target: string, query: string, opts) => runNativeControlCli(target, "click", { query }, opts));
controlOpts(controlCmd.command("fill <target> <fieldQuery> <text>").description("Focus and fill a non-secure field by label, id, or AX selector"))
  .action((target: string, query: string, value: string, opts) => runNativeControlCli(target, "fill", { query, value }, opts));
controlOpts(controlCmd.command("key <target> <combo>").description("Send a native keyboard shortcut (e.g. 'cmd+k', 'return')"))
  .action((target: string, value: string, opts) => runNativeControlCli(target, "key", { value }, opts));
controlOpts(controlCmd.command("wait <target> <query>").option("--timeout <ms>", "Wait timeout in ms", integer("Timeout", 100, 30_000), 5000).description("Wait until a UI element or text appears"))
  .action((target: string, query: string, opts) => runNativeControlCli(target, "wait", { query, timeoutMs: opts.timeout }, opts));
controlOpts(controlCmd.command("window <target> <operation>").description("List, focus, raise, minimize, or close windows"))
  .action((target: string, value: string, opts) => runNativeControlCli(target, "window", { value }, opts));
controlOpts(controlCmd.command("run <target> <instruction>").description("Compile and execute a deterministic CN/EN multi-step native workflow without AI"))
  .action((target: string, goal: string, opts) => runNativeControlCli(target, "run", { goal }, opts));

const printToolsCatalog = (asJson?: boolean) => useClient(async client => {
  const catalog = await client.toolkitCatalog();
  if (asJson) { json(catalog); return; }
  output("Bundled native tools:");
  for (const t of catalog.bundled) output("  " + (t.available ? "[OK] " : "[--] ") + t.name + "  " + t.description + (t.path ? " (" + t.path + ")" : ""));
  output("\nBuilt-in one-click tool packs (enable via `ec tool enable <packId>`):");
  for (const p of catalog.builtinPacks) output("  " + p.id + "  " + p.name + " — " + p.description);
  output("\nDetected local compilation & conversion tools:");
  for (const t of catalog.system) output("  " + (t.available ? "[OK] " : "[--] ") + t.name.padEnd(14) + " " + t.description + (t.path ? " (" + t.path + ")" : ""));
});

program.command("tools").description("Inspect bundled native binaries, detected local tools, and built-in tool packs")
  .option("--json", "Print JSON")
  .action((options: { json?: boolean }) => printToolsCatalog(options.json));

const toolCmd = program.command("tool").description("Built-in ready-to-use compilation, conversion, formatting, and Apple Vision OCR tools");
toolCmd.command("list").description("List bundled tools, local toolchain, and built-in tool packs")
  .option("--json", "Print JSON")
  .action((options: { json?: boolean }) => printToolsCatalog(options.json));

toolCmd.command("enable <packId>").description("Enable and register a built-in tool pack (e.g. macos-vision-ocr, macos-media-converter, macos-dev-binary, macos-system-utils, ec-compiler-suite)")
  .addOption(idOption()).option("--name <name>", "Override display name").option("--json", "Print JSON")
  .action((packId: string, options: { id?: string; name?: string; json?: boolean }) => useClient(async client => {
    const pkg = await client.enableToolkit({ packId, id: options.id, name: options.name, replace: true });
    if (options.json) json(pkg);
    else output("Enabled built-in toolkit " + pkg.id + " (" + pkg.capabilities.length + " capabilities)  " + formatProtocols(pkg));
  }));

toolCmd.command("curl <commandOrFile>").description("Compile cURL command(s) or a .curl file into ConnectIR")
  .addOption(idOption()).option("--name <name>", "Override display name").addOption(saveOption()).option("--json", "Print JSON")
  .action((input: string, options: { id?: string; name?: string; save?: boolean; json?: boolean }) => useClient(async client => {
    const res = await client.runBuiltinTool({ tool: "compile-curl", input, id: options.id, name: options.name, register: options.save, cwd });
    json(res);
  }));

toolCmd.command("har <harFile>").description("Compile a browser/Charles/Proxyman .har archive into a secret-stripped ConnectIR package")
  .addOption(idOption()).option("--name <name>", "Override display name").addOption(saveOption()).option("--json", "Print JSON")
  .action((file: string, options: { id?: string; name?: string; save?: boolean; json?: boolean }) => useClient(async client => {
    const res = await client.runBuiltinTool({ tool: "compile-har", file: resolve(file), id: options.id, name: options.name, register: options.save, cwd });
    json(res);
  }));

toolCmd.command("postman <collectionJson>").description("Compile a Postman Collection v2.0/v2.1 JSON into ConnectIR")
  .addOption(idOption()).option("--name <name>", "Override display name").addOption(saveOption()).option("--json", "Print JSON")
  .action((file: string, options: { id?: string; name?: string; save?: boolean; json?: boolean }) => useClient(async client => {
    const res = await client.runBuiltinTool({ tool: "compile-postman", file: resolve(file), id: options.id, name: options.name, register: options.save, cwd });
    json(res);
  }));

toolCmd.command("script <scriptFile>").description("Compile a local .sh/.py/.mjs/.js/.applescript/.jxa script into ConnectIR")
  .addOption(idOption()).option("--name <name>", "Override display name").addOption(saveOption()).option("--json", "Print JSON")
  .action((file: string, options: { id?: string; name?: string; save?: boolean; json?: boolean }) => useClient(async client => {
    const res = await client.runBuiltinTool({ tool: "compile-script", file: resolve(file), id: options.id, name: options.name, register: options.save, cwd });
    json(res);
  }));

toolCmd.command("format-js <jsFile>").description("Structurally format / deminify a compressed JS file (e.g. unpacked Electron ASAR chunk)")
  .option("--out <file>", "Write formatted JS to file instead of stdout")
  .action((file: string, options: { out?: string }) => useClient(async client => {
    const res = await client.runBuiltinTool({ tool: "format-js", file: resolve(file), outFile: options.out && resolve(options.out), cwd }) as { content?: string };
    if (options.out) json(res);
    else output(res.content ?? "");
  }));

toolCmd.command("convert-spec <file>").description("Convert between ConnectIR JSON, ConnectIR YAML, OpenAPI 3.1, and SKILL.md")
  .addOption(new Option("--to <format>", "Target format").choices(["json", "yaml", "openapi", "skill"]).makeOptionMandatory())
  .action((file: string, options: { to: "json" | "yaml" | "openapi" | "skill" }) => useClient(async client => {
    const res = await client.runBuiltinTool({ tool: "convert-spec", file: resolve(file), to: options.to, cwd }) as { content: string };
    output(res.content);
  }));

toolCmd.command("ocr-image <imageFile>").description("Run built-in Apple Silicon Vision OCR (CN+EN) on a local image file")
  .option("--lang <langs>", "Comma-separated languages", "zh-Hans,zh-Hant,en-US")
  .action((file: string, options: { lang?: string }) => useClient(async client => {
    json(await client.runBuiltinTool({ tool: "ocr-image", file: resolve(file), lang: options.lang, cwd }));
  }));

toolCmd.command("ocr-window <bundleId>").description("Run built-in Apple Silicon Vision OCR on a live macOS app window")
  .option("--lang <langs>", "Comma-separated languages", "zh-Hans,zh-Hant,en-US")
  .action((bundleId: string, options: { lang?: string }) => useClient(async client => {
    json(await client.runBuiltinTool({ tool: "ocr-window", bundleId, lang: options.lang }));
  }));

toolCmd.command("find-text <target> <query>").description("Locate visible text coordinates in an image path or running app bundleId via Vision OCR")
  .option("--lang <langs>", "Comma-separated languages", "zh-Hans,zh-Hant,en-US")
  .action((target: string, query: string, options: { lang?: string }) => useClient(async client => {
    const isFile = target.includes("/") || /\.(?:png|jpe?g|tiff?|webp|heic|bmp|gif)$/i.test(target);
    json(await client.runBuiltinTool({
      tool: "find-text", query, lang: options.lang, cwd,
      ...(isFile ? { file: resolve(target) } : { bundleId: target }),
    }));
  }));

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
  .option("--if-revision <digest>", "Replace only the revision returned by inspect --revision")
  .action((file: string, options: { replace?: boolean; ifRevision?: string }) => useClient(async client => {
    const input = parseConnectPackage(await readFile(file));
    const pkg = options.ifRevision !== undefined ? await client.updatePackage(input.id, input, { expectedRevision: options.ifRevision })
      : await client.register(input, { replace: options.replace === true });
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
      const defaultLinkTargets = ["mcp-json", "cursor", "zed", "skills"] as const;
      const targets = options.targets?.flatMap(group => group.split(",")).flatMap(value => {
        if (value === "all") return [...hostLinkTargets];
        const target = hostLinkTargets.find(item => item === value);
        if (!target) throw new InvalidArgumentError("Unknown host link target: " + value);
        return [target];
      }) ?? [...defaultLinkTargets];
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

program.command("events").description("Stream live daemon events as JSON Lines")
  .option("--state-dir <dir>", "Registry and daemon state directory (defaults to ECONNECT_HOME)", localPath)
  .option("--type <eventType>", "Only emit events with this exact type")
  .option("--limit <count>", "Exit after this many matching events", integer("Event limit", 1, 2_147_483_647))
  .action((options: { stateDir?: string; type?: string; limit?: number }) => withInterrupts(signal => useClient(async client => {
    let count = 0;
    for await (const event of client.events(signal)) {
      if (options.type !== undefined && event.type !== options.type) continue;
      if (!process.stdout.write(JSON.stringify(event) + "\n")) await once(process.stdout, "drain", { signal });
      if (++count === options.limit) break;
    }
  }, { stateDir: options.stateDir })));

program.command("list").description("List registered packages").option("--json", "Print JSON")
  .option("--sync", "Print a versioned catalog snapshot as JSON")
  .option("--since <revision>", "Print changes since a previous catalog revision as JSON")
  .action((options: { json?: boolean; sync?: boolean; since?: string }) => useClient(async client => {
    if (options.sync || options.since !== undefined) { json(await client.syncCatalog(options.since)); return; }
    const packages = await client.listPackages();
    if (options.json) { json(packages); return; }
    if (!packages.length) output("No packages registered.");
    else for (const pkg of packages) output(pkg.id + "  " + pkg.capabilities.length + " capabilities  " + formatProtocols(pkg));
  }));

program.command("inspect <pkgId>").description("Inspect a package, capability bindings and their evidence")
  .addOption(new Option("--revision", "Print the current SHA-256 package revision").conflicts(["skill", "tools", "openapi", "json"]))
  .addOption(new Option("--skill", "Print SKILL.md").conflicts(["tools", "openapi", "json"]))
  .addOption(new Option("--tools", "Print TOOLS.md protocol invocation manual").conflicts(["skill", "openapi", "json"]))
  .addOption(new Option("--openapi", "Print the OpenAPI document").conflicts(["skill", "tools", "json"]))
  .option("--json", "Print JSON")
  .action((id: string, options: { skill?: boolean; tools?: boolean; openapi?: boolean; json?: boolean; revision?: boolean }) => useClient(async client => {
    if (options.skill) { output(await client.skill(id)); return; }
    if (options.tools) { output(await client.toolsManual(id)); return; }
    if (options.openapi) { json(await client.openApi(id)); return; }
    const pkg = await getPackage(client, id);
    if (options.revision) { output(packageRevision(pkg)); return; }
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
  .option("--if-revision <digest>", "Change only the revision returned by inspect --revision")
  .action((id: string, options: Partial<Record<keyof ProtocolExposure, "on" | "off">> & { ifRevision?: string }) => useClient(async client => {
    const exposure: ProtocolExposure = {};
    for (const key of ["cli", "mcp", "acp", "openapi"] as const) if (options[key]) exposure[key] = options[key] === "on";
    const pkg = await client.setProtocolExposure(id, exposure, { expectedRevision: options.ifRevision });
    output(pkg.id + "  " + formatProtocols(pkg));
  }));

program.command("unregister <pkgId>").description("Remove a package from the local registry")
  .option("--if-revision <digest>", "Remove only the revision returned by inspect --revision")
  .option("--json", "Print the removal result as JSON")
  .action((id: string, options: { ifRevision?: string; json?: boolean }) => useClient(async client => {
    const removed = await client.remove(id, { expectedRevision: options.ifRevision });
    if (options.json) json({ packageId: id, removed });
    else output((removed ? "Removed " : "Already absent: ") + id);
  }));

class CapabilityCommand extends Command {
  override parseOptions(argv: string[]): { operands: string[]; unknown: string[] } {
    const marker = argv.indexOf("--");
    if (marker < 0) return super.parseOptions(argv);
    const parsed = super.parseOptions(argv.slice(0, marker));
    const tail = argv.slice(marker + 1), count = parsed.operands.length + parsed.unknown.length;
    const destination = parsed.unknown.length ? parsed.unknown : parsed.operands;
    if (count >= this.registeredArguments.filter(arg => arg.required).length) destination.push("--", ...tail);
    else destination.push(...tail);
    return parsed;
  }
}

const call = new CapabilityCommand("call").description("Execute a capability, or preview it without driver side effects");
const callOnce = new CapabilityCommand("call-once").description("Execute a capability with a persistent idempotency key")
  .argument("<key>", "Stable identifier for this logical request")
  .option("--join <ms>", "Wait for the original matching attempt if it already exists", integer("Join timeout", 1, 2_147_483_647))
  .option("--print-join-receipt", "Print the acknowledged in-flight receipt to stderr as one JSON line")
  .option("--retry-of <receiptId>", "Retry the reviewed attempt once, using the same key and arguments")
  .option("--force-retry-unknown", "Allow the first unscoped retry after verifying an uncertain outcome");
for (const command of [call, callOnce]) {
  command.argument("<pkgId>").argument("<capabilityId>").argument("[extraFlags...]").allowUnknownOption()
    .option("--input-json <json>", "Provide a JSON object, or - to read UTF-8 JSON from stdin")
    .option("--retain-result", "Persist an eligible successful result for later receipt lookup")
    .addOption(new Option("--print-receipt-ref", "Print the committed receipt reference to stderr before the result").conflicts("printJoinReceipt"))
    .option("--persist-local-audit", "Keep the audit, including inputs, for a new call executed without a daemon")
    .option("--dry-run", "Preview without executing").option("--yes", "Approve this destructive call once")
    .option("--json", "Print the full driver result as JSON");
  program.addCommand(command);
}

type CallOptions = { inputJson?: string; dryRun?: boolean; yes?: boolean; json?: boolean; forceRetryUnknown?: boolean; retryOf?: string; join?: number; printJoinReceipt?: boolean; printReceiptRef?: boolean; retainResult?: boolean; persistLocalAudit?: boolean };
const runCall = async (id: string, capabilityId: string, flags: string[], options: CallOptions, idempotencyKey?: string) => {
  if (options.printJoinReceipt && options.join === undefined) throw new Error("--print-join-receipt requires --join <ms>");
  const status = await withCliSignals(signal => useClient(async client => {
    const { resolvePackage } = await packageCatalog(client, signal);
    const pkg = requirePackage(resolvePackage(id), id);
    const cap = pkg.capabilities.find(item => item.id === capabilityId);
    if (!cap) throw new Error("Unknown capability: " + capabilityId);
    const args = {
      ...(options.inputJson === undefined ? {} : await readCliJsonObject(options.inputJson, signal)),
      ...parseFlagArguments(flags, cap.inputSchema),
    };
    const request = {
      packageId: id, capabilityId, args, dryRun: options.dryRun, approveDestructive: options.yes, protocol: "cli" as const,
      expectedCapability: fingerprintCapability(cap, pkg, resolvePackage),
      idempotencyKey, forceRetryUnknown: options.forceRetryUnknown, retryOf: options.retryOf, joinWaitMs: options.join, retainResult: options.retainResult,
    };
    const attempt = options.printJoinReceipt && idempotencyKey !== undefined && options.join !== undefined
      ? client.callWithJoinReceipt({ ...request, idempotencyKey, joinWaitMs: options.join }, signal) : undefined;
    const tracked = options.printReceiptRef ? client.callWithReceipt(request, signal) : undefined;
    if (tracked) { const reference = await tracked.receipt; if (reference) process.stderr.write(JSON.stringify(reference) + "\n"); }
    const notice = attempt && await attempt.joinedReceipt;
    if (notice) process.stderr.write(JSON.stringify(notice) + "\n");
    let result: Awaited<ReturnType<DaemonClient["call"]>>;
    try { result = await (tracked?.result ?? attempt?.result ?? client.call(request, signal)); }
    catch (error) {
      if (options.json && (options.printReceiptRef || (error instanceof DaemonRequestError && (options.join || options.retainResult || options.persistLocalAudit || error instanceof TaskReceiptError)))) {
        json({ ok: false, ...(error instanceof DaemonRequestError && { status: error.status }), error: errorMessage(error),
          ...(error instanceof TaskReceiptError && { receiptId: error.receiptId, receiptState: error.receiptState, auditId: error.auditId,
            receiptStoreUnavailable: error.receiptStoreUnavailable }) });
        if (options.printReceiptRef) return 1;
      }
      if (!options.json && error instanceof TaskReceiptError && error.receiptStoreUnavailable) process.stderr.write("Inspect receipt " + error.receiptId + " in its original state directory.\n");
      throw error;
    }
    if (options.json) json(result);
    else if (!result.ok) {
      process.stderr.write((result.error ?? "Capability call failed") + "\n");
      if (result.receiptId) process.stderr.write("Task receipt " + result.receiptId + (result.receiptState ? "  " + result.receiptState : "") + "\n");
    }
    else if (result.rawText !== undefined) output(result.rawText);
    else if (typeof result.output === "string") output(result.output);
    else json(result.output);
    if (!options.json && result.jobMonitorWarning) process.stderr.write(result.jobMonitorWarning + "\n");
    if (!options.json && result.joined && !notice) process.stderr.write("Joined original task receipt " + result.receiptId + "\n");
    if (!options.json && result.receiptStorage === "session") process.stderr.write("Task receipt " + result.receiptId + " is held in this session only\n");
    if (!options.json && result.receiptStoreUnavailable) process.stderr.write("Inspect receipt " + result.receiptId + " in its original state directory.\n");
    if (!options.json && result.ok && options.retainResult) process.stderr.write((result.resultRetained ? "Result saved in receipt " : "Call completed without a retained result in receipt ") + result.receiptId + "\n");
    return result.ok && (!options.retainResult || result.resultRetained === true) ? 0 : 1;
  }, { persistLocalAudit: options.persistLocalAudit }));
  if (status) process.exitCode = status;
};
call.action((id, capabilityId, flags, options) => runCall(id, capabilityId, flags, options));
callOnce.action((key, id, capabilityId, flags, options) => runCall(id, capabilityId, flags, options, key));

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
  studioDist?: string; open?: boolean; receipt?: string; maxConcurrentPerPackage?: number; maxQueuedPerPackage?: number;
  maxConcurrentTotal?: number; maxQueuedTotal?: number;
}

function daemonOptions(command: Command): Command {
  return command.option("--port <port>", "Loopback control port (0 picks a free port)", port, 43900)
    .option("--state-dir <dir>", "Registry and daemon state directory")
    .option("--unix-socket", "Also listen on the state directory's daemon.sock")
    .option("--mcp-port <port>", "Enable a dedicated loopback MCP HTTP endpoint", port)
    .option("--openapi-port <port>", "Enable a dedicated loopback OpenAPI endpoint", port)
    .option("--max-concurrent-total <count>", "Active leaf drivers across packages (default at least 64)", integer("Total concurrency", 1, Number.MAX_SAFE_INTEGER))
    .option("--max-queued-total <count>", "Waiting leaf drivers across packages (default at least 1024)", integer("Total queue capacity", 0, Number.MAX_SAFE_INTEGER))
    .option("--max-concurrent-per-package <count>", "Active leaf drivers per package (default 16)", integer("Concurrency", 1, Number.MAX_SAFE_INTEGER))
    .option("--max-queued-per-package <count>", "Waiting drivers per package (default 256)", integer("Queue capacity", 0, Number.MAX_SAFE_INTEGER))
    .addOption(new Option("--destructive-policy <mode>", "Set destructive capability policy").choices(["prompt", "allow", "deny"]));
}

function openBrowser(url: string): void {
  if (process.platform !== "darwin" && process.platform !== "linux" && process.platform !== "win32") {
    process.stderr.write("Automatic Studio launch is unavailable on this platform.\n");
    return;
  }
  const cmd = process.platform === "darwin" ? "/usr/bin/open"
    : process.platform === "win32" ? "rundll32.exe"
    : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(cmd, args, {
    stdio: "ignore", detached: process.platform !== "win32", windowsHide: true,
  });
  child.once("error", error => process.stderr.write("Could not open Studio: " + errorMessage(error) + "\n"));
  child.once("exit", code => { if (code) process.stderr.write("Could not open Studio in the default browser.\n"); });
  child.unref();
}

function runDaemon(options: ServeOptions, studio = false) {
  const fragment = options.receipt === undefined ? "" : studioReceiptFragment(options.receipt);
  const daemon = new EverythingConnectDaemon({
    port: options.port, stateDir: options.stateDir, unixSocket: options.unixSocket,
    driverLimits: { maxConcurrentPerPackage: options.maxConcurrentPerPackage, maxQueuedPerPackage: options.maxQueuedPerPackage,
      maxConcurrentTotal: options.maxConcurrentTotal, maxQueuedTotal: options.maxQueuedTotal },
    mcp: options.mcpPort === undefined ? (studio ? { port: 0 } : undefined) : { port: options.mcpPort },
    openapi: options.openapiPort === undefined && !studio ? undefined : { port: options.openapiPort ?? 0 },
    destructivePolicy: options.destructivePolicy, studioDistDir: options.studioDist, cliLaunch,
  });
  return holdServer(async () => {
    await daemon.start();
    if (studio) {
      if (!daemon.studioUrl) throw new Error("Studio build not found. Build apps/desktop/dist or use --studio-dist <dir>.");
      output("Studio: " + daemon.studioUrl + fragment);
      if (options.open !== false) {
        const url = daemon.createStudioLaunchUrl(options.receipt);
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
  .option("--receipt <id>", "Open the selected receipt in this state directory")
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

interface ControlMcpCliOptions {
  httpPort?: number;
  stateDir?: string;
  allowDestructive?: boolean;
  exposeConverted: boolean;
  toolMode?: ControlToolMode;
  maxFlatTools?: number;
  readOnly?: boolean;
  persistLocalAudit?: boolean;
}

function addControlMcpOptions(cmd: Command): Command {
  return cmd
    .option("--http-port <port>", "Expose Control MCP over loopback Streamable HTTP instead of stdio", port)
    .option("--state-dir <dir>", "Registry state directory (defaults to ECONNECT_HOME)")
    .option("--persist-local-audit", "Retain capability call audits, including inputs, on this writable Control MCP server")
    .option("--allow-destructive", "Permit destructive converted capabilities without per-call approval")
    .option("--no-expose-converted", "Only expose ec_* control tools without merging MCP-enabled packages")
    .addOption(new Option("--tool-mode <mode>", "Tool exposure strategy for converted packages").choices(["hybrid", "router", "flat"]).default("hybrid"))
    .option("--max-flat-tools <count>", "Max flattened tools in hybrid mode before collapsing unpinned packages", integer("Max flat tools", 1, 512), 64)
    .option("--read-only", "Restrict Control MCP to read-only discovery, inspection, and verification");
}

function runControlMcp(options: ControlMcpCliOptions) {
  const control = new EverythingConnectControlMcpServer({
    stateDir: options.stateDir,
    cliLaunch,
    allowDestructive: options.allowDestructive,
    exposeConvertedTools: options.exposeConverted,
    toolMode: options.toolMode,
    maxFlatTools: options.maxFlatTools,
    readOnly: options.readOnly,
    persistLocalAudit: options.persistLocalAudit,
  });
  return holdServer(async stop => {
    if (options.httpPort !== undefined) {
      output((await control.listen({ port: options.httpPort })).url);
    } else {
      const server = await control.connect();
      const close = server.onclose;
      server.onclose = () => { close?.(); stop(); };
    }
  }, () => control.close(), options.httpPort === undefined);
}

addControlMcpOptions(
  program.command("mcp").description("Expose EverythingConnect itself as an agent-callable Control MCP server (discover, unpack, convert & natively control apps)"),
).action((options: ControlMcpCliOptions) => runControlMcp(options));

addControlMcpOptions(
  serve.command("control-mcp").description("Serve EverythingConnect's self-exposed Control MCP server (discover, unpack, convert & natively control apps)"),
).action((options: ControlMcpCliOptions) => runControlMcp(options));

serve.command("mcp [pkgId]").description("Serve registered capabilities over MCP")
  .option("--state-dir <dir>", "Registry and daemon state directory (defaults to ECONNECT_HOME)")
  .option("--all", "Expose all MCP-enabled packages (the default without a package ID)")
  .option("--http-port <port>", "Use Streamable HTTP instead of stdio", port)
  .option("--upstream <url>", "Bridge stdio to an existing loopback MCP HTTP endpoint")
  .action((id: string | undefined, options: { stateDir?: string; all?: boolean; httpPort?: number; upstream?: string }) => {
    if (options.upstream !== undefined) {
      if (id || options.all || options.stateDir !== undefined || options.httpPort !== undefined) throw new Error("--upstream cannot be combined with a package ID, --all, --state-dir, or --http-port");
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
    }, { stateDir: options.stateDir });
  });

serve.command("acp [pkgId]").description("Serve a deterministic ACP agent over stdio")
  .option("--state-dir <dir>", "Registry and daemon state directory (defaults to ECONNECT_HOME)")
  .option("--all", "Expose all ACP-enabled packages (the default without a package ID)")
  .option("--no-confirm", "Explicitly permit destructive ACP commands without host confirmation")
  .action((id: string | undefined, options: { stateDir?: string; all?: boolean; confirm: boolean }) => useClient(async client => {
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
  }, { stateDir: options.stateDir }));

serve.command("openapi [pkgId]").description("Serve registered capabilities as a loopback OpenAPI gateway")
  .option("--state-dir <dir>", "Registry and daemon state directory (defaults to ECONNECT_HOME)")
  .option("--all", "Expose all OpenAPI-enabled packages (the default without a package ID)")
  .option("--port <port>", "Loopback port (0 picks a free port)", port, 0)
  .option("--token <token>", "Require bearer authentication (defaults to EC_OPENAPI_TOKEN)")
  .action((id: string | undefined, options: { stateDir?: string; all?: boolean; port: number; token?: string }) => useClient(async client => {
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
  }, { stateDir: options.stateDir }));

program.command("export <pkgId>").description("Export a zero-install standalone protocol toolkit")
  .requiredOption("--out <dir>", "New or empty output directory")
  .addOption(new Option("--target <protocol>", "Export target").choices(["cli", "mcp", "acp", "openapi", "all"]).default("all"))
  .option("--json", "Print JSON")
  .action((packageId: string, options: { out: string; target: ExportRequest["target"]; json?: boolean }) => withInterrupts(signal => useClient(async client => {
    const result = await client.export({ packageId, outDir: resolve(options.out), target: options.target }, signal);
    if (options.json) json(result);
    else {
      output("Exported " + result.files.length + " files to " + result.outDir);
      if (result.cleanupWarning) process.stderr.write(result.cleanupWarning + "\n");
    }
  })));

program.command("toolkit <targetOrPkgId>").description("Convert or select a package and generate a verified zero-install protocol script & AI documentation bundle")
  .requiredOption("--out <dir>", "New or empty output directory")
  .addOption(new Option("--target <protocol>", "Export target").choices(["cli", "mcp", "acp", "openapi", "all"]).default("all"))
  .option("--no-save", "Do not register when converting a raw target")
  .option("--json", "Print JSON")
  .action((targetOrPkgId: string, options: { out: string; target: ExportRequest["target"]; save: boolean; json?: boolean }) => withInterrupts(signal => useClient(async client => {
    const outDir = resolve(options.out);
    const existing = isPackageId(targetOrPkgId) ? await client.getPackage(targetOrPkgId, signal) : undefined;
    const exported = existing
      ? await client.export({ packageId: existing.id, outDir, target: options.target }, signal)
      : (await client.convert({
        target: targetOrPkgId, register: options.save, replace: true, cwd, exportOutDir: outDir, exportTarget: options.target,
      }, signal)).exported;
    if (!exported) throw new Error("Conversion did not produce a toolkit");
    // Older running daemons return only the path and file list for converted exports.
    const integrity = exported.integrity ?? await verifyStandaloneToolkit(exported.outDir, signal);
    const pkgId = integrity.packageId;
    if (options.json) {
      json({ ...exported, configFingerprint: integrity.configFingerprint, packageId: pkgId, integrity });
    } else {
      output("Generated zero-install toolkit for " + pkgId + " -> " + exported.outDir);
      output("Verified " + integrity.filesChecked + " files (fingerprint=" + integrity.configFingerprint.slice(0, 16) + "...)");
      output("Manual: " + resolve(exported.outDir, "TOOLS.md"));
      if (exported.cleanupWarning) process.stderr.write(exported.cleanupWarning + "\n");
    }
  })));

program.command("compile <irFile>").description("Validate, migrate (1.0 -> 2.0), and canonically compile a ConnectIR JSON/YAML file offline")
  .option("--out <file>", "Write canonical ConnectIR v2.0 output to a file")
  .addOption(new Option("--create-only", "Require --out to name a new file").conflicts("check"))
  .option("--check", "Compare --out (or the input file) with canonical output; exit 1 for missing or outdated output")
  .option("--yaml", "Emit the compiled package as YAML to stdout or --out")
  .option("--json", "Print compiler metadata and canonical package as JSON")
  .action(async (irFile: string, options: { out?: string; createOnly?: boolean; check?: boolean; yaml?: boolean; json?: boolean }) => {
    if (options.createOnly && !options.out) throw new Error("--create-only requires --out");
    const input = await readCompileInput(resolve(irFile));
    const compiled = compileConnectPackage(input.bytes);
    const serialize = () => stringifyStructuredDocument(compiled.package, options.yaml ? "yaml" : "json");
    if (options.check) {
      const path = resolve(options.out ?? irFile);
      const status = await checkCompileOutput(path, Buffer.from(serialize()));
      await input.verify();
      if (options.json) json({ status, path, format: options.yaml ? "yaml" : "json", configFingerprint: compiled.configFingerprint });
      else output(status + "  " + path);
      if (status !== "current") process.exitCode = 1;
      return;
    }
    if (options.out) await writeCompileOutput(resolve(options.out), serialize(), input.verify, options.createOnly);
    if (options.json) {
      json(compiled);
    } else if (options.out) {
      output(`Compiled ${compiled.package.id} (irVersion=${compiled.package.irVersion}, migratedFrom=${compiled.migratedFrom}, sha256=${compiled.configFingerprint}) -> ${resolve(options.out)}`);
    } else {
      output(serialize());
    }
  });

program.command("toolkit-config <dir>").description("Verify an exported toolkit and print a client configuration for its current location")
  .addOption(new Option("--protocol <name>", "Host protocol").choices(["mcp", "acp"]).default("mcp"))
  .action((dir: string, options: { protocol: ToolkitClientProtocol }) => withInterrupts(async signal => json(await generateToolkitClientConfig(dir, options.protocol, signal))));

program.command("import-toolkit <dir>").description("Verify and preview registration of a toolkit and its bundled dependencies")
  .option("--apply", "Register every missing package in one transaction")
  .option("--if-catalog <digest>", "Require the catalog revision from the preview")
  .option("--if-toolkit <digest>", "Require the toolkit manifest revision from the preview")
  .option("--json", "Print the import result as JSON")
  .action((dir: string, options: { apply?: boolean; ifCatalog?: string; ifToolkit?: string; json?: boolean }) => withInterrupts(signal => useClient(async client => {
    const result = await client.importToolkit({ sourceDir: resolve(dir), apply: options.apply, expectedCatalogRevision: options.ifCatalog,
      expectedToolkitRevision: options.ifToolkit }, signal);
    if (options.json) { json(result); return; }
    output((result.applied ? "Imported " : "Preview for ") + result.integrity.packageId);
    if (result.added.length) output((result.applied ? "Added " : "Would add ") + result.added.join(", "));
    if (result.reused.length) output("Already registered " + result.reused.join(", "));
    if (result.installationId) output("Installation " + result.installationId);
    if (!result.applied) output("Apply this preview with --apply --if-catalog " + result.beforeRevision + " --if-toolkit " + result.toolkitRevision);
  })));

program.command("toolkit-installations [installationId]").description("List toolkit installations or look up a specific receipt")
  .option("--history", "Include removed and superseded installations")
  .option("--limit <count>", "Return one page with an optional continuation cursor", integer("Limit", 1, 100))
  .option("--cursor <cursor>", "Continue with the same history filter")
  .option("--json", "Print JSON")
  .action((id: string | undefined, options: { history?: boolean; limit?: number; cursor?: string; json?: boolean }) => withInterrupts(signal => useClient(async client => {
    if (id && (options.history || options.limit !== undefined || options.cursor !== undefined)) throw new Error("An installation ID selects a single receipt");
    const paged = options.limit !== undefined || options.cursor !== undefined;
    const result = id ? await client.getToolkitInstallation(id, signal) : paged ? await client.pageToolkitInstallations(options, signal)
      : await client.listToolkitInstallations(options.history, signal);
    if (options.json) { json(result); return; }
    const items = Array.isArray(result) ? result : "items" in result ? result.items : [result];
    if (!items.length) output("No matching toolkit installations");
    for (const item of items) output([item.id, item.rootId, item.status, item.installedAt].join("  "));
    if ("nextCursor" in result && result.nextCursor) output("Next cursor " + result.nextCursor);
  })));

for (const operation of ["upgrade", "rollback"] as const) {
  program.command(operation + "-toolkit <installationId> [dir]").description(operation === "upgrade"
    ? "Preview a toolkit upgrade or retrieve its committed receipt" : "Preview restoration of the recorded predecessor, optionally from its original directory")
    .option("--apply", "Commit the reviewed version change")
    .option("--keep-previous", "Retain current definitions in a private local rollback point")
    .option("--if-plan <digest>", "Require the reviewed plan")
    .option("--if-toolkit <digest>", "Require the reviewed toolkit manifest")
    .option("--json", "Print the version plan or receipt")
    .action((installationId: string, dir: string | undefined, options: { apply?: boolean; keepPrevious?: boolean; ifPlan?: string; ifToolkit?: string; json?: boolean }) => withInterrupts(signal => useClient(async client => {
      const body = { installationId, sourceDir: dir === undefined ? undefined : resolve(dir), apply: options.apply, keepPrevious: options.keepPrevious,
        expectedPlanRevision: options.ifPlan, expectedToolkitRevision: options.ifToolkit };
      const result = operation === "upgrade" ? await client.upgradeToolkit(body, signal) : await client.rollbackToolkit(body, signal);
      if (options.json) { json(result); return; }
      const kind = result.restoresInstallationId ? "rollback" : operation;
      const completed = kind === "upgrade" ? "Upgraded " : "Rolled back ";
      const preview = kind === "upgrade" ? "Upgrade preview for " : "Rollback preview for ";
      output((result.alreadyApplied ? "Recorded " + kind + " of " : result.installationId === installationId ? "Already installed " :
        result.applied ? completed : preview) + result.rootId);
      if (result.restoresInstallationId) output("Restores definitions from " + result.restoresInstallationId);
      if (result.added.length) output((result.applied ? "Added " : "Would add ") + result.added.join(", "));
      for (const change of result.updated) {
        output((result.applied ? "Updated " : "Would update ") + change.id + " (" + change.fromVersion + " -> " + change.toVersion + ")");
        if (change.addedCapabilities.length) output("  Added capabilities " + change.addedCapabilities.join(", "));
        if (change.changedCapabilities.length) output("  Changed capabilities " + change.changedCapabilities.join(", "));
        if (change.removedCapabilities.length) output("  Removed capabilities " + change.removedCapabilities.join(", "));
        if (change.enabledProtocols.length) output("  Enabled protocols " + change.enabledProtocols.join(", "));
        if (change.disabledProtocols.length) output("  Disabled protocols " + change.disabledProtocols.join(", "));
      }
      if (result.removed.length) output((result.applied ? "Removed " : "Would remove ") + result.removed.join(", "));
      if (result.reused.length) output("Reuse " + result.reused.join(", "));
      for (const item of result.retained) output("Retain " + item.id + " (" + item.reason + (item.requiredBy ? ", " + item.requiredBy : "") + ")");
      if (result.missing.length) output("Already absent " + result.missing.join(", "));
      if (result.rollbackPoint) output((result.applied ? "Retained at commit " : "Would retain ") + result.rollbackPoint.packageCount + " previous definitions");
      if (result.installationId) output("Installation " + result.installationId);
      if (!result.applied && !result.installationId) output("Apply this preview with --apply" + (result.rollbackPoint ? " --keep-previous" : "") +
        " --if-plan " + result.planRevision + " --if-toolkit " + result.toolkitRevision);
    })));
}

program.command("backup-installation <installationId>").description("Save a verified installation membership and ownership backup")
  .requiredOption("--out <directory>", "Directory for the membership backup file", localPath)
  .option("--json", "Print the file path, size and SHA-256")
  .action((installationId: string, options: { out: string; json?: boolean }) => withInterrupts(signal => useClient(async client => {
    const saved = await client.backupToolkitInstallation({ installationId, outDir: options.out }, signal);
    if (options.json) { json(saved); return; }
    output((saved.alreadyPresent ? "Verified existing backup " : "Saved membership backup ") + saved.filePath);
    output(saved.packageCount + " members, " + saved.bytes + " bytes, SHA-256 " + saved.sha256);
  })));

program.command("verify-installation <installationId>").description("Verify installation membership and recorded package ownership")
  .option("--source <directory>", "Verify the original toolkit and check missing membership against its recorded ownership digest", localPath)
  .option("--backup <file>", "Verify original member ownership using a saved membership backup", localPath)
  .option("--repair", "Apply recoverable membership corrections in one transaction")
  .option("--if-plan <digest>", "Require the reviewed repair plan")
  .option("--json", "Print the integrity result and proposed or completed corrections")
  .action((installationId: string, options: { source?: string; backup?: string; repair?: boolean; ifPlan?: string; json?: boolean }) => withInterrupts(signal => useClient(async client => {
    const report = await client.verifyToolkitInstallation({ installationId, repair: options.repair, expectedPlanRevision: options.ifPlan,
      sourceDir: options.source, backupFile: options.backup }, signal);
    if (report.status !== "verified") process.exitCode = 1;
    if (options.json) { json(report); return; }
    output(report.rootId + "  " + (report.repaired ? "repaired" : report.status) + "  " + report.observedCount + "/" + report.expectedCount + " members");
    output("Evidence " + report.verification);
    if (report.originalToolkit) output("Original toolkit matched " + report.originalToolkit.matchedDefinitions + " package definitions");
    if (report.membershipBackup) output("Membership backup matched " + report.membershipBackup.matchedMembers + " members  " + report.membershipBackup.backupRevision);
    if (report.repairReceipt) output((report.alreadyRepaired ? "Previously committed repair " : "Committed repair ") + report.repairReceipt.sequence + "  " + report.repairReceipt.planRevision);
    for (const item of report.changes) output("  " + item.action + "  " + item.packageId);
    if (report.detail) output(report.detail);
    if (report.status === "repairable") output((report.originalToolkit || report.membershipBackup ? "Keep the same evidence paths and add " : "Apply this preview with ") + "--repair --if-plan " + report.planRevision);
  })));

program.command("repair-receipt <installationId> [planRevision]").description("Read the latest or a specific committed membership repair")
  .option("--json", "Print the verified repair record")
  .action((id: string, plan: string | undefined, options: { json?: boolean }) => withInterrupts(signal => useClient(async client => {
    const receipt = await client.getInstallationRepair(id, plan, signal);
    if (options.json) { json(receipt); return; }
    output("Repair " + receipt.sequence + "  " + receipt.rootId + "  " + receipt.completedAt);
    output("Members " + receipt.beforeCount + " -> " + receipt.afterCount);
    output("Reviewed plan " + receipt.planRevision);
    if (receipt.originalToolkit) output("Original toolkit " + receipt.originalToolkit.toolkitRevision);
    if (receipt.membershipBackup) output("Membership backup " + receipt.membershipBackup.backupRevision);
    for (const change of receipt.changes) output("  " + change.action + "  " + change.packageId);
    if (receipt.previousPlanRevision) output("Previous repair plan " + receipt.previousPlanRevision);
  })));

program.command("rollback-point <installationId>").description("Inspect or release saved predecessor definitions for this installation")
  .option("--discard", "Release this installation's saved definitions")
  .option("--json", "Print predecessor identity and retained size")
  .action((id: string, options: { discard?: boolean; json?: boolean }) => withInterrupts(signal => useClient(async client => {
    const point = options.discard ? await client.discardRollbackPoint(id, signal) : await client.getRollbackPoint(id, signal);
    if (options.json) { json(point); return; }
    output("Predecessor " + point.previousInstallationId + " (" + point.rootId + ")");
    if ("discarded" in point && point.discarded) output("Released saved definitions");
    else output(point.retained ? point.packageCount + " saved definitions, " + point.definitionBytes + " bytes" : "No local rollback point");
  })));

program.command("uninstall-toolkit <installationId>").description("Preview withdrawal of a local toolkit installation")
  .option("--apply", "Commit the withdrawal and retain shared or edited packages")
  .option("--if-plan <digest>", "Require the plan revision returned by the preview")
  .option("--json", "Print the removal plan or committed result")
  .action((installationId: string, options: { apply?: boolean; ifPlan?: string; json?: boolean }) => withInterrupts(signal => useClient(async client => {
    const result = await client.uninstallToolkit({ installationId, apply: options.apply, expectedPlanRevision: options.ifPlan }, signal);
    if (options.json) { json(result); return; }
    output((result.alreadyRemoved ? "Recorded withdrawal of " : result.applied ? "Withdrew " : "Withdrawal preview for ") + result.rootId);
    if (result.removed.length) output((result.applied || result.alreadyRemoved ? "Removed " : "Would remove ") + result.removed.join(", "));
    for (const item of result.retained) output("Retain " + item.id + " (" + item.reason + (item.requiredBy ? ", " + item.requiredBy : "") + ")");
    if (result.missing.length) output("Already absent " + result.missing.join(", "));
    if (!result.applied && !result.alreadyRemoved) output("Apply this preview with --apply --if-plan " + result.planRevision);
  })));

program.command("recover-toolkit <dir>").description("Finish an interrupted publication from the verified staged files")
  .option("--to <directory>", "Recover the verified toolkit into a separate directory")
  .option("--exact", "Preserve original host config paths and manifest bytes with --to")
  .option("--json", "Print the recovered file inventory and integrity result")
  .action((dir: string, options: { json?: boolean; to?: string; exact?: boolean }) => withInterrupts(async signal => {
    const result = await recoverStandaloneToolkit(dir, { outDir: options.to, exact: options.exact, signal });
    if (options.json) json(result);
    else {
      output((result.alreadyPublished ? "Verified " : "Recovered ") + result.integrity.packageId + " at " + result.outDir);
      if (result.cleanupWarning) process.stderr.write(result.cleanupWarning + "\n");
    }
  }));

program.command("check-package <dir>").description("Verify SHA-256 integrity, executable bits, and ConnectIR fingerprint of an exported standalone toolkit")
  .option("--json", "Print JSON")
  .action((dir: string, options: { json?: boolean }) => withInterrupts(async signal => {
    const result = await verifyStandaloneToolkit(resolve(dir), signal);
    if (options.json) json(result);
    else output(`OK ${result.packageId} (irVersion=${result.irVersion}, files=${result.filesChecked}, sha256=${result.configFingerprint})`);
  }));

program.command("cache").description("Inspect or clear the running daemon's read-result cache")
  .addArgument(new Argument("[action]").choices(["status", "clear"]).default("status"))
  .option("--state-dir <dir>", "Daemon state directory (defaults to ECONNECT_HOME)")
  .option("--json", "Print cache counts, capacity and usage as JSON")
  .action((action: string, options: { stateDir?: string; json?: boolean }) => withInterrupts(signal => useClient(async client => {
    if (action === "clear") {
      const cleared = await client.clearResultCache(signal);
      if (options.json) json(cleared);
      else output("Cleared " + cleared.releasedEntries + " entries (" + cleared.releasedBytes + " bytes); invalidated " + cleared.invalidatedPendingKeys + " pending keys");
      return;
    }
    const cache = await client.resultCache(signal);
    if (options.json) json(cache);
    else output("Entries " + cache.entries + "/" + cache.maxEntries + "  bytes " + cache.bytes + "/" + cache.maxBytes +
      "  hits " + cache.hits + "  misses " + cache.misses);
  }, { stateDir: options.stateDir })));

program.command("load [packageId]").description("Inspect active and queued daemon drivers by package")
  .option("--state-dir <dir>", "Daemon state directory (defaults to ECONNECT_HOME)")
  .option("--limit <n>", "Maximum package rows", integer("Limit", 1, 100), 20)
  .option("--json", "Print aggregate limits and package counts as JSON")
  .action((packageId: string | undefined, options: { stateDir?: string; limit: number; json?: boolean }) => withInterrupts(signal => useClient(async client => {
    const report = await client.driverLoad({ packageId, limit: options.limit }, signal);
    if (options.json) { json(report); return; }
    output("Active " + report.totals.active + "/" + report.totals.maxConcurrentTotal + "  queued " + report.totals.queued + "/" + report.totals.maxQueuedTotal);
    for (const row of report.packages) output(row.packageId + "  active=" + row.active + "  queued=" + row.queued);
    if (report.truncated) output("More packages are waiting or active; increase --limit.");
  }, { stateDir: options.stateDir })));

program.command("health").description("Check whether the local daemon responds")
  .option("--state-dir <dir>", "Daemon state directory (defaults to ECONNECT_HOME)")
  .option("--wait-ms <ms>", "Wait for startup within this deadline", integer("Wait", 0, 2_147_483_647), 0)
  .option("--json", "Print the connection status and online daemon health")
  .action((options: { stateDir?: string; waitMs: number; json?: boolean }) => withInterrupts(signal => useClient(async client => {
    const result = await client.readiness(options.waitMs, signal);
    if (options.json) json(result);
    else output(result.status === "online" ? "online  pid=" + result.health.pid + "  packages=" + result.health.packageCount : result.status);
    if (result.status !== "online") process.exitCode = 1;
  }, { stateDir: options.stateDir })));

program.command("kernel").description("Inspect ConnectIR kernel runtime, native AX/OCR probes, and registry quarantine health")
  .option("--json", "Print JSON")
  .action((options: { json?: boolean }) => useClient(async client => {
    const status = await client.kernelStatus();
    if (!status.ok) process.exitCode = 1;
    if (options.json) { json(status); return; }
    output(`Kernel: ${status.ok ? "HEALTHY" : "DEGRADED"}  Node ${status.nodeVersion} (${status.platform})  IR [${status.supportedIrVersions.join(", ")}]`);
    output(`AX Probe: ${status.probes.axProbe.available ? "OK" : "MISSING"} (${status.probes.axProbe.path})`);
    output(`Vision OCR: ${status.probes.visionOcr.available ? "OK" : "MISSING"} (${status.probes.visionOcr.path})`);
    output(`Registry: ${status.registry.packageCount} active (v1:${status.registry.v1Count}, v2:${status.registry.v2Count}), ${status.registry.quarantinedCount} quarantined`);
    for (const q of status.registry.quarantined) {
      output(`  Quarantined ${q.filename}: ${q.reason}`);
    }
  }));

function printReceipt(receipt: TaskReceipt, asJson?: boolean): void {
  if (asJson) { json(receipt); return; }
  output(`${receipt.id}  ${receipt.state}  ${receipt.packageId}:${receipt.capabilityId} [${receipt.protocol}]${receipt.error ? "  " + receipt.error : ""}`);
  if (receipt.retryOf) output("  Previous attempt " + receipt.retryOf);
  if (receipt.retriedBy) output("  Next attempt " + receipt.retriedBy);
  if (receipt.outcomeSource) output("  Source  retired writer checkpoint (pending primary storage)");
  if (receipt.receiptStorage === "session") output("  Storage  current session only");
  for (const job of receipt.jobs ?? []) {
    output(`  ${job.packageId}:${job.capabilityId}  handle=${JSON.stringify(job.handle)}${job.steps.length ? "  steps=" + job.steps.join("/") : ""}`);
  }
  for (const job of receipt.jobMonitors ?? []) output("  Monitor " + job.id + "  " + job.method + "  " + (job.observation?.state ?? "accepted"));
  for (const issue of receipt.jobEvidenceIssues ?? []) process.stderr.write("Unreadable " + (issue.kind === "handle" ? "handle record " + issue.ordinal : "monitor " + (issue.monitorId ?? "(unknown ID)")) + "\n");
  if (receipt.resultAvailable === true) { output("  Saved result (" + receipt.resultEvidence + ")"); json(receipt.cachedResult); }
  else if (receipt.resultAvailable === false) output(receipt.resultOmitted === "size-limit" ? "  The saved body exceeds the receipt result limit" : "  No result body is available for this receipt");
}

type ReceiptOptions = { wait?: number; json?: boolean; availableJobs?: boolean; result?: boolean; reference?: boolean };
async function readReceiptReference(file: string, signal: AbortSignal) {
  const parsed = receiptReferenceSchema.safeParse(await readCliJsonStream(file === "-" ? process.stdin : createReadStream(file), signal, "receipt reference"));
  if (!parsed.success) throw new Error("Invalid receipt reference");
  return parsed.data;
}
async function inspectReceipt(client: DaemonClient, input: ReceiptSelector | ((signal: AbortSignal) => Promise<ReceiptSelector>), options: ReceiptOptions): Promise<void> {
  const code = await withCliSignals(async signal => {
    const selector = typeof input === "function" ? await input(signal) : input;
    const query = { signal, availableJobs: options.availableJobs, includeResult: options.result };
    const lookup = options.wait === undefined ? client.getReceipt(selector, query) : client.waitForReceipt(selector, { ...query, timeoutMs: options.wait });
    const receipt = await lookup.catch(error => {
      if ((options.result || typeof input === "function") && options.json && error instanceof DaemonRequestError) json({ ok: false, status: error.status, error: error.message,
        ...(error instanceof TaskReceiptError && { receiptId: error.receiptId, receiptState: error.receiptState }) });
      throw error;
    });
    if (!receipt) {
      const message = typeof selector === "string" ? "Unknown receipt ID: " + selector :
        "format" in selector ? "Unknown selected receipt: " + selector.receipt.id : "Unknown receipt for this idempotency key";
      if ((options.result || typeof input === "function") && options.json) json({ ok: false, status: 404, error: message });
      throw new Error(message);
    }
    if (options.reference) { json(receiptReference(receipt)); return 0; }
    printReceipt(receipt, options.json);
    return receipt.jobEvidenceIssues?.length || (options.result && !receipt.resultAvailable) ? 1 : 0;
  });
  if (code) process.exitCode = code;
}

program.command("audit-storage").description("Inspect audit database files and reusable SQLite pages")
  .option("--json", "Print structured storage measurements")
  .addOption(new Option("--compact <database>", "Reclaim free pages in one audit database and checkpoint its WAL").choices(["primary", "checkpoint"]))
  .option("--if-store <id>", "Require the selected history's storeId before compacting")
  .action((options: { json?: boolean; compact?: "primary" | "checkpoint"; ifStore?: string }) => withInterrupts(signal => useClient(async client => {
    if (options.ifStore !== undefined && !options.compact) throw new Error("--if-store requires --compact");
    if (options.compact) {
      const result = await client.compactAuditStorage({ database: options.compact, ifStoreId: options.ifStore }, signal).catch(error => {
        if (options.json && error instanceof DaemonRequestError) json({ ok: false, status: error.status, error: error.message });
        throw error;
      });
      if (options.json) json(result);
      else {
        output(result.database + "  " + result.status + "  " + result.operation);
        if (result.before && result.after) output("database " + result.before.databaseBytes + " -> " + result.after.databaseBytes +
          " B  reusable " + result.before.reusableBytes + " -> " + result.after.reusableBytes +
          " B  WAL " + result.before.walBytes + " -> " + result.after.walBytes + " B");
        if (result.summaries.unverified) output(result.summaries.unverified + " audit summaries could not be verified");
      }
      if (result.status === "writer-busy" || result.status === "checkpoint-busy" || result.summaries.unverified) process.exitCode = 1;
      return;
    }
    const view = await client.getAuditStorage(signal);
    if (options.json) { json(view); return; }
    if (!view.primary) { output("No audit database"); return; }
    for (const kind of ["primary", "checkpoint"] as const) {
      const file = view[kind]; if (!file) continue;
      output(kind + "  database=" + file.databaseBytes + " B  reusable=" + file.reusableBytes + " B  WAL=" + file.walBytes +
        " B  SHM=" + file.sharedMemoryBytes + " B  rollback=" + file.rollbackJournalBytes + " B  auto_vacuum=" + file.autoVacuum);
    }
  })));

program.command("audit [auditId]").description("List audit metadata or retrieve a retained audit entry by ID")
  .option("--receipt <id>", "Find entries linked to this task receipt")
  .option("--if-revision <sha256>", "Read the exact observation selected from the audit list")
  .option("--package <id>", "Filter by package").option("--capability <id>", "Filter by capability")
  .addOption(new Option("--protocol <name>", "Filter by protocol").choices(["cli","mcp","acp","openapi","http","studio"]))
  .addOption(new Option("--status <state>", "Filter by audit status").choices(["completed","failed","blocked","pending-approval"]))
  .option("--limit <n>", "Maximum list length", integer("Limit", 1, 200), 20)
  .option("--json", "Print structured metadata, or the full entry when an audit ID is supplied")
  .action((id: string | undefined, options: { receipt?: string; package?: string; capability?: string; protocol?: AuditFilter["protocol"];
    status?: AuditFilter["status"]; limit: number; json?: boolean; ifRevision?: string }) => withInterrupts(signal => useClient(async client => {
    if (options.ifRevision !== undefined && !id) throw new Error("--if-revision requires an audit ID");
    const filter = { auditId: id, receiptId: options.receipt, packageId: options.package,
      capabilityId: options.capability, protocol: options.protocol, status: options.status };
    const entries = id ? [await client.getAuditEntry({ ...filter, auditId: id, entryRevision: options.ifRevision }, signal)]
      : (await client.getAuditOverview({ ...filter, limit: options.limit }, { signal, allowLegacyPayloads: true })).entries;
    if (options.json) { json(id ? entries[0] : entries); return; }
    for (const item of entries) {
      output(item.id + "  " + item.status + "  " + item.packageId + ":" + item.capabilityId + "  " + item.protocol.toUpperCase() +
        (item.auditSource ? "  " + item.auditSource : "") + (item.receiptId ? "  receipt=" + item.receiptId : ""));
      if (id && "args" in item) { output(item.resultSummary); json({ args: item.args, evidenceUsed: item.evidenceUsed }); }
    }
  })));

program.command("jobs").description("Find recorded jobs across receipts")
  .addOption(new Option("--state <state>", "Filter by the last recorded remote state (default open)").choices([...jobHistoryStates]))
  .option("--recorded-handles", "List saved service identifiers, including receipts without a verified monitor")
  .option("--package <id>", "Filter by the package that started the remote job")
  .option("--capability <id>", "Filter by the capability that started the remote job")
  .option("--handle <id>", "Match the exact service job identifier")
  .option("--limit <count>", "Maximum records per page", integer("Limit", 1, 100))
  .option("--cursor <cursor>", "Continue with the same filters")
  .option("--json", "Print the page and continuation cursor as JSON")
  .action((options: JobHistoryQuery & { package?: string; capability?: string; json?: boolean; recordedHandles?: boolean }) => withInterrupts(signal => useClient(async client => {
    const filters = { packageId: options.package, capabilityId: options.capability, handle: options.handle, limit: options.limit, cursor: options.cursor };
    if (options.recordedHandles && options.state && options.state !== "all") throw new Error("A remote state filter requires verified job monitors");
    const page = options.recordedHandles ? await client.listJobHandles(filters, signal) : await client.listJobs({ ...filters, state: options.state }, signal);
    if (options.json) json(page);
    else {
      if (page.source === "local-receipts") output("Read from local receipt storage for the running daemon.");
      if (!page.items.length && !page.unreadable?.length) output("No matching recorded jobs.");
      for (const job of page.items) {
        output(("state" in job ? job.state : "recorded handle") + "  " + job.packageId + ":" + job.capabilityId + (job.handle !== undefined ? "  handle=" + JSON.stringify(job.handle) : ""));
        output("  " + job.receiptCreatedAt + "  receipt=" + JSON.stringify(job.receiptId) + ("monitorId" in job ? "  monitor=" + job.monitorId : ""));
      }
      for (const issue of page.unreadable ?? []) process.stderr.write("Could not read " + ("monitorId" in issue ? "monitor " + issue.monitorId : "handle record " + issue.ordinal) +
        " for receipt " + JSON.stringify(issue.receiptId) + "\n");
      if (page.nextCursor) output("Next cursor " + page.nextCursor);
    }
    if (page.unreadable?.length) process.exitCode = 1;
  })));

program.command("observe-job <receiptId> [monitorId]").description("Observe one accepted job through its verified status monitor")
  .option("--recorded-only", "Read local receipt evidence, optionally waiting for another writer to record the job outcome")
  .option("--until-accepted", "Return the verified job monitor as soon as it is recorded")
  .option("--refresh", "Check the service even if a terminal observation is already recorded")
  .option("--save", "Retain this observation and its eligible result")
  .option("--wait <ms>", "Wait for a terminal remote job state", integer("Wait", 1, 2_147_483_647))
  .option("--context-json <json>", "Original observation context with args or statusUrl. Use - for standard input")
  .option("--metadata-only", "Omit the remote output")
  .option("--json", "Print the observation and its source as JSON")
  .action((receiptId: string, monitorId: string | undefined, options: { recordedOnly?: boolean; refresh?: boolean; save?: boolean; wait?: number;
    contextJson?: string; metadataOnly?: boolean; json?: boolean; untilAccepted?: boolean }) => withInterrupts(signal => useClient(async client => {
    const context = options.contextJson === undefined ? undefined : parseJobObservationContext(await readCliJsonObject(options.contextJson, signal));
    const seen = await client.observeJob({ receiptId, monitorId, context, recordedOnly: options.recordedOnly, until: options.untilAccepted ? "accepted" : undefined,
      refresh: options.refresh, save: options.save,
      waitMs: options.wait, includeOutput: !options.metadataOnly }, signal).catch(error => {
      if (options.json && error instanceof DaemonRequestError) json({ ok: false, status: error.status, error: error.message,
        ...(error instanceof TaskReceiptError && { receiptId: error.receiptId, receiptState: error.receiptState }) });
      throw error;
    });
    if (options.json) json(seen);
    else {
      output(seen.state + "  " + seen.packageId + ":" + seen.capabilityId + "  " + seen.source + "  " + seen.monitorId);
      if (seen.steps.length) output("  Steps " + seen.steps.join("/"));
      if (seen.observedAt) output("  Observed " + seen.observedAt);
      if (seen.nextCheckAt !== undefined) output("  Next check " + new Date(seen.nextCheckAt).toISOString());
      if (seen.error) process.stderr.write(seen.error + "\n");
      if (seen.receiptStorage === "session") output("  Receipt storage is limited to this session");
      if (seen.waitExpired) process.stderr.write("Wait expired before a terminal job observation\n");
      if (seen.waitError) process.stderr.write(seen.waitError + "\n");
      if (seen.pollLimitReached) process.stderr.write("Job polling limit reached\n");
      if (seen.saveError) process.stderr.write("Observation not saved (" + seen.saveStatus + "): " + seen.saveError + "\n");
      if (Object.hasOwn(seen, "output")) json(seen.output);
      else if (seen.outputAvailable === false) output("  The result body was not retained");
    }
    if ((!options.untilAccepted && (seen.state === "failed" || seen.state === "unavailable")) || seen.waitExpired || seen.pollLimitReached || seen.saveError) process.exitCode = 1;
  })));

program.command("recover-receipt [receiptId]").description("Settle one task receipt in the primary database")
  .option("--reference <file>", "Require the exact attempt in a JSON reference (use - for stdin)")
  .option("--json", "Print the stored receipt")
  .action((id: string | undefined, options: { json?: boolean; reference?: string }) => withInterrupts(signal => useClient(async client => {
    const reference = options.reference !== undefined ? await readReceiptReference(options.reference, signal) : undefined;
    if (reference && id && reference.receipt.id !== id) throw new Error("The receipt ID differs from the supplied reference");
    const selected = reference ?? id;
    if (!selected) throw new Error("Provide a receipt ID or --reference <file>");
    const receipt = await client.recoverReceipt(selected, signal).catch(error => {
      if (reference && options.json && error instanceof DaemonRequestError) json({ ok: false, status: error.status, receiptId: reference.receipt.id, error: error.message });
      throw error;
    });
    if (!options.json) output("Recorded in primary receipt storage");
    printReceipt(receipt, options.json);
  })));

program.command("receipt-key <key> <packageId> <capabilityId>").description("Find the current receipt for a call-once key")
  .addOption(new Option("--reference", "Print a JSON reference to this exact attempt").conflicts(["result", "availableJobs"]))
  .option("--result", "Read the originally retained call result")
  .option("--available-jobs", "Show readable job entries and identify damaged records")
  .option("--wait <ms>", "Wait for a terminal receipt state", integer("Wait", 1, 2_147_483_647))
  .option("--json", "Print JSON")
  .action((idempotencyKey: string, packageId: string, capabilityId: string, options: ReceiptOptions) =>
    useClient(client => inspectReceipt(client, { packageId, capabilityId, idempotencyKey }, options)));

program.command("receipt-ref <file>").description("Read the exact task receipt selected in a JSON reference (use - for stdin)")
  .option("--result", "Read the retained result for this attempt")
  .option("--available-jobs", "Show readable job entries and identify damaged records")
  .option("--wait <ms>", "Wait for this attempt to reach a terminal state", integer("Wait", 1, 2_147_483_647))
  .option("--json", "Print JSON")
  .action((file: string, options: ReceiptOptions) => useClient(client => inspectReceipt(client, signal => readReceiptReference(file, signal), options)));

program.command("receipt [receiptId]").description("Inspect a Task Receipt by ID or list recent Task Receipts")
  .addOption(new Option("--reference", "Print a JSON reference to this exact attempt").conflicts(["result", "availableJobs"]))
  .option("--result", "Read the originally retained call result")
  .option("--available-jobs", "Show readable job entries and identify damaged records")
  .option("--limit <count>", "Max receipts to list", integer("Limit", 1, 200), 20)
  .addOption(new Option("--state <state>", "Filter the receipt list by execution state").choices([...taskReceiptStates]))
  .addOption(new Option("--wait <ms>", "Wait for a terminal receipt state").argParser(integer("Wait", 1, 2_147_483_647)).conflicts(["limit", "state"]))
  .option("--json", "Print JSON")
  .action((receiptId: string | undefined, options: ReceiptOptions & { limit: number; state?: TaskReceiptState }) => useClient(async client => {
    if (receiptId) return inspectReceipt(client, receiptId, options);
    if (options.reference) throw new Error("Pass a receipt ID to export a reference");
    if (options.availableJobs) throw new Error("Pass a receipt ID to use --available-jobs");
    if (options.result) throw new Error("Pass a receipt ID to use --result");
    if (options.wait !== undefined) throw new Error("Pass a receipt ID to use --wait");
    const list = await client.listReceipts(options.limit, options.state);
    if (options.json) { json(list); return; }
    if (!list.length) { output("No task receipts recorded."); return; }
    for (const r of list) {
      output(`${r.id}  ${r.state.padEnd(10)}  ${r.packageId}:${r.capabilityId} [${r.protocol}]  ${r.updatedAt}`);
    }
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
  if (error instanceof TaskReceiptError) process.stderr.write("Task receipt " + error.receiptId + (error.receiptState ? "  " + error.receiptState : "") + "\n");
  if (error instanceof DaemonRequestError && error.affectedInstallationId) process.stderr.write("Check with ec verify-installation " + error.affectedInstallationId + "\n");
  process.exitCode = 1;
});
