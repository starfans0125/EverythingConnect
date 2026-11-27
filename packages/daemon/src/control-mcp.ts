import manifest from "../package.json" with { type: "json" };
import { randomUUID } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, join, resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema, ErrorCode, GetPromptRequestSchema, ListPromptsRequestSchema,
  ListResourcesRequestSchema, ListToolsRequestSchema, McpError, ReadResourceRequestSchema, isInitializeRequest,
  type CallToolResult, type Prompt, type Resource, type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { exportStandalonePackage } from "@everything-connect/codegen";
import {
  deconstructTarget, discoverLiveUtmGuests, listAsarFiles, readAsarFile, synthesizeCapabilityInput, unpackAsarFiles,
} from "@everything-connect/deconstructor";
import {
  DriverDispatcher, DriverSessionManager, runAxProbe,
  type AxNode, type DriverExecutionContext,
} from "@everything-connect/drivers";
import {
  errorMessage, parseConnectPackage, serializeConnectPackage, validateCapabilityInput, validateConnectPackage,
  type ConnectPackage, type Inputs, type SafetyLevel,
} from "@everything-connect/ir";
import {
  exportSkillMarkdown, exportToolsManualMarkdown, gatewayCommands, listHubTemplates,
  type GatewayCommand, type McpHttpListener, type McpHttpOptions,
} from "@everything-connect/transpilers";
import { generateClientConfigs, type ClientConfigOptions } from "./client-configs.js";
import { convertSchema, convertSoftware } from "./convert.js";
import { readReceiptHistoryWhenAvailable, ReceiptStore, sqliteBusy, taskReceiptStates, type ReceiptKey } from "./receipt-store.js";
import { TaskReceiptError } from "./request-error.js";
import { receiptReferenceSchema } from "./receipt-reference-schema.js";
import { observeJobSchema, observeRecordedJob } from "./observe-job.js";
import { jobHistoryStates } from "./receipt-job-history.js";
import { readAuditSummaries } from "./audit-store.js";
import { mergeAuditOverview } from "./audit-history.js";
import { DaemonRequestError, PackageRegistry, packageRevision, type StateOptions } from "./registry.js";
import {
  backupInstallation, callCapability, doctorPackage, doctorPackages, exportPackage, exposureSchema, findCapabilityOrThrow,
  fingerprintCapability, getRunningApps, hubInstallSchema, installHubTemplate, parseRequest, requirePackage,
  importToolkit, installationVerificationSchema, receiptKeySchema, receiptStateSchema, recoverToolkit, rollbackToolkit, toolkitImportSchema, toolkitRemovalSchema, toolkitUpgradeSchema, uninstallToolkit, upgradeToolkit, validateExposures, verifyInstallation, verifyPackage, verifyPackages,
} from "./runtime.js";
import { SafetyGuard } from "./safety-guard.js";
import { unpackSchema, unpackSoftware } from "./unpack.js";

export type ControlToolMode = "hybrid" | "router" | "flat";

export interface ControlMcpOptions extends StateOptions {
  auditDbPath?: string;
  /** Retain the audit of new capability calls on a writable server. */
  persistLocalAudit?: boolean;
  cliLaunch?: ClientConfigOptions["cliLaunch"];
  driverContext?: Pick<DriverExecutionContext, "axProbeBinaryPath" | "visionOcrBinaryPath" | "cwd" | "timeoutMs">;
  /** Allow destructive capabilities to execute directly without per-call approveDestructive. Default: false. */
  allowDestructive?: boolean;
  /** Also dynamically expose MCP-enabled converted packages' tools alongside ec_* control tools. Default: true. */
  exposeConvertedTools?: boolean;
  /** Tool exposure strategy: 'hybrid' (auto-collapse above maxFlatTools), 'router' (search+call only), or 'flat'. Default: 'hybrid'. */
  toolMode?: ControlToolMode;
  /** Maximum dynamic tools advertised in 'hybrid' mode before non-pinned packages collapse into ec_search_capabilities. Default: 64. */
  maxFlatTools?: number;
  /** Disallow mutating and destructive tool invocations. Default: false. */
  readOnly?: boolean;
  /** Existing registry to share (e.g. when embedded in EverythingConnectDaemon). */
  registry?: PackageRegistry;
  /** Existing durable ReceiptStore to share. */
  receiptStore?: ReceiptStore;
}

const serverInfo = { name: "everything-connect-control", version: manifest.version };
const textBlock = (text: string) => ({ type: "text" as const, text });
const jsonResult = (value: unknown): CallToolResult => ({ content: [textBlock(JSON.stringify(value, null, 2))] });
const toolError = (message: string): CallToolResult => ({ isError: true, content: [textBlock(message)] });

const readOnlyAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const mutatingAnn = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const destructiveAnn = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const independentCatalogReads = new Set(["ec_get_receipt", "ec_list_jobs", "ec_observe_job", "ec_get_call_audit", "ec_recover_task_receipt", "ec_recover_toolkit", "ec_import_toolkit", "ec_list_toolkit_installations", "ec_uninstall_toolkit", "ec_upgrade_toolkit", "ec_rollback_toolkit", "ec_toolkit_rollback_point", "ec_verify_toolkit_installation", "ec_backup_toolkit_installation", "ec_get_installation_repair"]);

const nonEmptyPath = z.string().min(1).max(4096).refine(v => v.trim().length > 0 && !v.includes("\0"), "Invalid path");

const listAppsInput = z.strictObject({
  includeInstalled: z.boolean().optional(),
});

const deconstructInput = z.strictObject({
  appPath: nonEmptyPath,
  pid: z.number().int().min(1).max(2 ** 31 - 1).optional(),
  cdpPort: z.number().int().min(1).max(65535).optional(),
  sqlitePaths: z.array(nonEmptyPath).max(16).optional(),
  plistPaths: z.array(nonEmptyPath).max(16).optional(),
  maxJsFiles: z.number().int().min(1).max(1000).optional(),
  maxJsBytes: z.number().int().min(1).max(8 * 1024 * 1024).optional(),
  includeZeroArgBridgeMethods: z.boolean().optional(),
  includeDirectIpcCapabilities: z.boolean().optional(),
  includeGenericAxTools: z.boolean().optional(),
  registerDraft: z.boolean().optional(),
  replace: z.boolean().optional(),
});

const inspectAsarInput = z.strictObject({
  target: nonEmptyPath,
  action: z.enum(["list", "read", "unpack"]),
  file: nonEmptyPath.optional(),
  filter: z.string().max(256).optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  maxBytes: z.number().int().min(1).max(2 * 1024 * 1024).optional(),
  outDir: nonEmptyPath.optional(),
  maxFiles: z.number().int().min(1).max(2000).optional(),
  maxTotalBytes: z.number().int().min(1).max(128 * 1024 * 1024).optional(),
  overwrite: z.boolean().optional(),
});

const dumpAxInput = z.strictObject({
  bundleId: nonEmptyPath,
  maxDepth: z.number().int().min(0).max(20).optional(),
  maxNodes: z.number().int().min(1).max(1500).optional(),
});

const packageIdInput = z.strictObject({ packageId: z.string().min(1).max(128) });
const expectedRevision = z.string().regex(/^[a-f0-9]{64}$/).optional();
const guardedPackageInput = packageIdInput.extend({ expectedRevision });
const getPackageInput = packageIdInput.extend({ includeRevision: z.boolean().optional() });
const revisionProperty = { type: "string", pattern: "^[a-f0-9]{64}$", description: "Apply only to this exact package revision, returned by ec_get_package with includeRevision." };
const optionalPackageIdInput = z.strictObject({ packageId: z.string().min(1).max(128).optional() });
const listPackagesInput = z.strictObject({ refresh: z.boolean().optional(), sync: z.boolean().optional(), since: z.string().regex(/^[a-f0-9]{64}$/).optional() });

const registerPackageInput = z.strictObject({
  ir: z.union([z.string().min(1), z.record(z.string(), z.unknown())]),
  replace: z.boolean().optional(),
  expectedRevision,
});

const toggleProtocolsInput = z.strictObject({
  expectedRevision,
  packageId: z.string().min(1).max(128),
  cli: z.boolean().optional(),
  mcp: z.boolean().optional(),
  acp: z.boolean().optional(),
  openapi: z.boolean().optional(),
});

const verifyInput = z.strictObject({
  packageId: z.string().min(1).max(128).optional(),
  liveReadOnly: z.boolean().optional(),
});

const exportInput = z.strictObject({
  packageId: z.string().min(1).max(128),
  outDir: nonEmptyPath,
  target: z.enum(["cli", "mcp", "acp", "openapi", "all"]).optional(),
});

const generateToolkitInput = z.strictObject({
  packageId: z.string().min(1).max(128).optional(),
  target: nonEmptyPath.optional(),
  outDir: nonEmptyPath,
  exportTarget: z.enum(["cli", "mcp", "acp", "openapi", "all"]).optional(),
  register: z.boolean().optional(),
}).refine(v => Boolean(v.packageId || v.target), "Provide either packageId or target");

