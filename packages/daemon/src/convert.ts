import { constants } from "node:fs";
import { access, lstat, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { createServer as createTcpServer } from "node:net";
import { basename, dirname, extname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { exportStandalonePackage, type StandaloneExport } from "@everything-connect/codegen";
import {
  buildUtmPackage, compileDeterministicGoal, deconstructTarget, detectArchiveKind, evidence, filterCapabilitiesByProfile,
  fuseCapabilities, genericAxCapabilities, inspectPlistFile, inspectSqliteDatabase, isPeFile, readAppInfoPlist,
  unpackArchiveSafely, verifyNativeControl, verifyPackageContracts,
  type BinaryData, type CapabilityFusionResult, type ConversionProfile, type DeconstructReport,
  type ElectronData, type GoalPlanResult, type NativeControlReadiness, type PackageVerificationReport, type SystemData,
} from "@everything-connect/deconstructor";
import {
  isMachOFile, plistCapabilities, responseText, runAxProbe, runFile, sqliteTableCapabilities,
  type DriverExecutionContext, type RunningApp,
} from "@everything-connect/drivers";
import {
  capabilityId, emptyInput, errorMessage, parseConnectPackage, parseStructuredDocument, validateConnectPackage,
  type Capability, type ConnectPackage,
} from "@everything-connect/ir";
import {
  ingestAsyncProtocol, ingestCli, ingestCurl, ingestGraphql, ingestHar, ingestMcp, ingestMcpConfig,
  ingestOpenApi, ingestPostman, ingestProjectDirectory, ingestProtobuf, ingestScriptFile,
  isNonElectronProjectDirectory, looksLikeAsyncOrRpcSpec, looksLikeGraphqlIntrospection, looksLikeMcpConfig,
} from "@everything-connect/transpilers";
import { assertPackageId, checkPackage, DaemonRequestError, ensureStateDirectory, type PackageRegistry } from "./registry.js";
import { exposureSchema, parseRequest, type DeconstructProgress } from "./runtime.js";

const text = z.string().min(1);
const filePath = z.string().min(1).max(4096).refine(value => value.trim().length > 0 && !value.includes("\0"), "Expected a local path");
const targetInput = z.string().min(1).max(32_768).refine(value => value.trim().length > 0 && !value.includes("\0"), "Expected a target path, URL, app name, or cURL command");

export const conversionProfiles = ["all", "native-ui", "menu-commands", "data-read", "automation", "cli-only"] as const;

export const convertSchema = z.strictObject({
  target: targetInput,
  id: text.max(128).optional(),
  name: z.string().trim().min(1).max(256).optional(),
  baseUrl: z.url({ protocol: /^https?$/ }).optional(),
  cdpPort: z.number().int().min(1).max(65535).optional(),
  pid: z.number().int().min(1).max(2 ** 31 - 1).optional(),
  sqlitePaths: z.array(filePath).max(16).optional(),
  plistPaths: z.array(filePath).max(16).optional(),
  exposeProtocols: exposureSchema.optional(),
  inferSafety: z.boolean().optional(),
  verify: z.boolean().optional(),
  verifyNative: z.boolean().optional(),
  launchIfNeeded: z.boolean().optional(),
  attachCdp: z.boolean().optional(),
  profile: z.enum(conversionProfiles).optional(),
  goal: z.string().trim().min(1).max(1000).optional(),
  exportOutDir: filePath.optional(),
  exportTarget: z.enum(["cli", "mcp", "acp", "openapi", "all"]).optional(),
  register: z.boolean().optional(),
  replace: z.boolean().optional(),
  requestId: z.uuid().optional(),
  cwd: filePath.optional(),
});

export type ConvertRequest = z.input<typeof convertSchema>;
export type DetectedTargetKind =
  | "macos-app"
  | "utm-vm"
  | "pe-binary"
  | "electron-asar"
  | "electron-dir"
  | "project-dir"
  | "archive"
  | "cli"
  | "openapi"
  | "graphql"
  | "protobuf"
  | "asyncapi"
  | "mcp-http"
  | "mcp-config"
  | "sqlite"
  | "plist"
  | "connect-ir"
  | "macho-binary"
  | "curl"
  | "har"
  | "postman"
  | "script";

export interface ConvertResult {
  detectedKind: DetectedTargetKind;
  resolvedTarget: string;
  archiveDirectory?: string;
  strategies: string[];
  package: ConnectPackage;
  fusion: CapabilityFusionResult["summary"];
  verification?: PackageVerificationReport;
  nativeControl?: NativeControlReadiness;
  goalPlan?: GoalPlanResult;
  exported?: StandaloneExport;
  deconstructReport?: DeconstructReport;
  warnings: string[];
}

const specLimit = 8 * 1024 * 1024;
const sqliteExt = /\.(?:sqlite|sqlite3|db)$/i;
const docExt = /\.(?:json|ya?ml)$/i;
const gqlExt = /\.(?:graphql|gql)$/i;
const scriptExt = /\.(?:sh|bash|zsh|ps1|bat|cmd|py|mjs|js|applescript|scpt|jxa)$/i;

function looksLikeHar(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const log = (raw as { log?: unknown }).log;
  return Boolean(log && typeof log === "object" && !Array.isArray(log) && Array.isArray((log as { entries?: unknown }).entries));
}

function looksLikePostman(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as { info?: { schema?: unknown; name?: unknown }; item?: unknown };
  return Boolean(obj.info && typeof obj.info === "object" && Array.isArray(obj.item) &&
    (typeof obj.info.schema === "string" && /getpostman\.com|postman/i.test(obj.info.schema) || typeof obj.info.name === "string"));
}

async function fetchTextBounded(url: string, signal: AbortSignal): Promise<{ ok: boolean; status: number; contentType: string; text: string }> {
  const res = await fetch(url, {
    signal,
    redirect: "error",
    headers: { accept: "application/json, application/yaml, text/yaml, text/plain" },
  });
  const contentType = res.headers.get("content-type") ?? "";
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, status: res.status, contentType, text: "" };
  }
  return { ok: true, status: res.status, contentType, text: await responseText(res, specLimit) };
}

