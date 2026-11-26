import { createHash } from "node:crypto";
import { constants, existsSync, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath, writeFile, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, relative, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  compileConnectPackage, errorMessage, parseConnectPackage, validateConnectPackage, validatePackageCatalog,
  type ConnectPackage, type Inputs,
} from "@everything-connect/ir";
import { DriverDispatcher, type DriverExecutionContext, type DriverExecutionResult } from "@everything-connect/drivers";
import { AcpGatewayAgent, McpGatewayServer, OpenApiGatewayServer, parseFlagArguments, readCliJsonObject, withCliSignals } from "@everything-connect/transpilers";
import { protocolEntries, protocols, sharedFiles, toolkitClientConfig, type Protocol, type ToolkitClientProtocol } from "./layout.js";

export interface StandaloneIntegrityFileEntry {
  sha256: string;
  bytes: number;
  executable: boolean;
}

export interface StandaloneIntegrityManifest {
  schemaVersion: "1.0";
  packageId: string;
  irVersion: string;
  configFingerprint: string;
  generatedAt: string;
  files: Record<string, StandaloneIntegrityFileEntry>;
}

export interface StandaloneIntegrityResult {
  ok: true;
  packageId: string;
  irVersion: string;
  configFingerprint: string;
  filesChecked: number;
  protocols: Protocol[];
}

type Revisions = Map<string, BigIntStats>;
const sameRevision = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

async function withRegularFile<T>(filePath: string, read: (file: FileHandle, info: BigIntStats) => Promise<T>, revisions?: Revisions): Promise<T> {
  const lst = await lstat(filePath, { bigint: true });
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error("Symbolic or non-regular standalone package files are not allowed: " + filePath);
  }
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.dev !== lst.dev || info.ino !== lst.ino) throw new Error("Standalone package file changed while opening: " + filePath);
    if (revisions) {
      const previous = revisions.get(filePath);
      if (previous && !sameRevision(previous, info)) throw new Error("Standalone package file changed during verification: " + filePath);
      revisions.set(filePath, info);
    }
    return await read(file, info);
  } finally {
    await file.close();
  }
}

async function readExportFile(location: URL, revisions?: Revisions, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return withRegularFile(fileURLToPath(location), file => file.readFile({ encoding: "utf8", signal }), revisions);
}

function defaultBundledProbePaths(location: URL): Pick<DriverExecutionContext, "axProbeBinaryPath" | "visionOcrBinaryPath"> {
  const rootDir = dirname(fileURLToPath(location));
  if (process.platform === "win32") {
    const winProbe = join(rootDir, "bin", "ec-win-probe.ps1");
    return {
      ...(!process.env.EC_AX_PROBE_PATH && existsSync(winProbe) ? { axProbeBinaryPath: winProbe } : {}),
      ...(!process.env.EC_VISION_OCR_PATH && existsSync(winProbe) ? { visionOcrBinaryPath: winProbe } : {}),
    };
  }
  const axPath = join(rootDir, "bin", "ec-ax-probe");
  const ocrPath = join(rootDir, "bin", "ec-vision-ocr");
  return {
    ...(!process.env.EC_AX_PROBE_PATH && existsSync(axPath) ? { axProbeBinaryPath: axPath } : {}),
    ...(!process.env.EC_VISION_OCR_PATH && existsSync(ocrPath) ? { visionOcrBinaryPath: ocrPath } : {}),
  };
}

async function readCatalog(location: URL, pkg: ConnectPackage, revisions?: Revisions, signal?: AbortSignal) {
  const bundledFile = await readExportFile(new URL("./bundled-packages.json", location), revisions, signal).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "[]";
  });
  return parseCatalog(pkg, bundledFile);
}

function parseCatalog(pkg: ConnectPackage, bundledFile: string) {
  const bundled: unknown = JSON.parse(bundledFile);
  if (!Array.isArray(bundled)) throw new Error("bundled-packages.json must contain an array of packages");
  const catalog = [pkg, ...bundled.map(validateConnectPackage)];
  validatePackageCatalog(catalog);
  return catalog;
}