const searchCapabilitiesInput = z.strictObject({
  query: z.string().max(512).optional(),
  packageId: z.string().min(1).max(128).optional(),
  driver: z.string().min(1).max(64).optional(),
  safetyLevel: z.enum(["read-only", "mutating", "destructive"]).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const receiptQueryInput = z.strictObject({
  receiptId: z.string().min(1).max(128).optional(),
  reference: receiptReferenceSchema.optional(),
  availableJobs: z.boolean().optional(),
  includeResult: z.boolean().optional(),
  byKey: receiptKeySchema.optional(),
  waitMs: z.number().int().min(1).max(2_147_483_647).optional(),
  state: receiptStateSchema.optional(),
  limit: z.number().int().min(1).max(200).optional(),
}).refine(q => !q.availableJobs || !!(q.receiptId || q.byKey || q.reference), "availableJobs requires a receipt selector")
  .refine(q => !q.includeResult || !!(q.receiptId || q.byKey || q.reference), "includeResult requires a receipt selector")
  .refine(q => !q.reference || !(q.receiptId || q.byKey || q.state || q.limit !== undefined), "Use the reference as the only selector")
  .refine(q => !q.byKey || !(q.receiptId || q.state || q.limit !== undefined), "Use byKey as the only selector")
  .refine(q => q.waitMs === undefined || (!!(q.receiptId || q.byKey || q.reference) && !q.state && q.limit === undefined), "Waiting requires one receipt selector");
const receiptReferenceInput = z.toJSONSchema(receiptReferenceSchema);

const callCapInput = z.strictObject({
  packageId: z.string().min(1).max(128),
  capabilityId: z.string().min(1).max(256),
  args: z.record(z.string(), z.unknown()).optional(),
  dryRun: z.boolean().optional(),
  approveDestructive: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(256).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
  forceRetryUnknown: z.boolean().optional(),
  retryOf: z.string().min(1).max(128).optional(),
  joinWaitMs: z.number().int().min(1).max(2_147_483_647).optional(),
  retainResult: z.boolean().optional(),
});

const controlTools: Tool[] = [
  {
    name: "ec_list_apps",
    title: "List running and installed macOS applications",
    description: "Discover running GUI apps (PID, bundleId, bundlePath), macOS Accessibility permission status, and installed .app bundles so you can pick targets to convert or control.",
    inputSchema: {
      type: "object",
      properties: {
        includeInstalled: { type: "boolean", description: "Also scan /Applications and /System/Applications (default true on macOS)." },
      },
      additionalProperties: false,
    },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_convert_software",
    title: "Convert any software, archive, or protocol spec into ConnectIR",
    description: "Auto-detect and convert any macOS .app or app name, archive (.zip/.tar.gz/.pkg/.dmg), Electron .asar/dir, project directory, CLI binary, OpenAPI/Swagger, GraphQL, Protobuf, AsyncAPI/OpenRPC, MCP config, HAR, Postman, cURL, SQLite, or Plist into an executable ConnectIR package.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "App name, .app, .zip/.tgz/.pkg/.dmg, .asar, project dir, CLI binary, OpenAPI/GraphQL/Proto/AsyncAPI/MCP-config path or URL, .sqlite, or .plist." },
        id: { type: "string", description: "Optional custom package ID." },
        name: { type: "string", description: "Optional display name." },
        baseUrl: { type: "string", description: "Optional base URL override for HTTP/GraphQL/Protobuf/AsyncAPI specs." },
        cdpPort: { type: "integer", minimum: 1, maximum: 65535, description: "Optional local Electron/Chromium CDP debugging port." },
        pid: { type: "integer", minimum: 1, description: "Optional running process PID." },
        sqlitePaths: { type: "array", items: { type: "string" }, description: "Optional SQLite DB paths to attach." },
        plistPaths: { type: "array", items: { type: "string" }, description: "Optional Plist file paths to attach." },
        exposeProtocols: {
          type: "object",
          properties: { cli: { type: "boolean" }, mcp: { type: "boolean" }, acp: { type: "boolean" }, openapi: { type: "boolean" } },
          additionalProperties: false,
          description: "Protocols to expose immediately (defaults to all 4 enabled).",
        },
        inferSafety: { type: "boolean", description: "Infer read-only vs mutating vs destructive safety levels (default true)." },
        verify: { type: "boolean", description: "Run deterministic contract dry-run verification (default true)." },
        verifyNative: { type: "boolean", description: "Run live read-only OS native control verification against the running app." },
        launchIfNeeded: { type: "boolean", description: "Launch the macOS .app automatically if not running to extract live menus and UI controls." },
        attachCdp: { type: "boolean", description: "If Electron .app is launched, pass --remote-debugging-port on loopback for live JS bridge discovery." },
        profile: { type: "string", enum: ["all", "native-ui", "menu-commands", "data-read", "automation", "cli-only"] },
        goal: { type: "string", description: "Deterministic requirement/goal instruction (CN or EN) to rank capabilities and compile a native multi-step workflow without AI." },
        exportOutDir: { type: "string", description: "Optional directory to export zero-install standalone toolkit artifacts immediately." },
        exportTarget: { type: "string", enum: ["cli", "mcp", "acp", "openapi", "all"] },
        register: { type: "boolean", description: "Register the converted package in EverythingConnect (default true)." },
        replace: { type: "boolean", description: "Overwrite an existing package with the same ID (default true)." },
      },
      required: ["target"],
      additionalProperties: false,
    },
    annotations: mutatingAnn,
  },
  {
    name: "ec_unpack_software",
    title: "Unpack software and emit full workspace + zero-install toolkit",
    description: "Unpack any .app, archive (.zip/.tgz/.pkg/.dmg), Electron .asar, or protocol target into a directory containing ConnectIR JSON/YAML, TOOLS.md, SKILL.md, OpenAPI, LLM Function Schemas, extracted ASAR sources, and a verified zero-install runnable bundle.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        outDir: { type: "string" },
        id: { type: "string" },
        name: { type: "string" },
        profile: { type: "string", enum: ["all", "native-ui", "menu-commands", "data-read", "automation", "cli-only"] },
        goal: { type: "string" },
        launchIfNeeded: { type: "boolean" },
        attachCdp: { type: "boolean" },
        extractAsar: { type: "boolean" },
        exportStandalone: { type: "boolean" },
        exportTarget: { type: "string", enum: ["cli", "mcp", "acp", "openapi", "all"] },
        register: { type: "boolean" },
      },
      required: ["target", "outDir"],
      additionalProperties: false,
    },
    annotations: mutatingAnn,
  },
  {
    name: "ec_generate_toolkit",
    title: "Generate zero-install protocol tool scripts and AI manuals",
    description: "Generate a verified zero-install protocol script bundle (scripts/invoke.{sh,py,mjs}, bin/cli.mjs, src/{mcp-server,acp-agent,openapi-server}.mjs, TOOLS.md, SKILL.md, schemas/tools.{openai,anthropic,gemini}.json, package-integrity.json) for a registered packageId or raw target.",
    inputSchema: {
      type: "object",
      properties: {
        packageId: { type: "string", description: "Existing registered package ID." },
        target: { type: "string", description: "Or a raw target path/URL/app name to convert and export directly." },
        outDir: { type: "string", description: "New or empty output directory for the generated toolkit." },
        exportTarget: { type: "string", enum: ["cli", "mcp", "acp", "openapi", "all"], description: "Default: 'all'." },
        register: { type: "boolean", description: "When target is provided, whether to also register the package (default true)." },
      },
      required: ["outDir"],
      additionalProperties: false,
    },
    annotations: mutatingAnn,
  },
  {
    name: "ec_search_capabilities",
    title: "Search capabilities across all registered packages (Smart Router)",
    description: "Search across all converted apps and packages by keyword/intent (CN or EN), driver type, or safetyLevel without flooding context. Returns top matching capabilities with full inputSchemas and ready-to-run ec_call_capability payloads.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural-language or keyword query (e.g. 'read window', 'notes search', 'graphql user', 'ocr click')." },
        packageId: { type: "string", description: "Optional filter to a single package." },
        driver: { type: "string", description: "Optional driver filter (e.g. 'os-ax', 'http', 'exec', 'jsonl', 'pty', 'sqlite')." },
        safetyLevel: { type: "string", enum: ["read-only", "mutating", "destructive"] },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max matches (default 20)." },
      },
      additionalProperties: false,
    },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_list_jobs",
    title: "Find recorded remote jobs",
    description: "Search locally retained job metadata across receipts, even when only a service handle is known. Open includes accepted, pending and unavailable. Use the returned receiptId and monitorId with ec_observe_job.",
    inputSchema: { type: "object", properties: {
      state: { type: "string", enum: [...jobHistoryStates] }, packageId: { type: "string", description: "Package owning the job step" },
      recordedHandles: { type: "boolean", description: "List retained service identifiers, including older receipts. Use receiptId to inspect the original call." },
      capabilityId: { type: "string", description: "Capability owning the job step" }, handle: { type: "string", description: "Exact service job identifier as text" },
      limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string", description: "Continue with the same filters" },
    }, additionalProperties: false }, annotations: readOnlyAnn,
  },
  {
    name: "ec_observe_job",
    title: "Observe a previously accepted job",
    description: "Read job evidence or check the same verified GET monitor for one receipt. Combine recordedOnly and waitMs to wait for a locally recorded outcome. Set includeOutput to request its result, and save to retain a live observation.",
    inputSchema: { type: "object", properties: { receiptId: { type: "string" }, monitorId: { type: "string" }, recordedOnly: { type: "boolean" },
      until: { type: "string", enum: ["accepted", "outcome"], description: "Use accepted to return the verified monitor ID as soon as it is recorded, without a service request." },
      refresh: { type: "boolean" }, save: { type: "boolean" }, includeOutput: { type: "boolean" }, waitMs: { type: "integer", minimum: 1, maximum: 2147483647 },
      context: { type: "object", properties: { args: { type: "object" }, statusUrl: { type: "string" } }, additionalProperties: false } },
      required: ["receiptId"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "ec_get_call_audit",
    title: "Read call audit metadata",
    description: "Look up retained call metadata by a known audit or task receipt ID. Returns identifiers, status, protocol, timing and evidence count.",
    inputSchema: { type: "object", properties: { auditId: { type: "string" }, receiptId: { type: "string" } },
      anyOf: [{ required: ["auditId"] }, { required: ["receiptId"] }], additionalProperties: false },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_recover_task_receipt",
    title: "Recover a task receipt",
    description: "Settle one task receipt in the primary database using its writer's recorded outcome. Returns its stored state and job references.",
    inputSchema: { type: "object", properties: { receiptId: { type: "string" }, reference: receiptReferenceInput },
      oneOf: [{ required: ["receiptId"] }, { required: ["reference"] }], additionalProperties: false },
    annotations: mutatingAnn,
  },
  {
    name: "ec_get_receipt",
    title: "Inspect durable Task Receipt execution state",
    description: "Look up a task receipt by ID or scoped idempotency key, or list recent receipts to inspect interrupted calls.",
    inputSchema: {
      type: "object",
      properties: {
        receiptId: { type: "string", description: "Specific receipt ID returned by ec_call_capability. Omit to list recent receipts." },
        reference: receiptReferenceInput,
        availableJobs: { type: "boolean", description: "Return independently readable job records and identify damaged entries in jobEvidenceIssues." },
        includeResult: { type: "boolean", description: "Read the retained result of this exact receipt. The operation is not repeated." },
        byKey: { type: "object", description: "Look up the current receipt for a call-once key.",
          properties: { packageId: { type: "string" }, capabilityId: { type: "string" }, idempotencyKey: { type: "string" } },
          required: ["packageId", "capabilityId", "idempotencyKey"], additionalProperties: false },
        waitMs: { type: "integer", minimum: 1, maximum: 2147483647, description: "Wait up to this many milliseconds for the selected receipt to reach a terminal state." },
        state: { type: "string", enum: [...taskReceiptStates], description: "When listing, return only receipts in this state." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max recent receipts when receiptId is omitted (default 20)." },
      },
      additionalProperties: false,
    },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_deconstruct_app",
    title: "Deep 4-layer unpack and deconstruct of a local app",
    description: "Run L1 (Info.plist/URL schemes/SDEF/AppIntents/embedded CLI/listening ports), L2 (Electron ASAR/IPC/contextBridge/CDP), L3 (live macOS AX & Vision OCR UI controls), and L4 (Mach-O/entitlements/SQLite/Plist) probes.",
    inputSchema: {
      type: "object",
      properties: {
        appPath: { type: "string", description: "Absolute or relative path to a .app bundle, .asar archive, unpacked Electron directory, or Mach-O binary." },
        pid: { type: "integer", minimum: 1 },
        cdpPort: { type: "integer", minimum: 1, maximum: 65535 },
        sqlitePaths: { type: "array", items: { type: "string" } },
        plistPaths: { type: "array", items: { type: "string" } },
        maxJsFiles: { type: "integer", minimum: 1, maximum: 1000 },
        maxJsBytes: { type: "integer", minimum: 1, maximum: 8388608 },
        includeZeroArgBridgeMethods: { type: "boolean" },
        includeDirectIpcCapabilities: { type: "boolean" },
        includeGenericAxTools: { type: "boolean" },
        registerDraft: { type: "boolean" },
        replace: { type: "boolean" },
      },
      required: ["appPath"],
      additionalProperties: false,
    },
    annotations: mutatingAnn,
  },
  {
    name: "ec_inspect_asar",
    title: "List, read, or safely unpack Electron ASAR archives",
    description: "Inspect or unpack an Electron .asar archive (or pass a .app bundle to auto-locate Contents/Resources/*.asar). Supports paginated listing, bounded file reads, and symlink-safe extraction to disk.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Path to an .asar archive or Electron .app bundle." },
        action: { type: "string", enum: ["list", "read", "unpack"] },
        file: { type: "string", description: "Archive member path (required for action='read')." },
        filter: { type: "string", description: "Case-insensitive substring filter for 'list' or 'unpack'." },
        offset: { type: "integer", minimum: 0, description: "Pagination offset for action='list'." },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Page size for action='list' (default 100)." },
        maxBytes: { type: "integer", minimum: 1, maximum: 2097152, description: "Max bytes for action='read' (default 262144)." },
        outDir: { type: "string", description: "Output directory for action='unpack'." },
        maxFiles: { type: "integer", minimum: 1, maximum: 2000, description: "Max files for action='unpack' (default 200)." },
        maxTotalBytes: { type: "integer", minimum: 1, maximum: 134217728, description: "Max total bytes for action='unpack'." },
        overwrite: { type: "boolean", description: "Allow overwriting existing files during unpack (default false)." },
      },
      required: ["target", "action"],
      additionalProperties: false,
    },
    annotations: mutatingAnn,
  },
  {
    name: "ec_dump_ax_tree",
    title: "Dump live macOS Accessibility UI tree",
    description: "Inspect the live semantic Accessibility control hierarchy and selectorPaths of a running macOS app (secure password fields are always excluded).",
    inputSchema: {
      type: "object",
      properties: {
        bundleId: { type: "string", description: "macOS bundle identifier (e.g. 'com.apple.Notes')." },
        maxDepth: { type: "integer", minimum: 0, maximum: 20, description: "Traversal depth (default 6)." },
        maxNodes: { type: "integer", minimum: 1, maximum: 1500, description: "Max nodes returned (default 500)." },
      },
      required: ["bundleId"],
      additionalProperties: false,
    },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_list_packages",
    title: "List registered EverythingConnect packages",
    description: "List all converted and registered packages, their enabled protocols, capability summaries, and any quarantined package files.",
    inputSchema: { type: "object", properties: {
      sync: { type: "boolean", description: "Return a versioned catalog snapshot with full package definitions." },
      since: { type: "string", pattern: "^[a-f0-9]{64}$", description: "Catalog revision to synchronize. The reply is unchanged, delta, or full." },
      refresh: { type: "boolean", description: "Read and validate every package file again before listing." },
    }, additionalProperties: false },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_get_package",
    title: "Get full ConnectIR package definition",
    description: "Return the complete ConnectIR package including all capability input schemas, bindings, and discovery evidence.",
    inputSchema: {
      type: "object",
      properties: { packageId: { type: "string" }, includeRevision: { type: "boolean", description: "Return an object containing package and revision." } },
      required: ["packageId"],
      additionalProperties: false,
    },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_register_package",
    title: "Register or update a ConnectIR package",
    description: "Validate and save a ConnectIR v1.0/v2.0 package (JSON/YAML string or object) into EverythingConnect's registry.",
    inputSchema: {
      type: "object",
      properties: {
        expectedRevision: revisionProperty,
        ir: { description: "ConnectIR JSON/YAML string or object." },
        replace: { type: "boolean", description: "Replace an existing package with the same ID (default true)." },
      },
      required: ["ir"],
      additionalProperties: false,
    },
    annotations: mutatingAnn,
  },
  {
    name: "ec_toggle_protocols",
    title: "Toggle protocol exposure on a registered package",
    description: "Enable or disable CLI, MCP, ACP, and OpenAPI exposure on a registered package. Enabling MCP exposes its capabilities as live MCP tools.",
    inputSchema: {
      type: "object",
      properties: {
        expectedRevision: revisionProperty,
        packageId: { type: "string" },
        cli: { type: "boolean" },
        mcp: { type: "boolean" },
        acp: { type: "boolean" },
        openapi: { type: "boolean" },
      },
      required: ["packageId"],
      additionalProperties: false,
    },
    annotations: mutatingAnn,
  },
  {
    name: "ec_remove_package",
    title: "Remove a registered package",
    description: "Delete a package from the EverythingConnect registry.",
    inputSchema: {
      type: "object",
      properties: { packageId: { type: "string" }, expectedRevision: revisionProperty },
      required: ["packageId"],
      additionalProperties: false,
    },
    annotations: destructiveAnn,
  },
  {
    name: "ec_list_hub_templates",
    title: "List built-in ConnectHub templates",
    description: "List curated ready-to-use templates for macOS Notes, Finder, Safari, Chrome, Clipboard, Git, Obsidian, SQLite, Blender, and LibreOffice.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_install_hub_template",
    title: "Install a built-in ConnectHub template",
    description: "Materialize and register a ConnectHub template with required paths/options.",
    inputSchema: {
      type: "object",
      properties: {
        templateId: { type: "string" },
        id: { type: "string" },
        name: { type: "string" },
        cwd: { type: "string" },
        dbPath: { type: "string" },
        vaultDir: { type: "string" },
        blenderPath: { type: "string" },
        sofficePath: { type: "string" },
        exposeProtocols: {
          type: "object",
          properties: { cli: { type: "boolean" }, mcp: { type: "boolean" }, acp: { type: "boolean" }, openapi: { type: "boolean" } },
          additionalProperties: false,
        },
      },
      required: ["templateId"],
      additionalProperties: false,
    },
    annotations: mutatingAnn,
  },
  {
    name: "ec_verify_contracts",
    title: "Verify capability contracts",
    description: "Synthesize deterministic sample inputs and verify all capability contracts for one or all registered packages.",
    inputSchema: {
      type: "object",
      properties: {
        packageId: { type: "string" },
        liveReadOnly: { type: "boolean", description: "Also run eligible read-only capabilities live and validate output schemas." },
      },
      additionalProperties: false,
    },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_doctor",
    title: "Check package health and binding drift",
    description: "Inspect whether registered bindings, binaries, ASAR members, and AX/OCR probes are healthy or drifted.",
    inputSchema: {
      type: "object",
      properties: { packageId: { type: "string" } },
      additionalProperties: false,
    },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_export_package",
    title: "Export a zero-install CLI/MCP/ACP/OpenAPI standalone toolkit",
    description: "Generate a verified zero-install standalone runnable package directory (with TOOLS.md, SKILL.md, scripts/invoke.*, and schemas/*) for a converted software package.",
    inputSchema: {
      type: "object",
      properties: {
        packageId: { type: "string" },
        outDir: { type: "string" },
        target: { type: "string", enum: ["cli", "mcp", "acp", "openapi", "all"], description: "Default: 'all'." },
      },
      required: ["packageId", "outDir"],
      additionalProperties: false,
    },
    annotations: mutatingAnn,
  },
  {
    name: "ec_import_toolkit",
    title: "Import a verified toolkit",
    description: "Preview or atomically register the toolkit root and its bundled dependencies. Matching definitions are reused. A conflicting definition stops the entire import.",
    inputSchema: { type: "object", properties: {
      sourceDir: { type: "string" }, apply: { type: "boolean", description: "Commit the import. Defaults to preview." },
      expectedCatalogRevision: { type: "string", description: "beforeRevision returned by the preview." },
      expectedToolkitRevision: { type: "string", description: "toolkitRevision returned by the preview." },
    }, required: ["sourceDir"], additionalProperties: false },
    annotations: mutatingAnn,
  },
  {
    name: "ec_list_toolkit_installations",
    title: "List toolkit installations",
    description: "List local installation IDs and root packages. Set history to include removed and superseded installations.",
    inputSchema: { type: "object", properties: { history: { type: "boolean" }, limit: { type: "integer", minimum: 1, maximum: 100 },
      cursor: { type: "string", description: "nextCursor from a previous page with the same history setting." },
      installationId: { type: "string", description: "Retrieve one installation by its ID." } }, additionalProperties: false },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_upgrade_toolkit",
    title: "Upgrade a toolkit installation",
    description: "Preview changes from a verified toolkit directory. Apply the reviewed plan in one transaction or omit the directory to read a committed upgrade.",
    inputSchema: { type: "object", properties: { installationId: { type: "string" }, sourceDir: { type: "string" }, apply: { type: "boolean" },
      keepPrevious: { type: "boolean", description: "Retain the current definitions in a local rollback point. Defaults to false." },
      expectedPlanRevision: { type: "string" }, expectedToolkitRevision: { type: "string" } }, required: ["installationId"], additionalProperties: false },
    annotations: destructiveAnn,
  },
  {
    name: "ec_rollback_toolkit",
    title: "Roll back an installed toolkit",
    description: "Preview restoration of the recorded predecessor from a local rollback point, matching live definitions or the original toolkit directory.",
    inputSchema: { type: "object", properties: { installationId: { type: "string" }, sourceDir: { type: "string" },
      apply: { type: "boolean" }, keepPrevious: { type: "boolean" }, expectedPlanRevision: { type: "string" },
      expectedToolkitRevision: { type: "string" } }, required: ["installationId"], additionalProperties: false },
    annotations: destructiveAnn,
  },
  {
    name: "ec_toolkit_rollback_point",
    title: "Inspect or release a local rollback point",
    description: "Return predecessor identity and retained size. Set discard to release this installation's saved definitions.",
    inputSchema: { type: "object", properties: { installationId: { type: "string" }, discard: { type: "boolean" } },
      required: ["installationId"], additionalProperties: false },
    annotations: destructiveAnn,
  },
  {
    name: "ec_get_installation_repair",
    title: "Read a committed membership repair",
    description: "Get the latest repair receipt or look up a reviewed plan. The receipt records the changes at commit and links to the previous repair.",
    inputSchema: { type: "object", properties: { installationId: { type: "string" }, planRevision: { type: "string" } }, required: ["installationId"], additionalProperties: false },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_backup_toolkit_installation",
    title: "Save installation membership",
    description: "Save a verified membership and ownership backup in a local directory. Returns the complete file path and SHA-256.",
    inputSchema: { type: "object", properties: { installationId: { type: "string" }, outDir: { type: "string" } },
      required: ["installationId", "outDir"], additionalProperties: false },
    annotations: mutatingAnn,
  },
  {
    name: "ec_verify_toolkit_installation",
    title: "Verify installation membership",
    description: "Check recorded membership and ownership. Supply the original toolkit directory, a saved membership file, or both to preview and apply verified metadata corrections.",
    inputSchema: { type: "object", properties: { installationId: { type: "string" }, sourceDir: { type: "string", description: "Exact original toolkit directory." },
      backupFile: { type: "string", description: "Path to the saved membership JSONL file." }, repair: { type: "boolean" },
      expectedPlanRevision: { type: "string" } }, required: ["installationId"], additionalProperties: false },
    annotations: mutatingAnn,
  },
  {
    name: "ec_uninstall_toolkit",
    title: "Withdraw a toolkit installation",
    description: "Preview the package registrations to remove or retain. Pass apply and the preview's planRevision to commit the reviewed change.",
    inputSchema: { type: "object", properties: { installationId: { type: "string" }, apply: { type: "boolean" },
      expectedPlanRevision: { type: "string" } }, required: ["installationId"], additionalProperties: false },
    annotations: destructiveAnn,
  },
  {
    name: "ec_recover_toolkit",
    title: "Recover a standalone toolkit",
    description: "Finish a staged publication or restore its verified files into a separate directory. Returns the integrity result and any cleanup warning.",
    inputSchema: { type: "object", properties: {
      sourceDir: { type: "string", description: "Interrupted or published toolkit directory." },
      outDir: { type: "string", description: "Optional separate destination. Omit for in-place recovery." },
      exact: { type: "boolean", description: "Preserve original host configuration and manifest bytes when copying." },
    }, required: ["sourceDir"], additionalProperties: false },
    annotations: mutatingAnn,
  },
  {
    name: "ec_client_configs",
    title: "Generate MCP/ACP/CLI/OpenAPI client configs",
    description: "Generate ready-to-paste client configs for Antigravity, Claude Desktop, Cursor, Zed, Codex, CLI, OpenAPI, and EverythingConnect Control MCP.",
    inputSchema: {
      type: "object",
      properties: { packageId: { type: "string" } },
      additionalProperties: false,
    },
    annotations: readOnlyAnn,
  },
  {
    name: "ec_call_capability",
    title: "Execute a converted software capability natively",
    description: "Invoke any capability of any registered package natively (AX/OCR UI clicks/menu/typing/shortcuts, AppleScript/JXA, Shortcuts/AppIntents, CLI, JSONL, PTY, Electron CDP/IPC, HTTP, WebSocket, SQLite, Plist). Supports dryRun preview, Task Receipts, and explicit destructive confirmation.",
    inputSchema: {
      type: "object",
      properties: {
        packageId: { type: "string" },
        capabilityId: { type: "string" },
        args: { type: "object", additionalProperties: true, description: "Arguments matching the capability inputSchema." },
        dryRun: { type: "boolean", description: "Preview without side effects (default false)." },
        approveDestructive: { type: "boolean", description: "Explicitly confirm a destructive capability call (default false)." },
        idempotencyKey: { type: "string", description: "Optional replay-safe idempotency key to deduplicate mutating retries." },
        retryOf: { type: "string", description: "ID of a reviewed receipt for this key. Repeating this request refers to its same successor." },
        joinWaitMs: { type: "integer", minimum: 1, maximum: 2147483647, description: "With an idempotency key, wait for an existing matching attempt. A failed or cancelled attempt requires an explicit reviewed retry." },
        retainResult: { type: "boolean", description: "Persist the eligible successful result, including for unkeyed calls. Requires writable control access." },
        forceRetryUnknown: { type: "boolean", description: "Allow the first unscoped retry of an uncertain result. For further retries use retryOf." },
      },
      required: ["packageId", "capabilityId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
];

const controlToolNames = new Set(controlTools.map(tool => tool.name));

async function listInstalledApps(): Promise<{ name: string; appPath: string }[]> {
  const found: { name: string; appPath: string }[] = [];
  const seen = new Set<string>();
  if (process.platform === "darwin") {
    for (const dir of ["/Applications", "/System/Applications"]) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.name.endsWith(".app")) continue;
        const fullPath = join(dir, entry.name);
        if (seen.has(fullPath)) continue;
        seen.add(fullPath);
        found.push({ name: entry.name.replace(/\.app$/i, ""), appPath: fullPath });
        if (found.length >= 250) return found.sort((a, b) => a.name.localeCompare(b.name));
      }
    }
    return found.sort((a, b) => a.name.localeCompare(b.name));
  }
  if (process.platform === "win32") {
    const roots = [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs") : undefined,
    ].filter((v): v is string => Boolean(v));
    for (const root of roots) {
      const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
      for (const sub of dirs.slice(0, 120)) {
        if (!sub.isDirectory()) continue;
        const subDir = join(root, sub.name);
        const files = await readdir(subDir, { withFileTypes: true }).catch(() => []);
        for (const f of files) {
          if (!f.isFile() || !/\.exe$/i.test(f.name) || /unins|setup|update|crash/i.test(f.name)) continue;
          const full = join(subDir, f.name);
          if (seen.has(full)) continue;
          seen.add(full);
          found.push({ name: f.name.replace(/\.exe$/i, ""), appPath: full });
          if (found.length >= 250) return found.sort((a, b) => a.name.localeCompare(b.name));
        }
      }
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

async function resolveAsarTarget(rawTarget: string, cwd: string): Promise<string> {
  const full = resolve(cwd, rawTarget);
  if (full.toLowerCase().endsWith(".asar")) return full;
  if (full.toLowerCase().endsWith(".app")) {
    const resDir = join(full, "Contents", "Resources");
    const entries = await readdir(resDir, { withFileTypes: true }).catch(() => []);
    const asars = entries
      .filter(e => e.isFile() && /\.asar$/i.test(e.name))
      .sort((a, b) => Number(b.name === "app.asar") - Number(a.name === "app.asar") || a.name.localeCompare(b.name));
    if (!asars.length) throw new Error("No .asar archive found inside " + basename(full) + "/Contents/Resources");
    return join(resDir, asars[0].name);
  }
  const info = await stat(full).catch(() => undefined);
  if (info?.isFile()) return full;
  throw new Error("Expected an .asar archive or Electron .app bundle: " + rawTarget);
}

const bilingualSynonyms: Record<string, string[]> = {
  点击: ["click", "press", "ax-click", "ocr-click"],
  输入: ["fill", "type", "text", "input"],
  读取: ["read", "snapshot", "get", "list", "ocr-read"],
  菜单: ["menu", "menubar"],
  窗口: ["window", "focus", "raise"],
  搜索: ["search", "find", "query"],
  删除: ["delete", "remove", "clear"],
  保存: ["save", "export", "write"],
  快捷键: ["key", "shortcut", "combo"],
};

function searchCapabilities(
  packages: readonly ConnectPackage[],
  filters: { query?: string; packageId?: string; driver?: string; safetyLevel?: SafetyLevel; limit?: number },
) {
  const rawTokens = (filters.query ?? "")
    .toLowerCase()
    .split(/[\s,;:./\\|_-]+/)
    .map(t => t.trim())
    .filter(Boolean);
  const tokens = new Set<string>(rawTokens);
  for (const tok of rawTokens) {
    for (const [cn, syns] of Object.entries(bilingualSynonyms)) {
      if (tok.includes(cn)) for (const s of syns) tokens.add(s);
    }
  }
  const scored: Array<{
    score: number;
    packageId: string;
    packageName: string;
    pinned: boolean;
    capabilityId: string;
    mcpToolName: string;
    name: string;
    description: string;
    driver: string;
    safetyLevel: SafetyLevel;
    inputSchema: unknown;
    callExample: { packageId: string; capabilityId: string; args: Record<string, unknown> };
  }> = [];

  for (const pkg of packages) {
    if (filters.packageId && pkg.id !== filters.packageId) continue;
    for (const cap of pkg.capabilities) {
      if (filters.driver && cap.binding.type !== filters.driver) continue;
      if (filters.safetyLevel && cap.safetyLevel !== filters.safetyLevel) continue;

      let score = pkg.pinned ? 2 : 1;
      if (tokens.size > 0) {
        let matched = 0;
        const idLower = cap.id.toLowerCase();
        const pkgLower = (pkg.id + " " + pkg.name).toLowerCase();
        const nameLower = cap.name.toLowerCase();
        const descLower = (cap.description ?? "").toLowerCase();
        const driverLower = cap.binding.type.toLowerCase();
        for (const tok of tokens) {
          let hit = 0;
          if (idLower === tok) hit += 8;
          else if (idLower.includes(tok)) hit += 5;
          if (pkgLower.includes(tok)) hit += 4;
          if (nameLower.includes(tok)) hit += 4;
          if (descLower.includes(tok)) hit += 2;
          if (driverLower.includes(tok)) hit += 3;
          if (hit > 0) {
            matched++;
            score += hit;
          }
        }
        if (matched === 0) continue;
      }
      const sample = synthesizeCapabilityInput(cap.inputSchema);
      scored.push({
        score,
        packageId: pkg.id,
        packageName: pkg.name,
        pinned: pkg.pinned === true,
        capabilityId: cap.id,
        mcpToolName: `${pkg.id}.${cap.id}`,
        name: cap.name,
        description: cap.description,
        driver: cap.binding.type,
        safetyLevel: cap.safetyLevel,
        inputSchema: cap.inputSchema,
        callExample: {
          packageId: pkg.id,
          capabilityId: cap.id,
          args: sample.ok ? sample.input : {},
        },
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.packageId.localeCompare(b.packageId) || a.capabilityId.localeCompare(b.capabilityId));
  return scored.slice(0, filters.limit ?? 20);
}

function convertedCatalog(packages: readonly ConnectPackage[], toolMode: ControlToolMode, maxFlatTools: number) {
  const selected = packages.filter(pkg => pkg.exposedProtocols.mcp);
  const commands = gatewayCommands(selected, "mcp", true);
  const allTools = new Map<string, { entry: GatewayCommand; tool: Tool }>();
  const resources = new Map<string, { resource: Resource; content: string }>();

  for (const [name, entry] of commands) {
    if (controlToolNames.has(name)) continue;
    const { capability } = entry;
    const inputSchema: Tool["inputSchema"] = { ...capability.inputSchema, type: "object" };
    const outputSchema: Tool["outputSchema"] = capability.outputSchema?.type === "object"
      ? { ...capability.outputSchema, type: "object" } : undefined;
    allTools.set(name, {
      entry,
      tool: {
        name, title: capability.name, description: capability.description, inputSchema, outputSchema,
        annotations: { readOnlyHint: capability.safetyLevel === "read-only", destructiveHint: capability.safetyLevel === "destructive" },
      },
    });
  }

  const visibleTools = new Map<string, { entry: GatewayCommand; tool: Tool }>();
  let routerActive = false;
  if (toolMode === "router") {
    routerActive = allTools.size > 0;
  } else if (toolMode === "flat" || allTools.size <= maxFlatTools) {
    for (const [k, v] of allTools) visibleTools.set(k, v);
  } else {
    // Smart Hybrid Router: when total converted tools > maxFlatTools, keep pinned packages flat and route the rest!
    routerActive = true;
    for (const [k, v] of allTools) {
      if (v.entry.pkg.pinned === true && visibleTools.size < maxFlatTools) {
        visibleTools.set(k, v);
      }
    }
  }

  for (const pkg of selected) {
    const base = "econnect://packages/" + pkg.id;
    const add = (key: string, title: string, mimeType: string, content: string) => {
      const uri = base + "/" + key;
      resources.set(uri, { resource: { uri, name: pkg.id + "/" + key, title: pkg.name + " " + title, mimeType }, content });
    };
    add("ir", "ConnectIR", "application/json", serializeConnectPackage(pkg));
    add("skill", "SKILL.md", "text/markdown", exportSkillMarkdown(pkg));
    add("tools", "TOOLS.md", "text/markdown", exportToolsManualMarkdown(pkg));
  }
  return {
    allTools,
    visibleTools,
    resources,
    routerActive,
    collapsedCount: allTools.size - visibleTools.size,
  };
}

async function incomingJson(req: IncomingMessage): Promise<unknown> {
  const limit = 2 * 1024 * 1024;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > limit) { req.resume(); throw new Error("MCP request exceeds 2 MiB"); }
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
}

function httpError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) { res.end(); return; }
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }));
}