function looksLikeOpenApi(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (typeof obj.openapi === "string" && /^3\./.test(obj.openapi)) || obj.swagger === "2.0";
}

function looksLikeConnectIr(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (obj.irVersion === "1.0" || obj.irVersion === "2.0") && Array.isArray(obj.capabilities) && typeof obj.id === "string";
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createTcpServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => {
        if (addr && typeof addr !== "string") resolvePort(addr.port);
        else reject(new Error("Could not allocate loopback port"));
      });
    });
  });
}

async function hasElectronAsar(appPath: string): Promise<boolean> {
  const entries = await readdir(join(appPath, "Contents", "Resources"), { withFileTypes: true }).catch(() => []);
  return entries.some(e => e.isFile() && /\.asar$/i.test(e.name));
}

async function launchMacAppForProbe(appPath: string, attachCdp: boolean, signal: AbortSignal,
  context: DriverExecutionContext): Promise<{ pid?: number; cdpPort?: number; launched: boolean }> {
  if (process.platform !== "darwin" || !appPath.toLowerCase().endsWith(".app")) return { launched: false };
  const plistPath = join(appPath, "Contents", "Info.plist");
  let bundleId: string | undefined;
  try {
    const info = await readAppInfoPlist(plistPath, { ...context, signal, timeoutMs: 4000 });
    if (typeof info.CFBundleIdentifier === "string") bundleId = info.CFBundleIdentifier;
  } catch { return { launched: false }; }
  if (!bundleId) return { launched: false };

  const running = await runAxProbe<RunningApp[]>("list-apps", [], { ...context, signal, timeoutMs: 3000 })
    .catch(() => ({ ok: false as const, output: null }));
  const existing = running.ok && Array.isArray(running.output)
    ? running.output.find(app => app.bundleId === bundleId) : undefined;
  if (existing && !attachCdp) return { pid: existing.pid, launched: false };

  let cdpPort: number | undefined;
  const openArgs = ["-g", "-a", appPath];
  if (attachCdp && await hasElectronAsar(appPath)) {
    cdpPort = await reserveLoopbackPort();
    openArgs.splice(1, 0, "-n");
    openArgs.push("--args", "--remote-debugging-port=" + cdpPort);
  }
  const launched = await runFile("/usr/bin/open", openArgs, { ...context, signal, timeoutMs: 8000 });
  if (!launched.ok) return { launched: false };

  const deadlineAt = Date.now() + 8000;
  let pid: number | undefined;
  while (Date.now() < deadlineAt) {
    signal.throwIfAborted();
    const check = await runAxProbe<RunningApp[]>("list-apps", [], { ...context, signal, timeoutMs: 2000 })
      .catch(() => ({ ok: false as const, output: null }));
    const hit = check.ok && Array.isArray(check.output)
      ? check.output.find(app => app.bundleId === bundleId) : undefined;
    if (hit) { pid = hit.pid; break; }
    await delay(250);
  }
  if (pid !== undefined) {
    const uiStart = Date.now();
    const uiDeadline = uiStart + 5000;
    while (Date.now() < uiDeadline) {
      signal.throwIfAborted();
      const [winCheck, menuCheck] = await Promise.all([
        runAxProbe<{ count?: number }>("perform", [
          "--bundle-id", bundleId, "--selector", "AXApplication", "--action", "AXWindowAction", "--value", "list",
        ], { ...context, signal, timeoutMs: 2000 }).catch(() => ({ ok: false as const, output: null })),
        runAxProbe<{ count?: number }>("dump-menus", ["--bundle-id", bundleId, "--max-items", "20"], {
          ...context, signal, timeoutMs: 2000,
        }).catch(() => ({ ok: false as const, output: null })),
      ]);
      if (winCheck.ok && (winCheck.output?.count ?? 0) > 0) break;
      if (menuCheck.ok && (menuCheck.output?.count ?? 0) > 0 && Date.now() - uiStart >= 2000) break;
      await delay(150);
    }
  }
  if (cdpPort !== undefined) {
    const cdpDeadline = Date.now() + 3000;
    let cdpReady = false;
    while (Date.now() < cdpDeadline) {
      signal.throwIfAborted();
      try {
        const res = await fetch("http://127.0.0.1:" + cdpPort + "/json/version", { signal: AbortSignal.timeout(400), redirect: "error" });
        if (res.ok) { await res.body?.cancel().catch(() => undefined); cdpReady = true; break; }
      } catch { /* Wait for Electron CDP listener. */ }
      await delay(200);
    }
    if (!cdpReady) cdpPort = undefined;
  }
  return { pid, cdpPort, launched: true };
}