async function readExport(location: URL) {
  const pkg = parseConnectPackage(await readExportFile(location));
  const catalog = await readCatalog(location, pkg);
  const byId = new Map(catalog.map(item => [item.id, item]));
  const context: DriverExecutionContext = {
    ...defaultBundledProbePaths(location),
    resolvePackage: id => byId.get(id),
  };
  return { pkg, context };
}

function parseManifest(text: string): StandaloneIntegrityManifest {
  const manifest = JSON.parse(text) as StandaloneIntegrityManifest;
  if (!manifest || manifest.schemaVersion !== "1.0" || !manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)
    || typeof manifest.packageId !== "string" || typeof manifest.generatedAt !== "string" || !Number.isFinite(Date.parse(manifest.generatedAt))) {
    throw new Error("Invalid package-integrity.json manifest");
  }
  for (const [path, entry] of Object.entries(manifest.files)) {
    if (win32.parse(path).root || path.includes("\0") || path.includes("\\") || path.split("/").some(part => !part || part === "." || part === "..")) {
      throw new Error("Invalid relative path in package-integrity.json: " + path);
    }
    if (!entry || typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.bytes)
      || entry.bytes < 0 || typeof entry.executable !== "boolean") throw new Error("Invalid integrity entry for " + path);
  }
  return manifest;
}

export async function readStandaloneManifest(location: URL, signal?: AbortSignal): Promise<StandaloneIntegrityManifest> {
  return parseManifest(await readExportFile(new URL("./package-integrity.json", location), undefined, signal));
}