export class EverythingConnectControlMcpServer {
  readonly registry: PackageRegistry;
  readonly receiptStore: ReceiptStore;
  private readonly ownsReceiptStore: boolean;
  private readonly dispatcher = new DriverDispatcher();
  private readonly guard: SafetyGuard;
  private readonly exposeConverted: boolean;
  private readonly toolMode: ControlToolMode;
  private readonly maxFlatTools: number;
  private readonly readOnly: boolean;
  private readonly servers = new Set<Server>();
  private readonly listeners = new Set<McpHttpListener>();
  private converted: ReturnType<typeof convertedCatalog>;
  private stopped = false;
  private initialized = false;
  private readonly storeLifetime = new AbortController();
  private readonly onCatalogChanged = () => this.refreshConvertedCatalog(true);
  private convertedVersion?: string;

  constructor(private readonly options: ControlMcpOptions = {}) {
    this.registry = options.registry ?? new PackageRegistry({ ...options, validateSnapshot: validateExposures });
    this.ownsReceiptStore = !options.receiptStore;
    this.receiptStore = options.receiptStore ?? new ReceiptStore();
    this.guard = new SafetyGuard({
      destructivePolicy: options.allowDestructive ? "allow" : "prompt",
      interactive: false,
      auditDbPath: options.persistLocalAudit && !options.readOnly ? this.localAuditPath : undefined,
      deferAuditOpen: true,
    });
    this.exposeConverted = options.exposeConvertedTools ?? true;
    this.toolMode = options.toolMode ?? "hybrid";
    this.maxFlatTools = options.maxFlatTools ?? 64;
    this.readOnly = options.readOnly === true;
    this.converted = convertedCatalog([], this.toolMode, this.maxFlatTools);
    this.registry.on("catalogChanged", this.onCatalogChanged);
    this.registry.on("observation", this.onCatalogChanged);
  }

