import { createHash } from "node:crypto";
import { constants, existsSync, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compileConnectPackage, errorMessage, parseConnectPackage, validateConnectPackage, validatePackageCatalog,
  type ConnectPackage, type Inputs,
} from "@everything-connect/ir";
import { DriverDispatcher, type DriverExecutionContext, type DriverExecutionResult } from "@everything-connect/drivers";
import { AcpGatewayAgent, McpGatewayServer, OpenApiGatewayServer, parseFlagArguments, parseJsonObject } from "@everything-connect/transpilers";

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
}

async function withRegularFile<T>(filePath: string, read: (file: FileHandle, info: BigIntStats) => Promise<T>): Promise<T> {
  const lst = await lstat(filePath, { bigint: true });
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error("Symbolic or non-regular standalone package files are not allowed: " + filePath);
  }
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.dev !== lst.dev || info.ino !== lst.ino) throw new Error("Standalone package file changed while opening: " + filePath);
    return await read(file, info);
  } finally {
    await file.close();
  }
}

async function readExportFile(location: URL): Promise<string> {
  return withRegularFile(fileURLToPath(location), file => file.readFile("utf8"));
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
  const context: DriverExecutionContext = {
    ...defaultBundledProbePaths(location),
    resolvePackage: id => byId.get(id),
  };
  return { pkg, context };
}

export async function checkStandaloneIntegrity(location: URL): Promise<StandaloneIntegrityResult> {
  const rawDir = dirname(fileURLToPath(location));
  const dirStat = await lstat(rawDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error("Symbolic standalone package directory is not allowed");
  }
  const rootDir = await realpath(rawDir);
  const manifestRaw = await readExportFile(new URL("./package-integrity.json", location));
  const manifest = JSON.parse(manifestRaw) as StandaloneIntegrityManifest;
  if (!manifest || typeof manifest !== "object" || manifest.schemaVersion !== "1.0" || !manifest.files || typeof manifest.files !== "object") {
    throw new Error("Invalid package-integrity.json manifest");
  }

  const pkg = parseConnectPackage(await readExportFile(location));
  const compiled = compileConnectPackage(pkg);
  if (manifest.packageId !== pkg.id) {
    throw new Error(`Integrity mismatch: expected packageId '${manifest.packageId}', got '${pkg.id}'`);
  }
  if (manifest.configFingerprint !== compiled.configFingerprint) {
    throw new Error("Integrity mismatch: connect.ir.json canonical fingerprint does not match package-integrity.json");
  }

  const entries = Object.entries(manifest.files);
  if (!entries.length) throw new Error("Integrity manifest lists zero files");
  const scratch = Buffer.allocUnsafe(256 * 1024);
  for (const [relPath, expected] of entries) {
    if (!relPath || relPath.includes("\0") || relPath.includes("\\") || isAbsolute(relPath)) {
      throw new Error("Invalid relative path in package-integrity.json: " + relPath);
    }
    const resolved = resolve(rootDir, relPath);
    const relCheck = relative(rootDir, resolved);
    if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
      throw new Error("Path escapes standalone bundle root: " + relPath);
    }
    await withRegularFile(resolved, async (file, info) => {
      if (!Number.isSafeInteger(expected.bytes) || expected.bytes < 0 || info.size !== BigInt(expected.bytes)) {
        throw new Error(`Integrity size mismatch for ${relPath}: expected ${expected.bytes} bytes, got ${info.size}`);
      }
      if (process.platform !== "win32" && expected.executable && (info.mode & 0o111n) === 0n) {
        throw new Error(`Executable permission bit missing on ${relPath}`);
      }
      const hash = createHash("sha256");
      for (let offset = 0; offset < expected.bytes;) {
        const { bytesRead } = await file.read(scratch, 0, Math.min(scratch.length, expected.bytes - offset), null);
        if (!bytesRead) throw new Error("Standalone package file shortened during verification: " + relPath);
        hash.update(scratch.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const end = await file.stat({ bigint: true });
      if (end.size !== info.size || end.mtimeNs !== info.mtimeNs || end.ctimeNs !== info.ctimeNs) {
        throw new Error("Standalone package file changed during verification: " + relPath);
      }
      if (hash.digest("hex") !== expected.sha256) throw new Error("Integrity SHA-256 mismatch for " + relPath);
    });
  }

  return {
    ok: true,
    packageId: pkg.id,
    irVersion: compiled.package.irVersion,
    configFingerprint: compiled.configFingerprint,
    filesChecked: entries.length,
  };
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

function usage(pkg: ConnectPackage, capability?: string): string {
  const match = pkg.capabilities.find(cap => cap.id === capability);
  return [
    pkg.name + " " + pkg.version,
    "Usage: ec [capability] [--key value ... | --input-json '<object>'] [--json] [--dry-run] [--schema] [--check]",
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
    const args: Inputs = options.inputJson === undefined ? parseFlagArguments(options.flags, capability.inputSchema) :
      parseJsonObject(options.inputJson);
    const dispatcher = new DriverDispatcher();
    const controller = new AbortController();
    let signalExitCode: number | undefined;
    const interrupt = () => { signalExitCode = 130; controller.abort(new Error("Interrupted by SIGINT")); };
    const terminate = () => { signalExitCode = 143; controller.abort(new Error("Interrupted by SIGTERM")); };
    process.once("SIGINT", interrupt).once("SIGTERM", terminate);
    try {
      const result = await dispatcher.executeCapability(pkg, capability.id, args,
        { ...context, dryRun: options.dryRun, signal: controller.signal });
      if (options.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      else if (result.ok) {
        const text = typeof result.output === "string" ? result.output : JSON.stringify(result.output ?? null, null, 2);
        process.stdout.write(text.endsWith("\n") ? text : text + "\n");
      } else process.stderr.write((result.error ?? "Capability failed") + "\n");
      return signalExitCode ?? (result.ok ? 0 : 1);
    } finally {
      process.off("SIGINT", interrupt).off("SIGTERM", terminate);
      await dispatcher.close();
    }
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