export async function relocatedSnapshot(location: URL, source: StandaloneIntegrityManifest, target: string, signal?: AbortSignal) {
  const files = { ...source.files }, replacements = new Map<string, string>();
  for (const [protocol, path, group] of [
    ["mcp", "schemas/mcp-config.json", "mcpServers"], ["acp", "schemas/acp-client.json", "agent_servers"],
  ] as const) {
    const expected = files[path];
    const raw = await withRegularFile(fileURLToPath(new URL("./" + path, location)), async (file, info) => {
      if (!expected || info.size !== BigInt(expected.bytes)) throw new Error("Integrity size mismatch for " + path);
      return file.readFile({ encoding: "utf8", signal });
    });
    if (createHash("sha256").update(raw).digest("hex") !== expected.sha256) throw new Error("Integrity SHA-256 mismatch for " + path);
    const config = JSON.parse(raw), servers = config?.[group];
    if (!servers || !Object.hasOwn(servers, source.packageId)) continue;
    const args: unknown = servers[source.packageId]?.args;
    if (!Array.isArray(args)) continue;
    const launcher = protocolEntries[protocol];
    const positions = args.flatMap((arg, i) => typeof arg === "string" &&
      (arg === launcher || arg.replaceAll("\\", "/").endsWith("/" + launcher)) ? [i] : []);
    if (positions.length !== 1 || args[positions[0]] === join(target, launcher)) continue;
    args[positions[0]] = join(target, launcher);
    const text = JSON.stringify(config, null, 2) + "\n";
    replacements.set(path, text);
    files[path] = { ...expected, bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
  }
  const manifest = { ...source, files };
  if (replacements.size) replacements.set("package-integrity.json", JSON.stringify(manifest, null, 2) + "\n");
  return { manifest, replacements };
}

async function inspectTree(location: URL, signal?: AbortSignal, stage?: string, replacements?: ReadonlyMap<string, string>): Promise<{ integrity: StandaloneIntegrityResult; manifest: StandaloneIntegrityManifest; packages: ConnectPackage[] }> {
  signal?.throwIfAborted();
  const rawDir = dirname(fileURLToPath(location));
  const dirStat = await lstat(rawDir, { bigint: true });
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error("Symbolic standalone package directory is not allowed");
  }
  const rootDir = await realpath(rawDir);
  const ir = pathToFileURL(join(rootDir, basename(fileURLToPath(location))));
  const revisions: Revisions = new Map([[rootDir, dirStat]]);
  const manifestText = await readExportFile(new URL("./package-integrity.json", ir), revisions, signal);
  const manifest = parseManifest(manifestText);
  const irName = basename(fileURLToPath(ir));
  const requireEntry = (path: string, executable = false) => {
    if (!Object.hasOwn(manifest.files, path)) throw new Error("Integrity manifest is missing required file: " + path);
    if (executable && !manifest.files[path].executable) throw new Error("Integrity manifest must mark launcher executable: " + path);
  };
  requireEntry(irName);
  for (const path of sharedFiles) requireEntry(path, ["scripts/invoke.mjs", "scripts/invoke.py", "scripts/invoke.sh"].includes(path));
  for (const path of ["bundled-packages.json", "bin/ec-ax-probe", "bin/ec-vision-ocr", "bin/ec-win-probe.ps1"]) {
    if (!Object.hasOwn(manifest.files, path)) {
      const info = await lstat(join(rootDir, path)).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
      if (info) throw new Error("Integrity manifest omits installed runtime input: " + path);
    }
  }
  const entries = Object.entries(manifest.files);
  const scratch = Buffer.allocUnsafe(256 * 1024);
  const captured = new Map<string, string>();
  for (const [relPath, expected] of entries) {
    signal?.throwIfAborted();
    if (stage && (relPath.startsWith(".ec-") || relPath === "package-integrity.json")) throw new Error("Reserved toolkit publication path: " + relPath);
    let parent = rootDir;
    for (const segment of relPath.split("/").slice(0, -1)) {
      parent = join(parent, segment);
      if (!revisions.has(parent)) {
        const info = await lstat(parent, { bigint: true });
        if (!info.isDirectory()) throw new Error("Expected a regular standalone package directory: " + parent);
        revisions.set(parent, info);
        if (stage) await mkdir(join(stage, relative(rootDir, parent)), { mode: 0o700 });
      }
    }
    await withRegularFile(join(rootDir, relPath), async (file, info) => {
      if (info.size !== BigInt(expected.bytes)) {
        throw new Error(`Integrity size mismatch for ${relPath}: expected ${expected.bytes} bytes, got ${info.size}`);
      }
      if (process.platform !== "win32" && expected.executable && (info.mode & 0o111n) === 0n) {
        throw new Error(`Executable permission bit missing on ${relPath}`);
      }
      const hash = createHash("sha256");
      // Larger metadata is parsed on a separate read only after its streamed digest has matched.
      const retain = (relPath === irName || relPath === "bundled-packages.json") && expected.bytes <= 8 * 1024 * 1024;
      const buffer = retain ? Buffer.allocUnsafe(expected.bytes) : scratch;
      const copy = stage ? await open(join(stage, relPath), "wx", Number(info.mode & 0o777n)) : undefined;
      const replacement = replacements?.get(relPath);
      try {
        for (let offset = 0; offset < expected.bytes;) {
          signal?.throwIfAborted();
          const start = retain ? offset : 0;
          const { bytesRead } = await file.read(buffer, start, Math.min(scratch.length, expected.bytes - offset), null);
          if (!bytesRead) throw new Error("Standalone package file shortened during verification: " + relPath);
          const chunk = buffer.subarray(start, start + bytesRead);
          hash.update(chunk);
          if (copy && replacement === undefined) await copy.writeFile(chunk);
          offset += bytesRead;
        }
        if (hash.digest("hex") !== expected.sha256) throw new Error("Integrity SHA-256 mismatch for " + relPath);
        if (retain) captured.set(relPath, buffer.toString("utf8"));
        if (copy && replacement !== undefined) await copy.writeFile(replacement);
      } finally { await copy?.close(); }
    }, revisions);
  }
  const metadata = async (name: string) => captured.get(name) ?? await readExportFile(pathToFileURL(join(rootDir, name)), revisions, signal);
  const pkg = parseConnectPackage(await metadata(irName));
  const compiled = compileConnectPackage(pkg);
  if (manifest.irVersion !== compiled.package.irVersion) throw new Error("Integrity mismatch: compiled IR version differs from the manifest");
  if (manifest.packageId !== pkg.id) {
    throw new Error(`Integrity mismatch: expected packageId '${manifest.packageId}', got '${pkg.id}'`);
  }
  if (manifest.configFingerprint !== compiled.configFingerprint) {
    throw new Error("Integrity mismatch: connect.ir.json canonical fingerprint does not match package-integrity.json");
  }

  const enabled = protocols.filter(protocol => pkg.exposedProtocols[protocol]);
  for (const protocol of enabled) requireEntry(protocolEntries[protocol], true);
  const packages = parseCatalog(pkg, Object.hasOwn(manifest.files, "bundled-packages.json") ? await metadata("bundled-packages.json") : "[]");
  for (const [path, previous] of revisions) {
    signal?.throwIfAborted();
    if (!sameRevision(previous, await lstat(path, { bigint: true }))) throw new Error("Standalone package file changed during verification: " + path);
  }
  if (stage) await writeFile(join(stage, "package-integrity.json"), replacements?.get("package-integrity.json") ?? manifestText, { flag: "wx", mode: 0o600, signal });
  signal?.throwIfAborted();

  return { manifest, packages, integrity: {
    ok: true,
    packageId: pkg.id,
    irVersion: compiled.package.irVersion,
    configFingerprint: compiled.configFingerprint,
    filesChecked: entries.length,
    protocols: enabled,
  } };
}