  private get localAuditPath(): string { return this.options.auditDbPath ?? join(this.registry.stateDir, "audit.sqlite"); }

  private async ensureLoaded(force = false, allowUnavailable = false): Promise<void> {
    if (this.stopped) throw new Error("Control MCP server is closed");
    try { await this.registry.refresh(force); }
    catch (error) {
      if (!(allowUnavailable && this.registry.needsRefresh && error instanceof DaemonRequestError && error.status === 503)) throw error;
      if (this.stopped) throw new Error("Control MCP server is closed");
      return;
    }
    if (this.stopped) throw new Error("Control MCP server is closed");
    if (!this.initialized) {
      if (this.ownsReceiptStore && !this.readOnly) {
        // Catalog reads do not need a writer. Execution joins this same opening operation.
        void this.receiptStore.openWhenAvailable(join(this.registry.stateDir, "receipts.sqlite"), { signal: this.storeLifetime.signal }).catch(() => {});
      }
      this.initialized = true;
      this.refreshConvertedCatalog(false);
    }
  }

  private async openExecutionReceipts(signal: AbortSignal, requirePersistent = false): Promise<void> {
    if (!this.ownsReceiptStore || this.readOnly) return;
    const stop = AbortSignal.any([signal, this.storeLifetime.signal]);
    let waited = false;
    try { waited = await this.receiptStore.openWhenAvailable(join(this.registry.stateDir, "receipts.sqlite"), { signal: stop }); }
    catch (error) {
      stop.throwIfAborted();
      if (error instanceof DaemonRequestError) throw error;
      if (requirePersistent || sqliteBusy(error)) throw new DaemonRequestError(503, "Persistent task receipts unavailable: " + errorMessage(error));
    }
    if (waited) await this.registry.refresh();
    stop.throwIfAborted();
  }

