#!/usr/bin/env node
import manifest from "../package.json" with { type: "json" };
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { open, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage, parseConnectPackage, serializeConnectPackage, validateConnectPackage } from "@everything-connect/ir";
import { runAxProbe, type AxNode, type RunningApp } from "@everything-connect/drivers";
import { captureCdpHttpTraces, deconstructTarget, disassembleMachOSymbol, inspectAppEntitlements, inspectPlistFile,
  inspectSqliteDatabase, listAsarFiles, readAsarFile, synthesizeCapabilitiesFromHttpTraces, verifyPackageContracts,
  type CdpHttpCaptureOptions } from "./index.js";
import { verifyPackageHealthWithPolicy } from "./doctor.js";

export interface SelfHostOptions {
  allowedReadRoots?: readonly string[];
  outputRoot?: string;
  axProbeBinaryPath?: string;
  cdpCapture?: Pick<CdpHttpCaptureOptions, "port" | "targetId" | "allowedOrigin">;
}
function result(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}
async function respond(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try { return result(await fn()); }
  catch (error) { return { isError: true, content: [{ type: "text", text: errorMessage(error) }] }; }
}
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

export async function createSelfHostMcpServer(options: SelfHostOptions = {}): Promise<McpServer> {
  const roots = await Promise.all((options.allowedReadRoots ?? [process.cwd()]).map(path => realpath(path)));
  const outputRoot = options.outputRoot && await realpath(options.outputRoot);
  const server = new McpServer({ name: "everything-connect-deconstructor", version: manifest.version });
  const allowed = async (path: string) => {
    const actual = await realpath(path);
    if (actual !== resolve(path)) throw new Error("Symbolic paths are not allowed");
    if (!roots.some(root => {
      const rel = relative(root, actual);
      return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
    })) throw new Error("Target is outside the configured read roots");
    return actual;
  };
  const path = z.string().min(1).refine(value => !value.includes("\0"), "Path cannot contain NUL");
  const targetPort = z.number().int().min(1).max(65535).optional();
  const axCtx = { axProbeBinaryPath: options.axProbeBinaryPath, timeoutMs: 8000 };

  server.registerTool("deconstruct_app", {
    description: "Inspect permitted local app metadata, Electron sources, Accessibility actions, and binary metadata without invoking discovered actions.",
    inputSchema: { appPath: path, cdpPort: targetPort, sqlitePaths: z.array(path).max(16).optional(),
      plistPaths: z.array(path).max(16).optional() }, annotations: readOnly,
  }, ({ appPath, cdpPort, sqlitePaths, plistPaths }, { signal }) => respond(async () =>
    deconstructTarget({ appPath: await allowed(appPath), cdpPort, sqlitePaths: sqlitePaths && await Promise.all(sqlitePaths.map(allowed)),
      plistPaths: plistPaths && await Promise.all(plistPaths.map(allowed)), ...axCtx, signal })));

  server.registerTool("inspect_app_entitlements", {
    description: "Read declared sandbox, app-group, Mach/XPC and network entitlements from a path in the configured read roots.",
    inputSchema: { appPath: path }, annotations: readOnly,
  }, ({ appPath }, { signal }) => respond(async () => inspectAppEntitlements(await allowed(appPath), { ...axCtx, signal })));

  server.registerTool("disassemble_binary_symbol", {
    description: "Inspect an explicitly named exported Mach-O symbol in the configured read roots. No target code is run.",
    inputSchema: { executablePath: path, symbol: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.$]{0,255}$/),
      maxInstructions: z.number().int().min(1).max(512).default(64) }, annotations: readOnly,
  }, ({ executablePath, symbol, maxInstructions }, { signal }) => respond(async () =>
    disassembleMachOSymbol(await allowed(executablePath), symbol, maxInstructions, { ...axCtx, signal })));

  server.registerTool("inspect_sqlite_schema", {
    description: "Inspect tables and columns of an existing read-only SQLite file in the configured read roots. No row data is returned.",
    inputSchema: { dbPath: path }, annotations: readOnly,
  }, ({ dbPath }, { signal }) => respond(async () => {
    const actual = await allowed(dbPath);
    signal.throwIfAborted();
    return inspectSqliteDatabase(actual);
  }));

  server.registerTool("inspect_plist_schema", {
    description: "Inspect the types and keys of a permitted plist without returning primitive values.",
    inputSchema: { plistPath: path }, annotations: readOnly,
  }, ({ plistPath }, { signal }) => respond(async () =>
    inspectPlistFile(await allowed(plistPath), { ...axCtx, signal })));

  server.registerTool("capture_and_synthesize_cdp", {
    description: "Observe HTTP shapes on the host-configured local development CDP target. Returns a disabled draft without auth or payload values.",
    inputSchema: { port: targetPort, durationMs: z.number().int().min(1).max(30_000).default(5000),
      maxRequests: z.number().int().min(1).max(500).default(100) }, annotations: readOnly,
  }, ({ port, durationMs, maxRequests }, { signal }) => respond(async () => {
    const capture = options.cdpCapture;
    if (!capture || (port !== undefined && port !== capture.port)) throw new Error("CDP capture requires an authorized development port configured by the host");
    const traces = await captureCdpHttpTraces({ ...capture, durationMs, maxRequests, signal });
    return { traces, draftPackage: synthesizeCapabilitiesFromHttpTraces(traces) };
  }));

  server.registerTool("list_running_apps", {
    description: "List running macOS GUI applications and their bundle IDs.", inputSchema: {}, annotations: readOnly,
  }, (_, { signal }) => respond(async () => {
    const apps = await runAxProbe<RunningApp[]>("list-apps", [], { ...axCtx, signal });
    if (!apps.ok) throw new Error(apps.error);
    return apps.output;
  }));

  server.registerTool("list_asar_files", {
    description: "List a page of regular archive members without extracting to disk.",
    inputSchema: { asarPath: path, offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(500).default(100) }, annotations: readOnly,
  }, ({ asarPath, offset, limit }) => respond(async () => {
    const files = await listAsarFiles(await allowed(asarPath));
    return { files: files.slice(offset, offset + limit), total: files.length,
      nextOffset: offset + limit < files.length ? offset + limit : null };
  }));

  server.registerTool("read_asar_file", {
    description: "Read a bounded archive member as text or base64 without executing it.",
    inputSchema: { asarPath: path, file: path, maxBytes: z.number().int().min(1).max(512 * 1024).default(128 * 1024) },
    annotations: readOnly,
  }, ({ asarPath, file, maxBytes }) => respond(async () => {
    const data = await readAsarFile(await allowed(asarPath), file, maxBytes);
    try { return { file, encoding: "utf8", content: new TextDecoder("utf-8", { fatal: true }).decode(data) }; }
    catch { return { file, encoding: "base64", content: data.toString("base64") }; }
  }));

  server.registerTool("dump_ax_tree", {
    description: "Read the semantic Accessibility tree of a running app in the configured read roots. Field values are omitted.",
    inputSchema: { bundleId: path, maxDepth: z.number().int().min(0).max(20).default(5),
      maxNodes: z.number().int().min(1).max(1000).default(400) }, annotations: readOnly,
  }, ({ bundleId, maxDepth, maxNodes }, { signal }) => respond(async () => {
    const apps = await runAxProbe<RunningApp[]>("list-apps", [], { ...axCtx, signal });
    if (!apps.ok) throw new Error(apps.error);
    const matches = apps.output?.filter(app => app.bundleId === bundleId) ?? [];
    if (matches.length !== 1 || !matches[0].bundlePath) throw new Error("Expected a single running app with an identified bundle path");
    await allowed(matches[0].bundlePath);
    const data = await runAxProbe<AxNode>("dump", ["--bundle-id", bundleId, "--max-depth", String(maxDepth),
      "--max-nodes", String(maxNodes)], { ...axCtx, signal });
    if (!data.ok) throw new Error(data.error);
    return data.output;
  }));

  server.registerTool("validate_and_save_ir", {
    description: "Validate JSON or YAML ConnectIR and create a new file in the configured output root. Existing files are not overwritten.",
    inputSchema: { ir: z.union([z.string(), z.record(z.string(), z.json())]),
      filename: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.(?:json|ya?ml)$/i) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, ({ ir, filename }, { signal }) => respond(async () => {
    if (!outputRoot) throw new Error("Saving is disabled until an output root is configured");
    const pkg = typeof ir === "string" ? parseConnectPackage(ir) : validateConnectPackage(ir);
    const data = serializeConnectPackage(pkg, /\.json$/i.test(filename) ? "json" : "yaml");
    const output = join(outputRoot, filename);
    signal.throwIfAborted();
    const file = await open(output, "wx", 0o600);
    try { await file.writeFile(data, "utf8"); }
    finally { await file.close(); }
    return { id: pkg.id, capabilities: pkg.capabilities.length, path: output };
  }));
  server.registerTool("verify_package_health", {
    description: "Check ConnectIR binding and evidence drift within the configured read roots. No target capabilities are invoked.",
    inputSchema: { ir: z.union([z.string(), z.record(z.string(), z.json())]), cwd: path.optional() }, annotations: readOnly,
  }, ({ ir, cwd }, { signal }) => respond(async () => {
    const pkg = typeof ir === "string" ? parseConnectPackage(ir) : validateConnectPackage(ir);
    const base = cwd === undefined ? process.cwd() : await allowed(cwd);
    return verifyPackageHealthWithPolicy(pkg, { cwd: base, axProbeBinaryPath: options.axProbeBinaryPath }, async target => {
      signal.throwIfAborted();
      return allowed(target);
    });
  }));
  server.registerTool("verify_package_contracts", {
    description: "Synthesize representative inputs and dry-run ConnectIR capabilities without executing target operations.",
    inputSchema: { ir: z.union([z.string(), z.record(z.string(), z.json())]), cwd: path.optional() }, annotations: readOnly,
  }, ({ ir, cwd }, { signal }) => respond(async () => {
    const pkg = typeof ir === "string" ? parseConnectPackage(ir) : validateConnectPackage(ir);
    const base = await allowed(cwd ?? roots[0] ?? process.cwd());
    if (!(await stat(base)).isDirectory()) throw new Error("Contract verification cwd must be a directory");
    return verifyPackageContracts(pkg, { cwd: base, axProbeBinaryPath: options.axProbeBinaryPath, liveReadOnly: false, signal });
  }));
  return server;
}

export async function startSelfHostMcpServer(options?: SelfHostOptions): Promise<McpServer> {
  const configuredPort = process.env.EC_DECONSTRUCT_CDP_PORT;
  const cdpCapture = options?.cdpCapture ?? (configuredPort ? { port: Number(configuredPort),
    allowedOrigin: process.env.EC_DECONSTRUCT_CDP_ORIGIN, targetId: process.env.EC_DECONSTRUCT_CDP_TARGET_ID } : undefined);
  if (cdpCapture && (!Number.isInteger(cdpCapture.port) || cdpCapture.port < 1 || cdpCapture.port > 65535)) {
    throw new Error("Invalid EC_DECONSTRUCT_CDP_PORT");
  }
  const server = await createSelfHostMcpServer({ ...options, cdpCapture });
  await server.connect(new StdioServerTransport());
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await startSelfHostMcpServer({
    allowedReadRoots: process.env.EC_DECONSTRUCT_READ_ROOTS?.split(delimiter).filter(Boolean),
    outputRoot: process.env.EC_DECONSTRUCT_OUTPUT_ROOT,
  }).catch(error => {
    process.stderr.write(errorMessage(error) + "\n");
    process.exitCode = 1;
  });
}