export function inspectStandaloneIntegrity(location: URL, signal?: AbortSignal) { return inspectTree(location, signal); }
export function stageVerifiedToolkit(location: URL, stage: string, replacements?: ReadonlyMap<string, string>, signal?: AbortSignal) {
  return inspectTree(location, signal, stage, replacements);
}

export async function checkStandaloneIntegrity(location: URL, signal?: AbortSignal): Promise<StandaloneIntegrityResult> {
  return (await inspectStandaloneIntegrity(location, signal)).integrity;
}

export async function getStandaloneClientConfig(location: URL, protocol: ToolkitClientProtocol, signal?: AbortSignal) {
  if (protocol !== "mcp" && protocol !== "acp") throw new Error("Choose mcp or acp for the client configuration");
  const checked = await checkStandaloneIntegrity(location, signal);
  if (!checked.protocols.includes(protocol)) throw new Error(protocol.toUpperCase() + " is disabled in this toolkit");
  const dir = await realpath(dirname(fileURLToPath(location)));
  return toolkitClientConfig(checked.packageId, dir, protocol, true, {
    command: process.execPath, ...(process.versions.electron ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
  });
}

export async function loadStandalonePackage(location: URL): Promise<ConnectPackage> {
  const { pkg } = await readExport(location);
  return pkg;
}

export async function listStandaloneCapabilities(location: URL) {
  const { pkg } = await readExport(location);
  return pkg.capabilities.map(cap => ({
    id: cap.id,
    name: cap.name,
    description: cap.description,
    safetyLevel: cap.safetyLevel,
    driver: cap.binding.type,
    inputSchema: cap.inputSchema,
  }));
}

export async function invokeStandaloneCapability(
  location: URL,
  capabilityId: string,
  args: Inputs = {},
  options: { dryRun?: boolean; signal?: AbortSignal } = {},
): Promise<DriverExecutionResult> {
  const { pkg, context } = await readExport(location);
  const dispatcher = new DriverDispatcher();
  try {
    return await dispatcher.executeCapability(pkg, capabilityId, args, {
      ...context,
      dryRun: options.dryRun,
      signal: options.signal,
    });
  } finally {
    await dispatcher.close();
  }
}

function printInvocation(value: unknown): Promise<void> {
  const text = JSON.stringify(value, null, 2) + "\n";
  return new Promise((done, fail) => process.stdout.write(text, error => error ? fail(error) : done()));
}

export async function runStandaloneInvocation(location: URL, argv: readonly string[]): Promise<number> {
  try {
    if (argv.includes("--client-config")) {
      const args = argv.filter(arg => arg !== "--json");
      if (args.length !== 2 || args[0] !== "--client-config" || (args[1] !== "mcp" && args[1] !== "acp")) {
        throw new Error("Usage: invoke.mjs --client-config mcp|acp");
      }
      await printInvocation(await getStandaloneClientConfig(location, args[1]));
      return 0;
    }
    if (argv.includes("--check")) {
      await printInvocation(await checkStandaloneIntegrity(location));
      return 0;
    }
    if (!argv.length || argv.some(arg => ["--list", "--help", "-h"].includes(arg))) {
      await printInvocation({ ok: true, capabilities: await listStandaloneCapabilities(location) });
      return 0;
    }
    const positional = argv.filter(arg => arg !== "--dry-run" && arg !== "--json");
    const unknown = positional.find((arg, index) => arg.startsWith("-") && !(index === 1 && arg === "-"));
    if (unknown) throw new Error("Unknown invocation option: " + unknown);
    if (!positional.length || positional.length > 2) throw new Error("Usage: invoke.mjs <capabilityId> [jsonObject | -] [--dry-run]");
    return await withCliSignals(async signal => {
      const args = await readCliJsonObject(positional[1] ?? "{}", signal);
      const result = await invokeStandaloneCapability(location, positional[0], args, { dryRun: argv.includes("--dry-run"), signal });
      await printInvocation(result);
      return result.ok ? 0 : 1;
    });
  } catch (error) {
    await printInvocation({ ok: false, error: errorMessage(error) });
    return 2;
  }
}

function usage(pkg: ConnectPackage, capability?: string): string {
  const match = pkg.capabilities.find(cap => cap.id === capability);
  return [
    pkg.name + " " + pkg.version,
    "Usage: ec [capability] [--key value ... | --input-json '<object>' | --input-json -] [--json] [--dry-run] [--schema] [--check]",
    "", match ? match.id + ": " + match.description + " (" + match.safetyLevel + ")" : "Capabilities:",
    ...(match ? [] : pkg.capabilities.map(cap => "  " + cap.id + "  " + cap.description)), "",
  ].join("\n");
}

function parseCli(argv: readonly string[]) {
  let capability: string | undefined, help = false, schema = false, dryRun = false, json = false, check = false;
  let inputJson: string | undefined;
  const flags: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") { flags.push(...argv.slice(i)); break; }
    if (token === "--json") json = true;
    else if (token === "--schema") schema = true;
    else if (token === "--check") check = true;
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
  return { capability, help, schema, dryRun, json, check, inputJson, flags };
}

export async function runStandaloneCli(location: URL, argv: readonly string[]): Promise<number> {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE") process.exit(0);
    throw err;
  });
  let jsonMode = argv.includes("--json");
  try {
    const options = parseCli(argv);
    jsonMode = options.json;
    if (options.check) {
      const verified = await checkStandaloneIntegrity(location);
      if (options.json) {
        process.stdout.write(JSON.stringify(verified, null, 2) + "\n");
      } else {
        process.stdout.write(`OK ${verified.packageId} (${verified.filesChecked} files verified, fingerprint=${verified.configFingerprint.slice(0, 16)}...)\n`);
      }
      return 0;
    }
    const { pkg, context } = await readExport(location);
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
    const dispatcher = new DriverDispatcher();
    try {
      return await withCliSignals(async signal => {
        const args: Inputs = options.inputJson === undefined ? parseFlagArguments(options.flags, capability.inputSchema) :
          await readCliJsonObject(options.inputJson, signal);
        const result = await dispatcher.executeCapability(pkg, capability.id, args, { ...context, dryRun: options.dryRun, signal });
        if (options.json) await printInvocation(result);
        else if (result.ok) {
          const text = typeof result.output === "string" ? result.output : JSON.stringify(result.output ?? null, null, 2);
          process.stdout.write(text.endsWith("\n") ? text : text + "\n");
        } else process.stderr.write((result.error ?? "Capability failed") + "\n");
        return result.ok ? 0 : 1;
      });
    } finally { await dispatcher.close(); }
  } catch (error) {
    if (jsonMode) {
      process.stdout.write(JSON.stringify({ ok: false, error: errorMessage(error) }, null, 2) + "\n");
    } else {
      process.stderr.write(errorMessage(error) + "\n");
    }
    return 2;
  }
}

export async function serveStandaloneMcp(location: URL): Promise<void> {
  const { pkg, context } = await readExport(location);
  const gateway = new McpGatewayServer(pkg, { context });
  const server = await gateway.connect();
  const markClosed = new Promise<void>(resolveClose => {
    const previous = server.onclose;
    server.onclose = () => { previous?.(); resolveClose(); };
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
  const stopped = new Promise<void>(resolveStop => { stop = resolveStop; });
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