  private refreshConvertedCatalog(notify: boolean): void {
    const version = this.registry.catalogVersion + ":" + this.registry.observation.state;
    if (version === this.convertedVersion) return;
    this.convertedVersion = version;
    this.converted = this.exposeConverted && !this.registry.needsRefresh
      ? convertedCatalog(this.registry.list(), this.toolMode, this.maxFlatTools)
      : convertedCatalog([], this.toolMode, this.maxFlatTools);
    if (!notify || this.stopped) return;
    for (const server of this.servers) {
      if (server.getClientVersion()) {
        void Promise.allSettled([server.sendToolListChanged(), server.sendResourceListChanged()]);
      }
    }
  }

  private context(signal?: AbortSignal, sessionPool?: DriverSessionManager): DriverExecutionContext {
    return {
      ...this.options.driverContext,
      cwd: this.options.driverContext?.cwd ?? process.cwd(),
      signal,
      ...(sessionPool ? { sessionPool } : {}),
    };
  }

  private assertWritable(action: string): void {
    if (this.readOnly) throw new Error("Control MCP server is running in read-only mode; '" + action + "' is disabled");
  }

  private overviewResource(): { resource: Resource; content: string } {
    const packages = this.registry.list();
    const available = !this.registry.needsRefresh;
    return {
      resource: {
        uri: "econnect://control/overview",
        name: "everything-connect/overview",
        title: "EverythingConnect Control Overview",
        mimeType: "application/json",
      },
      content: JSON.stringify({
        name: serverInfo.name,
        version: serverInfo.version,
        stateDir: this.registry.stateDir,
        readOnly: this.readOnly,
        allowDestructive: this.options.allowDestructive === true,
        exposeConvertedTools: this.exposeConverted,
        toolMode: this.toolMode,
        maxFlatTools: this.maxFlatTools,
        routerActive: this.converted.routerActive,
        visibleConvertedToolCount: this.converted.visibleTools.size,
        collapsedConvertedToolCount: this.converted.collapsedCount,
        registryObservation: this.registry.observation,
        packageCount: available ? packages.length : null,
        quarantinedPackages: available ? this.registry.listQuarantined() : null,
        packages: available ? packages.map(pkg => ({
          id: pkg.id, name: pkg.name, irVersion: pkg.irVersion, sourceType: pkg.sourceType, pinned: pkg.pinned === true,
          capabilities: pkg.capabilities.length, exposedProtocols: pkg.exposedProtocols,
        })) : null,
      }, null, 2),
    };
  }