async function resolveMacAppByName(nameOrBundle: string, context: DriverExecutionContext): Promise<{ appPath: string; pid?: number } | undefined> {
  if (process.platform !== "darwin") return undefined;
  const trimmed = nameOrBundle.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\")) return undefined;
  const baseName = trimmed.toLowerCase().endsWith(".app") ? trimmed : trimmed + ".app";
  for (const dir of ["/Applications", "/System/Applications", "/System/Library/CoreServices"]) {
    const candidate = join(dir, baseName);
    const info = await stat(candidate).catch(() => undefined);
    if (info?.isDirectory()) return { appPath: await realpath(candidate) };
  }
  try {
    const running = await runAxProbe<RunningApp[]>("list-apps", [], { ...context, timeoutMs: 3000 });
    if (running.ok && Array.isArray(running.output)) {
      const lower = trimmed.toLowerCase();
      const hit = running.output.find(app => app.bundlePath &&
        (app.bundleId.toLowerCase() === lower || app.name.toLowerCase() === lower));
      if (hit?.bundlePath) return { appPath: await realpath(hit.bundlePath), pid: hit.pid };
    }
  } catch { /* AX probe unavailable; fall through to CLI resolution. */ }
  return undefined;
}

async function probeLoopbackOpenApi(port: number, signal: AbortSignal): Promise<ConnectPackage | undefined> {
  for (const suffix of ["/openapi.json", "/swagger.json"]) {
    const url = "http://127.0.0.1:" + port + suffix;
    try {
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(800)]);
      const reply = await fetchTextBounded(url, probeSignal);
      if (!reply.ok || !reply.text.trim()) continue;
      const parsed = parseStructuredDocument(reply.text);
      if (looksLikeOpenApi(parsed)) return ingestOpenApi(parsed as object, undefined, url);
    } catch { /* Not an OpenAPI endpoint. */ }
  }
  return undefined;
}

function sqlitePackage(dbPath: string, customName?: string): ConnectPackage {
  const schema = inspectSqliteDatabase(dbPath);
  const name = customName ?? basename(dbPath).replace(sqliteExt, "");
  const listTables: Capability = {
    id: "list_tables", name: "List tables", description: "List ordinary user tables in the SQLite database.",
    safetyLevel: "read-only", inputSchema: emptyInput,
    binding: {
      type: "sqlite", dbPath: schema.dbPath, mode: "read-only",
      sql: "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND substr(name, 1, 7) != 'sqlite_' ORDER BY name COLLATE BINARY LIMIT 500",
    },
    evidence: [schema.evidence],
  };
  return validateConnectPackage({
    irVersion: "1.0", id: capabilityId(name.toLowerCase()), name, version: "1.0.0",
    description: "Read-only SQLite interface auto-generated for " + basename(dbPath),
    sourceType: "deconstructed-app", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities: [listTables, ...sqliteTableCapabilities(schema, ["list_tables"])],
  });
}

async function plistPackage(plistPath: string, context: DriverExecutionContext, customName?: string): Promise<ConnectPackage> {
  const schema = await inspectPlistFile(plistPath, context);
  const name = customName ?? basename(plistPath).replace(/\.plist$/i, "");
  return validateConnectPackage({
    irVersion: "1.0", id: capabilityId(name.toLowerCase()), name, version: "1.0.0",
    description: "Read-only Plist configuration interface auto-generated for " + basename(plistPath),
    sourceType: "deconstructed-app", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities: plistCapabilities(schema),
  });
}