  private controlPrompt(): { prompt: Prompt; guidance: string } {
    return {
      prompt: {
        name: "convert-and-control-app",
        description: "Workflow to discover, unpack, convert, search, and natively control any software using EverythingConnect.",
      },
      guidance: [
        "1. Call ec_list_apps to discover installed and running macOS applications and verify Accessibility permission.",
        "2. Call ec_convert_software (or ec_unpack_software) with any .app, archive (.zip/.tgz/.pkg/.dmg), CLI binary, OpenAPI/GraphQL/Protobuf/AsyncAPI/MCP spec, SQLite DB, or Plist. All 4 protocols (CLI/MCP/ACP/OpenAPI) are enabled automatically.",
        "3. Use ec_search_capabilities to search across hundreds of capabilities without flooding context, then invoke via ec_call_capability (or directly by <packageId>.<capabilityId>).",
        "4. For GUI apps without Accessibility trees (Flutter/Qt/CEF/Canvas), use ocr-read-window, ocr-click-text, and ocr-fill-text visual fallback capabilities.",
        "5. Generate zero-install protocol tool scripts and TOOLS.md manuals via ec_generate_toolkit, and inspect mutating call states via ec_get_receipt.",
        "Use ec_recover_toolkit to finish an interrupted publication or restore the verified toolkit into a separate directory.",
      ].join("\n"),
    };
  }

  private async handleControlTool(name: string, rawArgs: unknown, signal: AbortSignal, pool: DriverSessionManager): Promise<CallToolResult> {
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
    if (this.stopped) throw new Error("Control MCP server is closed");
    if (!independentCatalogReads.has(name)) {
      await this.ensureLoaded(name === "ec_list_packages" && parseRequest(listPackagesInput, args).refresh === true);
    }
    const ctx = this.context(signal, pool);
    const cwd = ctx.cwd ?? process.cwd();

    switch (name) {
      case "ec_list_apps": {
        const { includeInstalled = true } = parseRequest(listAppsInput, args);
        const [running, installed, utmVms] = await Promise.all([
          getRunningApps(ctx),
          includeInstalled ? listInstalledApps() : Promise.resolve([]),
          discoverLiveUtmGuests(ctx).catch(() => []),
        ]);
        return jsonResult({
          ...running,
          installedApps: installed,
          ...(utmVms.length ? { runningUtmVms: utmVms } : {}),
        });
      }
      case "ec_convert_software": {
        const req = parseRequest(convertSchema, args);
        const shouldRegister = req.register ?? true;
        if (shouldRegister) this.assertWritable("ec_convert_software(register=true)");
        const res = await convertSoftware(this.registry, {
          ...req,
          register: shouldRegister,
          replace: req.replace ?? true,
        }, ctx);
        return jsonResult({
          detectedKind: res.detectedKind,
          resolvedTarget: res.resolvedTarget,
          strategies: res.strategies,
          registered: shouldRegister,
          package: {
            id: res.package.id,
            name: res.package.name,
            version: res.package.version,
            irVersion: res.package.irVersion,
            sourceType: res.package.sourceType,
            targetApp: res.package.targetApp,
            exposedProtocols: res.package.exposedProtocols,
            capabilityCount: res.package.capabilities.length,
            capabilities: res.package.capabilities.map(cap => ({
              id: cap.id, name: cap.name, description: cap.description,
              safetyLevel: cap.safetyLevel, driver: cap.binding.type, inputSchema: cap.inputSchema,
            })),
          },
          fusion: res.fusion,
          verification: res.verification ? { status: res.verification.status, summary: res.verification.summary } : undefined,
          nativeControl: res.nativeControl,
          goalPlan: res.goalPlan ? { goal: res.goalPlan.goal, steps: res.goalPlan.steps, matchedCount: res.goalPlan.matchedCapabilityIds.length } : undefined,
          exported: res.exported,
          warnings: res.warnings,
        });
      }
      case "ec_unpack_software": {
        this.assertWritable("ec_unpack_software");
        const req = parseRequest(unpackSchema, args);
        const res = await unpackSoftware(this.registry, {
          ...req,
          outDir: resolve(cwd, req.outDir),
          cwd,
        }, ctx);
        return jsonResult({
          outDir: res.outDir,
          detectedKind: res.conversion.detectedKind,
          packageId: res.conversion.package.id,
          capabilityCount: res.conversion.package.capabilities.length,
          filesWritten: res.filesWritten,
          unpackedAsars: res.unpackedAsars.map(a => ({ archive: a.archive, count: a.extracted.length })),
          standaloneExport: res.standaloneExport,
        });
      }
      case "ec_generate_toolkit": {
        this.assertWritable("ec_generate_toolkit");
        const req = parseRequest(generateToolkitInput, args);
        const outDir = resolve(cwd, req.outDir);
        const target = req.exportTarget ?? "all";
        const exported = req.packageId
          ? await exportStandalonePackage(requirePackage(this.registry, req.packageId), { outDir, target, bundlePackages: this.registry.list(), signal })
          : (await convertSoftware(this.registry, {
            target: req.target!, register: req.register ?? true, replace: true, cwd, exportOutDir: outDir, exportTarget: target,
          }, ctx)).exported;
        if (!exported) throw new Error("Conversion did not produce a toolkit");
        return jsonResult({
          ok: true,
          packageId: exported.integrity.packageId,
          outDir: exported.outDir,
          files: exported.files,
          toolsManualPath: join(exported.outDir, "TOOLS.md"),
          skillPath: join(exported.outDir, "SKILL.md"),
          integrity: exported.integrity,
          ...(exported.cleanupWarning && { cleanupWarning: exported.cleanupWarning }),
        });
      }
      case "ec_search_capabilities": {
        const req = parseRequest(searchCapabilitiesInput, args);
        const matches = searchCapabilities(this.registry.list(), req);
        return jsonResult({
          totalPackages: this.registry.size,
          routerActive: this.converted.routerActive,
          collapsedToolCount: this.converted.collapsedCount,
          matchCount: matches.length,
          matches,
        });
      }
      case "ec_list_jobs": {
        signal?.throwIfAborted();
        const { recordedHandles, ...query } = args as Record<string, unknown>, path = join(this.registry.stateDir, "receipts.sqlite");
        if (recordedHandles !== undefined && typeof recordedHandles !== "boolean") throw new DaemonRequestError(400, "Expected a boolean recordedHandles flag");
        if (!recordedHandles) return jsonResult(this.receiptStore.pageJobs(query, path));
        if (query.state === "all") delete query.state;
        return jsonResult(this.receiptStore.pageJobHandles(query, path));
      }
      case "ec_observe_job": {
        const request = parseRequest(observeJobSchema, args);
        if (request.save) this.assertWritable(name);
        const observation = await observeRecordedJob(this.registry, this.dispatcher, this.receiptStore,
          { ...request, includeOutput: request.includeOutput ?? false }, this.context(signal, pool));
        return jsonResult(observation);
      }
      case "ec_get_call_audit": {
        const selector = parseRequest(z.strictObject({ auditId: z.string().min(1).max(128).optional(), receiptId: z.string().min(1).max(128).optional() })
          .refine(q => !!(q.auditId || q.receiptId), "Provide an audit or receipt ID"), args);
        const filter = { ...selector, limit: 20 };
        const session = this.guard.auditOverview(filter);
        const view = this.guard.auditPath === this.localAuditPath ? session :
          mergeAuditOverview(session, readAuditSummaries(this.localAuditPath, filter), filter.limit);
        return jsonResult({ entries: view.entries });
      }
      case "ec_recover_task_receipt": {
        this.assertWritable(name);
        const selection = parseRequest(z.union([z.strictObject({ receiptId: z.string().min(1).max(128) }), z.strictObject({ reference: receiptReferenceSchema })]), args);
        const expected = "reference" in selection ? selection.reference.receipt : undefined;
        const id = "receiptId" in selection ? selection.receiptId : selection.reference.receipt.id;
        return jsonResult(this.receiptStore.recoverReceipt(id, join(this.registry.stateDir, "receipts.sqlite"), expected));
      }
      case "ec_get_receipt": {
        const req = parseRequest(receiptQueryInput, args);
        const dbPath = join(this.registry.stateDir, "receipts.sqlite");
        const inspectDisk = this.ownsReceiptStore && (this.readOnly || req.includeResult || !!req.reference);
        if (this.ownsReceiptStore && !this.readOnly && !req.includeResult && !req.reference) {
          await this.receiptStore.openWhenAvailable(dbPath, { signal: AbortSignal.any([signal, this.storeLifetime.signal]) });
        }
        const expected = req.reference?.receipt, selector = expected?.id ?? req.receiptId ?? req.byKey;
        if (selector) {
          const read = async (target: string | ReceiptKey) => (expected ? this.receiptStore.get(target, req.availableJobs, req.includeResult, true, expected) :
            req.includeResult ? this.receiptStore.get(target, req.availableJobs, true, true) :
            req.availableJobs ? this.receiptStore.get(target, true) : this.receiptStore.get(target)) ?? (inspectDisk
            ? (await readReceiptHistoryWhenAvailable(dbPath, { ...(typeof target === "string" ? { receiptId: target } : { byKey: target }), availableJobs: req.availableJobs, includeResult: req.includeResult, expected, limit: 1 }, signal))[0] : undefined);
          const receipt = req.waitMs === undefined ? await read(selector) : await this.receiptStore.waitForHistory(selector, req.waitMs, signal,
            { availableJobs: req.availableJobs, includeResult: req.includeResult, expected, pathIfClosed: inspectDisk ? dbPath : undefined });
          if (!receipt) throw new Error(req.receiptId ? "Unknown receipt ID: " + req.receiptId : "Unknown receipt for this idempotency key");
          return jsonResult(receipt);
        }
        const limit = req.limit ?? 20;
        const local = this.receiptStore.list(limit, req.state);
        if (!inspectDisk) return jsonResult({ receipts: local });
        const saved = await readReceiptHistoryWhenAvailable(dbPath, { limit, state: req.state }, signal);
        const merged = new Map([...saved, ...local].map(receipt => [receipt.id, receipt]));
        return jsonResult({ receipts: [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit) });
      }
      case "ec_deconstruct_app": {
        const req = parseRequest(deconstructInput, args);
        if (req.registerDraft) this.assertWritable("ec_deconstruct_app(registerDraft=true)");
        const result = await deconstructTarget({
          appPath: resolve(cwd, req.appPath),
          pid: req.pid,
          cdpPort: req.cdpPort,
          sqlitePaths: req.sqlitePaths?.map(p => resolve(cwd, p)),
          plistPaths: req.plistPaths?.map(p => resolve(cwd, p)),
          maxJsFiles: req.maxJsFiles,
          maxJsBytes: req.maxJsBytes,
          includeZeroArgBridgeMethods: req.includeZeroArgBridgeMethods ?? true,
          includeDirectIpcCapabilities: req.includeDirectIpcCapabilities ?? true,
          includeGenericAxTools: req.includeGenericAxTools ?? true,
          axProbeBinaryPath: ctx.axProbeBinaryPath,
          timeoutMs: ctx.timeoutMs,
          signal,
        });
        if (req.registerDraft) {
          result.draftPackage = await this.registry.register(result.draftPackage, { replace: req.replace ?? true });
        }
        return jsonResult(result);
      }
      case "ec_inspect_asar": {
        const req = parseRequest(inspectAsarInput, args);
        const asarPath = await resolveAsarTarget(req.target, cwd);
        if (req.action === "list") {
          const all = await listAsarFiles(asarPath);
          const filtered = req.filter
            ? all.filter(file => file.toLowerCase().includes(req.filter!.toLowerCase()))
            : all;
          const offset = req.offset ?? 0;
          const limit = req.limit ?? 100;
          return jsonResult({
            archive: asarPath,
            files: filtered.slice(offset, offset + limit),
            total: filtered.length,
            totalInArchive: all.length,
            nextOffset: offset + limit < filtered.length ? offset + limit : null,
          });
        }
        if (req.action === "read") {
          if (!req.file) throw new Error("action='read' requires 'file'");
          const data = await readAsarFile(asarPath, req.file, req.maxBytes ?? 256 * 1024);
          try {
            return jsonResult({ archive: asarPath, file: req.file, bytes: data.byteLength, encoding: "utf8",
              content: new TextDecoder("utf-8", { fatal: true }).decode(data) });
          } catch {
            return jsonResult({ archive: asarPath, file: req.file, bytes: data.byteLength, encoding: "base64",
              content: data.toString("base64") });
          }
        }
        this.assertWritable("ec_inspect_asar(unpack)");
        if (!req.outDir) throw new Error("action='unpack' requires 'outDir'");
        const unpacked = await unpackAsarFiles(asarPath, resolve(cwd, req.outDir), {
          filter: req.filter, maxFiles: req.maxFiles, maxTotalBytes: req.maxTotalBytes, overwrite: req.overwrite,
        });
        return jsonResult(unpacked);
      }
      case "ec_dump_ax_tree": {
        const req = parseRequest(dumpAxInput, args);
        const dump = await runAxProbe<AxNode>("dump", [
          "--bundle-id", req.bundleId,
          "--max-depth", String(req.maxDepth ?? 6),
          "--max-nodes", String(req.maxNodes ?? 500),
        ], { ...ctx, timeoutMs: ctx.timeoutMs ?? 12_000 });
        if (!dump.ok) throw new Error(dump.error ?? "AX dump failed");
        return jsonResult(dump.output);
      }
      case "ec_list_packages": {
        const request = parseRequest(listPackagesInput, args);
        if (request.sync || request.since !== undefined) return jsonResult(await this.registry.syncCatalog(request.since));
        return jsonResult(this.registry.list().map(pkg => ({
          id: pkg.id, name: pkg.name, version: pkg.version, irVersion: pkg.irVersion, sourceType: pkg.sourceType,
          pinned: pkg.pinned === true,
          targetApp: pkg.targetApp, exposedProtocols: pkg.exposedProtocols,
          capabilityCount: pkg.capabilities.length,
          capabilities: pkg.capabilities.map(cap => ({
            id: cap.id, name: cap.name, safetyLevel: cap.safetyLevel, driver: cap.binding.type,
          })),
        })));
      }
      case "ec_get_package": {
        const { packageId, includeRevision } = parseRequest(getPackageInput, args);
        const pkg = requirePackage(this.registry, packageId);
        return jsonResult(includeRevision ? { package: pkg, revision: packageRevision(pkg) } : pkg);
      }
      case "ec_register_package": {
        this.assertWritable("ec_register_package");
        const { ir, replace = true, expectedRevision } = parseRequest(registerPackageInput, args);
        if (expectedRevision && !replace) throw new Error("A revision-checked update requires replacement");
        const parsed = typeof ir === "string" ? parseConnectPackage(ir) : validateConnectPackage(ir);
        const saved = expectedRevision ? await this.registry.update(parsed.id, parsed, { expectedRevision }) : await this.registry.register(parsed, { replace });
        return jsonResult({ id: saved.id, name: saved.name, revision: packageRevision(saved), irVersion: saved.irVersion, capabilityCount: saved.capabilities.length, exposedProtocols: saved.exposedProtocols });
      }
      case "ec_toggle_protocols": {
        this.assertWritable("ec_toggle_protocols");
        const { packageId, expectedRevision, ...patch } = parseRequest(toggleProtocolsInput, args);
        const exposure = parseRequest(exposureSchema, patch);
        const updated = await this.registry.setProtocolExposure(packageId, exposure, { expectedRevision });
        if (!updated) throw new Error("Unknown package: " + packageId);
        return jsonResult({ id: updated.id, revision: packageRevision(updated), exposedProtocols: updated.exposedProtocols });
      }
      case "ec_remove_package": {
        this.assertWritable("ec_remove_package");
        const { packageId, expectedRevision } = parseRequest(guardedPackageInput, args);
        const removed = await this.registry.remove(packageId, { expectedRevision });
        if (!removed) throw new Error("Unknown package: " + packageId);
        return jsonResult({ removed: true, packageId });
      }
      case "ec_list_hub_templates":
        return jsonResult(listHubTemplates());
      case "ec_install_hub_template": {
        this.assertWritable("ec_install_hub_template");
        const req = parseRequest(hubInstallSchema, args);
        const saved = await installHubTemplate(this.registry, req, ctx);
        return jsonResult({ id: saved.id, name: saved.name, capabilityCount: saved.capabilities.length, exposedProtocols: saved.exposedProtocols });
      }
      case "ec_verify_contracts": {
        const { packageId, liveReadOnly } = parseRequest(verifyInput, args);
        return jsonResult(packageId
          ? await verifyPackage(this.registry, packageId, { liveReadOnly }, ctx)
          : await verifyPackages(this.registry, { liveReadOnly }, ctx, signal));
      }
      case "ec_doctor": {
        const { packageId } = parseRequest(optionalPackageIdInput, args);
        return jsonResult(packageId
          ? await doctorPackage(this.registry, packageId, ctx)
          : await doctorPackages(this.registry, ctx, signal));
      }
      case "ec_export_package": {
        this.assertWritable("ec_export_package");
        const { packageId, outDir, target = "all" } = parseRequest(exportInput, args);
        return jsonResult(await exportPackage(this.registry, { packageId, outDir: resolve(cwd, outDir), target }, signal));
      }
      case "ec_recover_toolkit": {
        this.assertWritable("ec_recover_toolkit");
        return jsonResult(await recoverToolkit(args, signal, cwd));
      }
      case "ec_import_toolkit": {
        const request = parseRequest(toolkitImportSchema, args);
        if (request.apply) this.assertWritable(name);
        return jsonResult(await importToolkit(this.registry, request, signal, cwd));
      }
      case "ec_list_toolkit_installations": {
        const { installationId, limit, cursor, history } = parseRequest(z.strictObject({
          installationId: z.uuid().optional(), history: z.boolean().optional(), limit: z.number().int().min(1).max(100).optional(), cursor: z.string().optional(),
        }).refine(q => !q.installationId || (q.history === undefined && q.limit === undefined && q.cursor === undefined), "An installation ID selects a single receipt"), args);
        if (installationId) return jsonResult(await this.registry.getToolkitInstallation(installationId, signal));
        if (limit !== undefined || cursor !== undefined) return jsonResult(await this.registry.pageToolkitInstallations({ history, limit, cursor }, signal));
        return jsonResult(await this.registry.listToolkitInstallations(history, signal));
      }
      case "ec_uninstall_toolkit": {
        const request = parseRequest(toolkitRemovalSchema, args);
        if (request.apply) this.assertWritable(name);
        return jsonResult(await uninstallToolkit(this.registry, request, signal));
      }
      case "ec_backup_toolkit_installation": {
        this.assertWritable(name);
        return jsonResult(await backupInstallation(this.registry, args, signal, cwd));
      }
      case "ec_verify_toolkit_installation": {
        const request = parseRequest(installationVerificationSchema, args);
        if (request.repair) this.assertWritable(name);
        return jsonResult(await verifyInstallation(this.registry, request, signal, cwd));
      }
      case "ec_get_installation_repair": {
        const { installationId, planRevision } = parseRequest(z.strictObject({ installationId: z.uuid(), planRevision: z.string().regex(/^[a-f0-9]{64}$/).optional() }), args);
        return jsonResult(await this.registry.getInstallationRepair(installationId, planRevision, signal));
      }
      case "ec_upgrade_toolkit": {
        const request = parseRequest(toolkitUpgradeSchema, args);
        if (request.apply && request.sourceDir) this.assertWritable(name);
        return jsonResult(await upgradeToolkit(this.registry, request, signal, cwd));
      }
      case "ec_rollback_toolkit": {
        const request = parseRequest(toolkitUpgradeSchema, args);
        if (request.apply) this.assertWritable(name);
        return jsonResult(await rollbackToolkit(this.registry, request, signal, cwd));
      }
      case "ec_toolkit_rollback_point": {
        const { installationId, discard } = parseRequest(z.strictObject({ installationId: z.uuid(), discard: z.boolean().optional() }), args);
        if (discard) this.assertWritable(name);
        return jsonResult(discard ? await this.registry.discardRollbackPoint(installationId, signal) : await this.registry.getRollbackPoint(installationId, signal));
      }
      case "ec_client_configs": {
        const { packageId } = parseRequest(optionalPackageIdInput, args);
        return jsonResult(generateClientConfigs({
          stateDir: this.registry.stateDir,
          package: packageId ? requirePackage(this.registry, packageId) : undefined,
          cliLaunch: this.options.cliLaunch,
        }));
      }
      case "ec_call_capability": {
        const req = parseRequest(callCapInput, args);
        if (req.retainResult) this.assertWritable("ec_call_capability(retainResult=true)");
        const pkg = requirePackage(this.registry, req.packageId);
        const cap = findCapabilityOrThrow(pkg, req.capabilityId);
        if (!req.dryRun && this.readOnly && cap.safetyLevel !== "read-only") {
          throw new Error("Control MCP server is in read-only mode; cannot execute " + cap.safetyLevel + " capability '" + cap.id + "'");
        }
        if (req.idempotencyKey && this.ownsReceiptStore && this.readOnly) throw new Error("Cannot persist an idempotency key in read-only mode");
        const resolvePackage = (id: string) => this.registry.get(id);
        const expectedCapability = fingerprintCapability(cap, pkg, resolvePackage);
        await this.openExecutionReceipts(signal, req.idempotencyKey !== undefined || req.retainResult === true);
        const result = await callCapability(this.registry, this.dispatcher, this.guard, {
          packageId: req.packageId,
          capabilityId: req.capabilityId,
          args: (req.args ?? {}) as Inputs,
          dryRun: req.dryRun,
          approveDestructive: req.approveDestructive,
          idempotencyKey: req.idempotencyKey,
          forceRetryUnknown: req.forceRetryUnknown,
          retryOf: req.retryOf,
          joinWaitMs: req.joinWaitMs,
          retainResult: req.retainResult,
          protocol: "http",
          expectedCapability,
        }, ctx, this.receiptStore);
        if (!result.ok) return { isError: true, content: [textBlock(JSON.stringify(result, null, 2))],
          ...(result.receiptId && { structuredContent: { receiptId: result.receiptId, receiptState: result.receiptState, auditId: result.auditId,
            ...(result.auditSource && { auditSource: result.auditSource }) } }) };
        return jsonResult(result);
      }
      default:
        return toolError("Unknown control tool: " + name);
    }
  }