/** Universal software conversion pipeline: classifies any target, runs optimal extractors, fuses & verifies contracts. */
export async function convertSoftware(
  registry: PackageRegistry,
  rawRequest: ConvertRequest,
  context: DriverExecutionContext = {},
  progress?: (event: DeconstructProgress) => void,
): Promise<ConvertResult> {
  const request = parseRequest(convertSchema, rawRequest);
  if (request.id) assertPackageId(request.id);
  const timeout = AbortSignal.timeout(120_000);
  const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
  const cwd = resolve(context.cwd ?? process.cwd(), request.cwd ?? ".");
  const inferSafety = request.inferSafety ?? true;
  const warnings: string[] = [];
  const strategies: string[] = [];
  const recommendations: string[] = [];
  let detectedKind: DetectedTargetKind;
  let resolvedTarget = request.target;
  let basePkg: ConnectPackage;
  let deconstructReport: DeconstructReport | undefined;
  let rawCapabilities: Capability[] = [];
  let archiveDirectory: string | undefined;
  let unpublished: { dev: bigint; ino: bigint } | undefined;

  try {
    if (/^\s*curl\s+/i.test(request.target)) {
      detectedKind = "curl";
      resolvedTarget = "inline:curl";
      strategies.push("curl-compiler");
      basePkg = ingestCurl(request.target, { id: request.id, name: request.name });
      rawCapabilities = basePkg.capabilities;
    } else if (/^https?:\/\//i.test(request.target)) {
      const targetUrl = new URL(request.target);
      let loadedSpec: { pkg: ConnectPackage; kind: DetectedTargetKind } | undefined;
      try {
        const fetched = await fetchTextBounded(targetUrl.href, signal);
        if (fetched.ok && fetched.text.trim()) {
          const parsed = parseStructuredDocument(fetched.text);
          if (looksLikeOpenApi(parsed)) {
            loadedSpec = { pkg: ingestOpenApi(parsed as object, request.baseUrl, targetUrl.href), kind: "openapi" };
            strategies.push("openapi-url");
          } else if (looksLikeAsyncOrRpcSpec(parsed)) {
            loadedSpec = { pkg: ingestAsyncProtocol(parsed as object, { endpoint: request.baseUrl, id: request.id, name: request.name }), kind: "asyncapi" };
            strategies.push("asyncapi-url");
          } else if (looksLikeGraphqlIntrospection(parsed)) {
            loadedSpec = { pkg: ingestGraphql(parsed as object, { endpoint: request.baseUrl ?? targetUrl.href, id: request.id, name: request.name }), kind: "graphql" };
            strategies.push("graphql-url");
          }
        }
      } catch { /* May be an MCP endpoint or base URL. */ }

      if (!loadedSpec && (targetUrl.pathname === "/" || targetUrl.pathname === "")) {
        for (const path of ["/openapi.json", "/swagger.json", "/v3/api-docs"]) {
          const candidate = new URL(path, targetUrl.origin).href;
          try {
            const fetched = await fetchTextBounded(candidate, AbortSignal.any([signal, AbortSignal.timeout(2500)]));
            if (!fetched.ok || !fetched.text.trim()) continue;
            const parsed = parseStructuredDocument(fetched.text);
            if (looksLikeOpenApi(parsed)) {
              loadedSpec = { pkg: ingestOpenApi(parsed as object, request.baseUrl, candidate), kind: "openapi" };
              resolvedTarget = candidate;
              strategies.push("openapi-wellknown");
              break;
            }
          } catch { /* Try next candidate. */ }
        }
      }

      if (loadedSpec) {
        detectedKind = loadedSpec.kind;
        basePkg = loadedSpec.pkg;
        rawCapabilities = loadedSpec.pkg.capabilities;
      } else {
        detectedKind = "mcp-http";
        strategies.push("mcp-http");
        basePkg = await ingestMcp({ transport: "http", endpoint: targetUrl.href, signal, timeoutMs: context.timeoutMs });
        rawCapabilities = basePkg.capabilities;
      }
    } else {
      const candidatePath = resolve(cwd, request.target);
      const localStat = await stat(candidatePath).catch(() => undefined);
      const canonical = localStat ? await realpath(candidatePath).catch(() => undefined) : undefined;

      if (localStat && canonical) {
        resolvedTarget = canonical;
        const ext = extname(canonical).toLowerCase();
        const archiveKind = localStat.isFile() ? detectArchiveKind(canonical) : undefined;

        if (archiveKind) {
          detectedKind = "archive";
          const stem = basename(canonical).replace(/\.(?:tar\.gz|tgz|tar|zip|pkg|dmg)$/i, "") || "archive";
          const archiveSlug = capabilityId((request.id ?? stem).toLowerCase());
          const archiveRoot = join(registry.stateDir, "archives");
          await ensureStateDirectory(registry.stateDir);
          await ensureStateDirectory(archiveRoot);
          const extractDir = await mkdtemp(join(await realpath(archiveRoot), archiveSlug.slice(0, 80) + "-"));
          archiveDirectory = extractDir;
          unpublished = await lstat(extractDir, { bigint: true });
          const inv = await unpackArchiveSafely(canonical, extractDir, { signal });
          strategies.push("archive-unpack:" + inv.archiveKind);

          const primaryTarget =
            inv.apps[0] ?? inv.asars[0] ?? inv.specs[0] ?? inv.scripts[0] ?? inv.databases[0] ?? inv.binaries[0] ?? extractDir;
          const inner = await convertSoftware(registry, {
            ...request,
            target: primaryTarget,
            id: request.id ?? archiveSlug,
            name: request.name ?? stem,
            register: false,
            verify: false,
            exportOutDir: undefined,
            cwd: extractDir,
          }, { ...context, signal }, progress);
          strategies.push("archive-inner:" + inner.detectedKind, ...inner.strategies.filter(s => !strategies.includes(s)));
          basePkg = inner.package;
          deconstructReport = inner.deconstructReport;
          rawCapabilities = [...inner.package.capabilities];
          warnings.push(...inner.warnings);

          for (const extraSpec of inv.specs.filter(s => s !== primaryTarget).slice(0, 4)) {
            try {
              const sub = await convertSoftware(registry, {
                target: extraSpec, register: false, verify: false, cwd: extractDir,
              }, { ...context, signal });
              rawCapabilities.push(...sub.package.capabilities);
            } catch { /* Optional secondary spec inside archive. */ }
          }
        } else if (localStat.isDirectory() && ext === ".app") {
          detectedKind = "macos-app";
        } else if (localStat.isDirectory() && ext === ".utm") {
          detectedKind = "utm-vm";
          strategies.push("utm-bundle-deconstructor");
          const utmBuilt = await buildUtmPackage(canonical, { id: request.id, name: request.name }, { ...context, signal });
          basePkg = utmBuilt.package;
          rawCapabilities = [...utmBuilt.package.capabilities];
          warnings.push(...utmBuilt.warnings);
        } else if (localStat.isFile() && ext === ".asar") {
          detectedKind = "electron-asar";
        } else if (localStat.isFile() && sqliteExt.test(canonical)) {
          detectedKind = "sqlite";
        } else if (localStat.isFile() && ext === ".plist") {
          detectedKind = "plist";
        } else if (localStat.isFile() && gqlExt.test(canonical)) {
          const textContent = await readFile(canonical, { encoding: "utf8", signal });
          if (Buffer.byteLength(textContent) > specLimit) throw new Error("GraphQL schema exceeds 8 MiB");
          detectedKind = "graphql";
          strategies.push("graphql-compiler");
          basePkg = ingestGraphql(textContent, { endpoint: request.baseUrl, id: request.id, name: request.name });
          rawCapabilities = basePkg.capabilities;
        } else if (localStat.isFile() && ext === ".proto") {
          const textContent = await readFile(canonical, { encoding: "utf8", signal });
          if (Buffer.byteLength(textContent) > specLimit) throw new Error("Protobuf file exceeds 8 MiB");
          detectedKind = "protobuf";
          strategies.push("protobuf-compiler");
          basePkg = ingestProtobuf(textContent, { baseUrl: request.baseUrl, id: request.id, name: request.name });
          rawCapabilities = basePkg.capabilities;
        } else if (localStat.isFile() && ext === ".har") {
          const textContent = await readFile(canonical, { encoding: "utf8", signal });
          if (Buffer.byteLength(textContent) > specLimit * 4) throw new Error("HAR file exceeds 32 MiB");
          detectedKind = "har";
          strategies.push("har-compiler");
          basePkg = ingestHar(textContent, { id: request.id, name: request.name });
          rawCapabilities = basePkg.capabilities;
        } else if (localStat.isFile() && ext === ".curl") {
          const textContent = await readFile(canonical, { encoding: "utf8", signal });
          detectedKind = "curl";
          strategies.push("curl-compiler");
          basePkg = ingestCurl(textContent, { id: request.id, name: request.name });
          rawCapabilities = basePkg.capabilities;
        } else if (localStat.isFile() && docExt.test(canonical)) {
          const textContent = await readFile(canonical, { encoding: "utf8", signal });
          if (Buffer.byteLength(textContent) > specLimit) throw new Error("Specification file exceeds 8 MiB");
          const parsed = parseStructuredDocument(textContent);
          if (looksLikeConnectIr(parsed)) {
            detectedKind = "connect-ir";
            strategies.push("connect-ir");
            basePkg = parseConnectPackage(textContent);
            rawCapabilities = basePkg.capabilities;
          } else if (looksLikeOpenApi(parsed)) {
            detectedKind = "openapi";
            strategies.push("openapi-file");
            basePkg = ingestOpenApi(parsed as object, request.baseUrl);
            rawCapabilities = basePkg.capabilities;
          } else if (looksLikeAsyncOrRpcSpec(parsed)) {
            detectedKind = "asyncapi";
            strategies.push("async-rpc-compiler");
            basePkg = ingestAsyncProtocol(parsed as object, { endpoint: request.baseUrl, id: request.id, name: request.name });
            rawCapabilities = basePkg.capabilities;
          } else if (looksLikeGraphqlIntrospection(parsed)) {
            detectedKind = "graphql";
            strategies.push("graphql-introspection");
            basePkg = ingestGraphql(parsed as object, { endpoint: request.baseUrl, id: request.id, name: request.name });
            rawCapabilities = basePkg.capabilities;
          } else if (looksLikeMcpConfig(parsed)) {
            detectedKind = "mcp-config";
            strategies.push("mcp-config-importer");
            basePkg = await ingestMcpConfig(parsed as object, {
              id: request.id, name: request.name, cwd: dirname(canonical), signal, timeoutMs: context.timeoutMs,
            });
            rawCapabilities = basePkg.capabilities;
          } else if (looksLikeHar(parsed)) {
            detectedKind = "har";
            strategies.push("har-compiler");
            basePkg = ingestHar(parsed as object, { id: request.id, name: request.name });
            rawCapabilities = basePkg.capabilities;
          } else if (looksLikePostman(parsed)) {
            detectedKind = "postman";
            strategies.push("postman-compiler");
            basePkg = ingestPostman(parsed as object, { id: request.id, name: request.name });
            rawCapabilities = basePkg.capabilities;
          } else {
            throw new Error("File is valid JSON/YAML but is not OpenAPI/Swagger, AsyncAPI, OpenRPC, GraphQL Introspection, MCP Config, HAR, Postman, or ConnectIR");
          }
        } else if (localStat.isFile() && scriptExt.test(canonical)) {
          detectedKind = "script";
          strategies.push("script-compiler");
          basePkg = await ingestScriptFile(canonical, { id: request.id, name: request.name });
          rawCapabilities = basePkg.capabilities;
        } else if (localStat.isFile()) {
          const isPe = await isPeFile(canonical);
          if (isPe && process.platform !== "win32") {
            detectedKind = "pe-binary";
          } else {
            const isExec = process.platform === "win32"
              ? /\.(?:exe|com)$/i.test(canonical)
              : await access(canonical, constants.X_OK).then(() => true, () => false);
            if (isExec) {
              try {
                detectedKind = "cli";
                strategies.push("cli-grammar");
                basePkg = await ingestCli(canonical, { cwd, signal, timeoutMs: context.timeoutMs, inferSafety, maxDepth: 2 });
                rawCapabilities = basePkg.capabilities;
              } catch (cliError) {
                if (isPe) {
                  detectedKind = "pe-binary";
                  warnings.push("CLI help unavailable (" + errorMessage(cliError) + "); fell back to Windows PE binary & UIA analysis.");
                } else if (process.platform === "darwin" && await isMachOFile(canonical)) {
                  detectedKind = "macho-binary";
                  warnings.push("CLI help unavailable (" + errorMessage(cliError) + "); fell back to Mach-O binary analysis.");
                } else throw cliError;
              }
            } else if (isPe) {
              detectedKind = "pe-binary";
            } else if (process.platform === "darwin" && await isMachOFile(canonical)) {
              detectedKind = "macho-binary";
            } else {
              throw new Error("Unsupported file target: " + basename(canonical));
            }
          }
        } else if (localStat.isDirectory()) {
          if (await isNonElectronProjectDirectory(canonical)) {
            detectedKind = "project-dir";
            strategies.push("project-compiler");
            basePkg = await ingestProjectDirectory(canonical, {
              id: request.id, name: request.name, signal, timeoutMs: context.timeoutMs,
            });
            rawCapabilities = basePkg.capabilities;
          } else {
            detectedKind = "electron-dir";
          }
        } else {
          throw new Error("Unsupported filesystem target: " + canonical);
        }
      } else {
        const macApp = await resolveMacAppByName(request.target, { ...context, signal });
        if (macApp) {
          detectedKind = "macos-app";
          resolvedTarget = macApp.appPath;
          if (!request.pid && macApp.pid) request.pid = macApp.pid;
        } else {
          detectedKind = "cli";
          strategies.push("cli-grammar");
          basePkg = await ingestCli(request.target, { cwd, signal, timeoutMs: context.timeoutMs, inferSafety, maxDepth: 2 });
          rawCapabilities = basePkg.capabilities;
        }
      }

      if (detectedKind === "sqlite") {
        strategies.push("sqlite-schema");
        basePkg = sqlitePackage(resolvedTarget, request.name);
        rawCapabilities = basePkg.capabilities;
      } else if (detectedKind === "plist") {
        strategies.push("plist-schema");
        basePkg = await plistPackage(resolvedTarget, { ...context, signal }, request.name);
        rawCapabilities = basePkg.capabilities;
      } else if (detectedKind === "macos-app" || detectedKind === "pe-binary" || detectedKind === "electron-asar" || detectedKind === "electron-dir" || detectedKind === "macho-binary") {
        const jobId = request.requestId ?? randomUUID();
        progress?.({ id: jobId, appPath: resolvedTarget, stage: "started" });
        if (detectedKind === "macos-app" && (request.launchIfNeeded || request.attachCdp)) {
          const boot = await launchMacAppForProbe(resolvedTarget, request.attachCdp === true, signal, context);
          if (boot.launched) strategies.push(boot.cdpPort ? "auto-launch-cdp:" + boot.cdpPort : "auto-launch-app");
          if (boot.pid && !request.pid) request.pid = boot.pid;
          if (boot.cdpPort && !request.cdpPort) request.cdpPort = boot.cdpPort;
        }
        strategies.push("deconstruct-l1-l4");
        try {
          const result = await deconstructTarget({
            appPath: resolvedTarget,
            pid: request.pid,
            cdpPort: request.cdpPort,
            sqlitePaths: request.sqlitePaths?.map(p => resolve(cwd, p)),
            plistPaths: request.plistPaths?.map(p => resolve(cwd, p)),
            axProbeBinaryPath: context.axProbeBinaryPath,
            timeoutMs: context.timeoutMs,
            signal,
            includeZeroArgBridgeMethods: true,
            includeDirectIpcCapabilities: true,
            includeGenericAxTools: true,
            includeMenuCapabilities: true,
            autoDiscoverStorage: true,
            onProbeProgress: (layer, status, report) => progress?.({
              id: jobId, appPath: resolvedTarget, stage: "probe", layer, status,
              ...(report && { summary: { count: report.capabilities.length, capabilities: report.capabilities.slice(0, 4)
                .map(({ id, name, evidence }) => ({ id, name, evidence: evidence.slice(0, 3) })) } }),
            }),
          });
          progress?.({ id: jobId, appPath: resolvedTarget, stage: "completed" });
          deconstructReport = result.report;
          basePkg = result.draftPackage;
          rawCapabilities = [...result.draftPackage.capabilities];

          const l1 = result.report.probes.find(p => p.layer === "L1-SYSTEM");
          const l2 = result.report.probes.find(p => p.layer === "L2-ELECTRON");
          const l3 = result.report.probes.find(p => p.layer === "L3-UI-AX");
          const l4 = result.report.probes.find(p => p.layer === "L4-BINARY");
          const sysData = l1?.data as SystemData | undefined;
          const electronData = l2?.data as ElectronData | undefined;
          const binaryData = l4?.data as BinaryData | undefined;

          if (sysData?.embeddedCliBinaries?.length) {
            for (const cliBin of sysData.embeddedCliBinaries.slice(0, 2)) {
              signal.throwIfAborted();
              try {
                const cliPkg = await ingestCli(cliBin, {
                  cwd, signal, timeoutMs: 4000, maxSubcommands: 24, maxDepth: 2, inferSafety,
                });
                if (cliPkg.capabilities.length) {
                  strategies.push("embedded-cli:" + basename(cliBin));
                  const prefix = capabilityId(basename(cliBin).toLowerCase()) + "-";
                  rawCapabilities.push(...cliPkg.capabilities.map(cap => ({ ...cap, id: prefix + cap.id })));
                }
              } catch (err) {
                warnings.push("Embedded CLI " + basename(cliBin) + " skipped: " + errorMessage(err));
              }
            }
          }

          if (sysData?.listeningPorts?.length) {
            for (const port of sysData.listeningPorts.slice(0, 4)) {
              signal.throwIfAborted();
              const discoveredApi = await probeLoopbackOpenApi(port, signal);
              if (discoveredApi?.capabilities.length) {
                strategies.push("loopback-openapi:" + port);
                rawCapabilities.push(...discoveredApi.capabilities);
              }
            }
          }

          if (result.report.target.bundleId && !rawCapabilities.some(cap => cap.id === "ax-snapshot-ui")) {
            rawCapabilities.push(...genericAxCapabilities(result.report.target.bundleId));
            strategies.push("generic-ax-controls");
          }

          const isElectronApp = Boolean(electronData?.source || binaryData?.frameworks?.includes("Electron"));
          if (isElectronApp && result.report.target.appPath.toLowerCase().endsWith(".app") &&
              !rawCapabilities.some(cap => cap.id === "launch-with-cdp")) {
            rawCapabilities.push({
              id: "launch-with-cdp",
              name: "Launch " + result.report.target.name + " with CDP debugging",
              description: "Launch " + result.report.target.name + " with --remote-debugging-port so discovered Electron JS bridges and IPC channels can be invoked live via CDP.",
              safetyLevel: "mutating",
              inputSchema: {
                type: "object",
                properties: {
                  port: { type: "integer", minimum: 1024, maximum: 65535, default: 9222, description: "Local loopback CDP debugging port" },
                },
                required: ["port"], additionalProperties: false,
              },
              binding: {
                type: "exec", binary: "/usr/bin/open",
                argsTemplate: ["-na", result.report.target.appPath, "--args", "--remote-debugging-port={{port}}"],
              },
              evidence: [evidence("L2-ELECTRON", result.report.target.appPath, "Electron:--remote-debugging-port", 0.9,
                "Enables live CDP runtime introspection and Electron bridge/IPC invocation")],
            });
            strategies.push("electron-cdp-launcher");
          }
          if (l3?.status === "permission-denied") {
            recommendations.push("Grant macOS Accessibility permission to unlock live UI automation and AXSnapshot/AXFind.");
          } else if (l3?.status === "not-running") {
            recommendations.push("Launch " + result.report.target.name + " and re-run conversion to capture live UI Accessibility controls.");
          }
          if (sysData?.appIntents?.totalActions) {
            recommendations.push("Detected " + sysData.appIntents.totalActions + " macOS AppIntents action(s) in bundle metadata.");
          }
        } catch (error) {
          progress?.({ id: jobId, appPath: resolvedTarget, stage: "failed" });
          throw error;
        }
      }
    }

    const profile: ConversionProfile = request.profile ?? "all";
    const profiledCapabilities = profile === "all" ? rawCapabilities : filterCapabilitiesByProfile(rawCapabilities, profile);
    if (profile !== "all") strategies.push("profile:" + profile);

    const fusion = fuseCapabilities(profiledCapabilities, { recommendations });
    let finalCapabilities = [...fusion.capabilities];
    let goalPlan: GoalPlanResult | undefined;
    if (request.goal) {
      goalPlan = compileDeterministicGoal(request.goal, finalCapabilities);
      strategies.push("deterministic-goal");
      if (goalPlan.pipelineCapability) {
        finalCapabilities = [goalPlan.pipelineCapability, ...finalCapabilities];
      }
      if (goalPlan.matchedCapabilityIds.length) {
        const rank = new Map(goalPlan.matchedCapabilityIds.map((id, idx) => [id, idx]));
        const pipelineHead = goalPlan.pipelineCapability ? [finalCapabilities[0]] : [];
        const rest = goalPlan.pipelineCapability ? finalCapabilities.slice(1) : finalCapabilities;
        rest.sort((a, b) => (rank.get(a.id) ?? 9999) - (rank.get(b.id) ?? 9999));
        finalCapabilities = [...pipelineHead, ...rest];
      }
    }

    // All converted software/apps default to 4-protocol Agent availability; SafetyGuard protects destructive calls.
    const defaultExposure = { cli: true, mcp: true, acp: true, openapi: true };

    let pkg = validateConnectPackage({
      ...basePkg!,
      id: request.id ?? basePkg!.id,
      name: request.name ?? basePkg!.name,
      exposedProtocols: { ...defaultExposure, ...request.exposeProtocols },
      capabilities: finalCapabilities,
    });

    let verification: PackageVerificationReport | undefined;
    if (request.verify !== false) {
      verification = await verifyPackageContracts(pkg, {
        cwd, axProbeBinaryPath: context.axProbeBinaryPath, liveReadOnly: false, signal,
      });
    }

    let nativeControl: NativeControlReadiness | undefined;
    if (request.verifyNative) {
      nativeControl = await verifyNativeControl(pkg, { ...context, signal });
    }

    pkg = checkPackage(pkg);
    let exported: StandaloneExport | undefined;
    if (request.exportOutDir) {
      // Even an interrupted export can leave a recoverable toolkit referring to this generation.
      unpublished = undefined;
      exported = await exportStandalonePackage(pkg, {
        outDir: resolve(cwd, request.exportOutDir),
        signal,
        target: request.exportTarget ?? "all",
        bundlePackages: registry.list(),
      });
      strategies.push("standalone-export:" + (request.exportTarget ?? "all"));
    }
    if (request.register) {
      signal.throwIfAborted();
      try {
        pkg = await registry.register(pkg, { replace: request.replace,
          beforePublish: unpublished ? () => { unpublished = undefined; } : undefined });
      }
      catch (error) {
        if (!exported) throw error;
        throw new DaemonRequestError(error instanceof DaemonRequestError ? error.status : 422,
          "Toolkit verified at " + exported.outDir + ". Package registration failed: " + errorMessage(error));
      }
    }

    return {
      detectedKind,
      resolvedTarget,
      ...(archiveDirectory && { archiveDirectory }),
      strategies,
      package: pkg,
      fusion: fusion.summary,
      verification,
      ...(nativeControl ? { nativeControl } : {}),
      ...(goalPlan ? { goalPlan } : {}),
      ...(exported ? { exported } : {}),
      ...(deconstructReport ? { deconstructReport } : {}),
      warnings,
    };
  } catch (error) {
    if (archiveDirectory && unpublished) {
      try {
        const current = await lstat(archiveDirectory, { bigint: true }).catch(e => {
          if (e.code !== "ENOENT") throw e;
        });
        if (current?.isDirectory() && current.dev === unpublished.dev && current.ino === unpublished.ino) {
          await rm(archiveDirectory, { recursive: true, force: true });
        }
      } catch (cleanupError) {
        throw new DaemonRequestError(error instanceof DaemonRequestError ? error.status : 422,
          errorMessage(error) + ". Could not clean up " + archiveDirectory + ": " + errorMessage(cleanupError));
      }
    }
    if (error instanceof DaemonRequestError) throw error;
    throw new DaemonRequestError(422, errorMessage(error));
  }
}