  createServer(): Server {
    if (this.stopped) throw new Error("Control MCP server is closed");
    const server = new Server(serverInfo, {
      capabilities: { tools: { listChanged: true }, resources: { listChanged: true }, prompts: { listChanged: true } },
    });
    const pool = new DriverSessionManager();

    server.setRequestHandler(ListResourcesRequestSchema, async () => {
      await this.ensureLoaded(false, true);
      return {
        resources: [this.overviewResource().resource, ...[...this.converted.resources.values()].map(entry => entry.resource)],
      };
    });

    server.setRequestHandler(ReadResourceRequestSchema, async ({ params: { uri } }) => {
      await this.ensureLoaded(false, uri === "econnect://control/overview");
      if (uri === "econnect://control/overview") {
        const overview = this.overviewResource();
        return { contents: [{ uri, mimeType: overview.resource.mimeType, text: overview.content }] };
      }
      const entry = this.converted.resources.get(uri);
      if (!entry) throw new McpError(ErrorCode.InvalidParams, "Unknown resource URI");
      return { contents: [{ uri, mimeType: entry.resource.mimeType, text: entry.content }] };
    });

    server.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: [this.controlPrompt().prompt] }));

    server.setRequestHandler(GetPromptRequestSchema, ({ params: { name } }) => {
      const p = this.controlPrompt();
      if (name !== p.prompt.name) throw new McpError(ErrorCode.InvalidParams, "Unknown prompt");
      return { description: p.prompt.description, messages: [{ role: "user", content: textBlock(p.guidance) }] };
    });

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      await this.ensureLoaded(false, true);
      return {
        tools: [...controlTools, ...[...this.converted.visibleTools.values()].map(entry => entry.tool)],
      };
    });

    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
      try {
        if (controlToolNames.has(params.name)) {
          return await this.handleControlTool(params.name, params.arguments, signal, pool);
        }
        await this.ensureLoaded();
        const dynamic = this.converted.allTools.get(params.name);
        if (!dynamic) return toolError("Unknown tool: " + params.name);
        const { pkg, capability } = dynamic.entry;
        if (this.readOnly && capability.safetyLevel !== "read-only") {
          return toolError("Control MCP server is in read-only mode; cannot execute " + capability.safetyLevel + " tool '" + params.name + "'");
        }
        const input = validateCapabilityInput(capability, params.arguments ?? {});
        signal.throwIfAborted();
        const resolvePackage = (id: string) => this.registry.get(id);
        const expectedCapability = fingerprintCapability(capability, pkg, resolvePackage);
        await this.openExecutionReceipts(signal);
        const result = await callCapability(this.registry, this.dispatcher, this.guard, {
          packageId: pkg.id,
          capabilityId: capability.id,
          args: input,
          protocol: "mcp",
          expectedCapability,
        }, this.context(signal, pkg.sessionStrategy === "daemon-pooled" ? pool : undefined), this.receiptStore);
        if (!result.ok) return { isError: true, content: [textBlock(JSON.stringify(result, null, 2))] };
        if (capability.outputSchema?.type === "object") {
          const output = capability.binding.type === "mcp-client"
            ? (result.output as { structuredContent?: unknown } | null)?.structuredContent : result.output;
          const structuredContent = validateCapabilityInput({ inputSchema: capability.outputSchema }, output);
          return { content: [textBlock(JSON.stringify(structuredContent, null, 2))], structuredContent };
        }
        return jsonResult(result);
      } catch (error) {
        if (error instanceof TaskReceiptError) return { ...toolError(error.message), structuredContent: {
          receiptId: error.receiptId, status: error.status, ...(error.receiptState && { receiptState: error.receiptState }), ...(error.auditId && { auditId: error.auditId }),
          ...(error.receiptStoreUnavailable && { receiptStoreUnavailable: true }),
        } };
        if (error instanceof DaemonRequestError && error.affectedInstallationId) return {
          ...toolError(error.message), structuredContent: { affectedInstallationId: error.affectedInstallationId },
        };
        return toolError(errorMessage(error));
      }
    });

    server.onclose = () => { this.servers.delete(server); void pool.close(); };
    this.servers.add(server);
    return server;
  }

  async connect(transport: Transport = new StdioServerTransport()): Promise<Server> {
    await this.ensureLoaded(false, true);
    const server = this.createServer();
    try { await server.connect(transport); return server; }
    catch (error) { await server.close(); throw error; }
  }

  async listen(options: McpHttpOptions = {}): Promise<McpHttpListener> {
    if (this.stopped) throw new Error("Control MCP server is closed");
    await this.ensureLoaded(false, true);
    const path = options.path ?? "/mcp", max = options.maxSessions ?? 64;
    if (!/^\/[a-z0-9_/-]*$/i.test(path) || !Number.isSafeInteger(max) || max < 1 || max > 1024) {
      throw new Error("Invalid Control MCP HTTP listener configuration");
    }
    type Session = { protocol: Server; transport: StreamableHTTPServerTransport; lastUsed: number; active: number };
    const sessions = new Map<string, Session>();
    let initializing = 0;
    let port = 0;

    const handle = async (req: IncomingMessage, res: ServerResponse) => {
      const host = "127.0.0.1:" + port;
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host)) {
        httpError(res, 403, "Untrusted Host or Origin");
        return;
      }
      if (req.url !== path) { httpError(res, 404, "MCP endpoint not found"); return; }
      if (!["POST", "GET", "DELETE"].includes(req.method ?? "")) {
        res.setHeader("allow", "GET, POST, DELETE");
        httpError(res, 405, "MCP method not supported");
        return;
      }
      let body: unknown;
      if (req.method === "POST") {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
          req.resume(); httpError(res, 415, "Expected application/json"); return;
        }
        try { body = await incomingJson(req); }
        catch (error) { httpError(res, 400, errorMessage(error)); return; }
      }
      const id = req.headers["mcp-session-id"];
      if (id !== undefined) {
        const session = typeof id === "string" ? sessions.get(id) : undefined;
        if (!session) { httpError(res, 404, "Unknown MCP session"); return; }
        session.lastUsed = Date.now();
        if (req.method === "POST") session.active++;
        try { await session.transport.handleRequest(req, res, body); }
        finally { if (req.method === "POST") session.active--; }
        return;
      }
      if (req.method !== "POST" || !isInitializeRequest(body)) {
        httpError(res, 400, "MCP initialization is required");
        return;
      }
      if (sessions.size + initializing >= max) { httpError(res, 503, "MCP session limit reached"); return; }
      initializing++;
      let newSession: Session | undefined;
      try {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID, enableJsonResponse: true,
          onsessioninitialized: sessionId => { if (newSession) sessions.set(sessionId, newSession); },
          onsessionclosed: sessionId => { sessions.delete(sessionId); },
        });
        const protocol = this.createServer();
        const priorClose = protocol.onclose;
        protocol.onclose = () => {
          priorClose?.();
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };
        newSession = { protocol, transport, lastUsed: Date.now(), active: 0 };
        await protocol.connect(transport);
        await transport.handleRequest(req, res, body);
      } finally {
        initializing--;
        if (newSession && (!newSession.transport.sessionId || res.statusCode >= 400)) await newSession.protocol.close();
      }
    };

    const node = createServer({ requestTimeout: 120_000, headersTimeout: 10_000 }, (req, res) => {
      void handle(req, res).catch(() => httpError(res, 500, "Unable to handle Control MCP request"));
    });
    await new Promise<void>((resolveListen, reject) => {
      node.once("error", reject);
      node.listen(options.port ?? 0, "127.0.0.1", () => { node.off("error", reject); resolveListen(); });
    });
    const address = node.address();
    if (!address || typeof address === "string") throw new Error("Control MCP HTTP listener has no TCP address");
    port = address.port;
    const sweep = setInterval(() => {
      for (const session of sessions.values()) if (session.active === 0 && Date.now() - session.lastUsed > 15 * 60_000) {
        void session.protocol.close().catch(() => undefined);
      }
    }, 60_000);
    sweep.unref();
    let closing: Promise<void> | undefined;
    const listener: McpHttpListener = {
      url: "http://127.0.0.1:" + port + path,
      close: () => closing ??= (async () => {
        clearInterval(sweep);
        this.listeners.delete(listener);
        const closed = new Promise<void>(resolveClose => node.close(() => resolveClose()));
        const pending = [...sessions.values()];
        sessions.clear();
        await Promise.allSettled(pending.map(session => session.protocol.close()));
        node.closeAllConnections();
        await closed;
      })(),
    };
    this.listeners.add(listener);
    return listener;
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.storeLifetime.abort(new Error("Control MCP server is closed"));
    this.registry.off("catalogChanged", this.onCatalogChanged);
    this.registry.off("observation", this.onCatalogChanged);
    await Promise.allSettled([...this.listeners].map(listener => listener.close()));
    await Promise.allSettled([...this.servers].map(server => server.close()));
    const [audit] = await Promise.allSettled([this.guard.close(), this.dispatcher.close()]);
    if (this.ownsReceiptStore) this.receiptStore.close();
    if (audit.status === "rejected") throw audit.reason;
  }
}
