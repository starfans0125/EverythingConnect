import { basename, resolve } from "node:path";
import { connectAcp, connectMcp, deadline, runFile, type AcpEndpoint, type McpEndpoint } from "@everything-connect/drivers";
import { capabilityId, emptyInput, validateConnectPackage, JsonSchemaObjectSchema,
  type Capability, type ConnectPackage, type Evidence, type JsonSchema } from "@everything-connect/ir";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { ACP_INPUT_SCHEMA_META, ACP_SAFETY_META } from "./commands.js";

export interface PackageIdentity { id?: string; name?: string; version?: string; description?: string }
export function labeledPackage(sourceType: ConnectPackage["sourceType"], identity: PackageIdentity,
  defaultName: string, capabilities: Capability[], pooled = false): ConnectPackage {
  const unique = new Set<string>();
  return validateConnectPackage({
    irVersion: "1.0", sourceType, id: identity.id ?? capabilityId(defaultName.toLowerCase()),
    name: identity.name ?? defaultName, version: identity.version ?? "0.0.0",
    description: identity.description ?? "Deterministic adapter for " + defaultName,
    sessionStrategy: pooled ? "daemon-pooled" : "stateless", exposedProtocols: { cli: true, mcp: true, acp: true },
    capabilities: capabilities.map(cap => {
      let id = cap.id;
      for (let suffix = 2; unique.has(id); suffix++) id = cap.id + "-" + suffix;
      unique.add(id);
      return { ...cap, id };
    }),
  });
}
export function protocolEvidence(source: string, locator: string, notes?: string): Evidence {
  return { layer: "L0-PROTOCOL", source, locator, confidence: 1, verifiedAt: new Date().toISOString(), notes };
}

type Option = { aliases: string[]; arg?: string; repeat?: boolean; description: string };
type Operand = { name: string; required: boolean; repeat: boolean };
type Help = { description: string; commands: { name: string; description: string }[];
  options: Option[]; operands: Operand[]; usage: string };
const ansi = /\x1B\[[0-?]*[ -/]*[@-~]/g;

function optionLine(line: string): Option | undefined {
  const [syntax, ...description] = line.trim().split(/\s{2,}|\t+/);
  if (!/^--?[A-Za-z0-9]/.test(syntax)) return;
  const aliases = [...syntax.matchAll(/(?:^|[ ,|])(--[A-Za-z0-9][A-Za-z0-9_.-]*|-[A-Za-z0-9])(?=$|[\s,|=\[])/g)]
    .map(match => match[1]);
  if (!aliases.length) return;
  const arg = /[=<\[]<?([A-Za-z][A-Za-z0-9_.-]*)(?:[>\]]|\b)|\s([A-Z][A-Z0-9_-]+)(?=\.\.\.|$)/.exec(syntax);
  return { aliases, arg: arg?.[1] ?? arg?.[2], repeat: syntax.includes("..."),
    description: description.join(" ") };
}

export function parseCliHelp(raw: string): Help {
  const lines = raw.replace(ansi, "").replace(/\r/g, "").split("\n");
  const parsed: Help = { description: "", commands: [], options: [], operands: [], usage: "" };
  let section = "", last: Option | undefined;
  for (const line of lines) {
    const usage = /^\s*usage:\s*(.*)/i.exec(line);
    if (usage) { if (!parsed.usage) parsed.usage = usage[1]; section = "usage"; continue; }
    const heading = /^([A-Za-z][A-Za-z ]+):\s*$/.exec(line);
    if (heading) { section = heading[1].toLowerCase(); last = undefined; continue; }
    const option = optionLine(line);
    if (option) { parsed.options.push(option); last = option; continue; }
    if (/^(?:available |sub)?commands$/.test(section)) {
      const cmd = /^\s+([A-Za-z0-9][A-Za-z0-9_.-]*)(?:\s+(?:[<[]\S+))*?(?:\s{2,}(.+)|\s*)$/.exec(line);
      if (cmd && cmd[1] !== "help") parsed.commands.push({ name: cmd[1], description: cmd[2] ?? "" });
    } else if (/^(arguments|positionals|positional arguments|operands)$/.test(section)) {
      const arg = /^\s+(<[^>]+>|\[[^\]]+\]|[A-Za-z][A-Za-z0-9_-]*)(\.\.\.)?(?:\s{2,}.*)?$/.exec(line);
      if (arg) parsed.operands.push({
        name: arg[1].replace(/[<>\[\]]/g, "").replace(/\.\.\.$/, ""),
        required: !arg[1].startsWith("["), repeat: Boolean(arg[2]) || arg[1].includes("..."),
      });
    } else if (last && /^\s{6,}\S/.test(line)) last.description = (last.description + " " + line.trim()).trim();
    else if (!parsed.description && line.trim() && (section === "" || section === "description")) parsed.description = line.trim();
  }
  return parsed;
}

function usageOperands(help: Help): Operand[] {
  if (help.operands.length) return help.operands;
  const usage = help.usage.replace(/\[[^\]]*--?[A-Za-z][^\]]*\]/g, "")
    .replace(/--?[A-Za-z][A-Za-z0-9_.-]*(?:[ =]+<[^>]+>)?/g, "");
  return [...usage.matchAll(/(?:^|\s)(<([A-Za-z][\w.-]*)(\.\.\.)?>|\[([A-Za-z][\w.-]*)(\.\.\.)?\])(\.\.\.)?(?=\s|$)/g)]
    .filter(m => !/^(?:options?|flags?|commands?|subcommands?)$/i.test(m[2] ?? m[4]))
    .map(m => ({ name: m[2] ?? m[4], required: !!m[2], repeat: !!(m[3] || m[5] || m[6]) }));
}

export interface CliIngestOptions extends PackageIdentity {
  discoverSubcommands?: boolean; maxSubcommands?: number; cwd?: string; timeoutMs?: number;
  signal?: AbortSignal;
}
export async function ingestCli(binary: string, options: CliIngestOptions = {}): Promise<ConnectPackage> {
  if (!binary) throw new Error("Missing CLI binary");
  const max = options.maxSubcommands ?? 40;
  if (!Number.isInteger(max) || max < 0 || max > 200) throw new Error("Invalid subcommand limit");
  const cwd = options.cwd ? resolve(options.cwd) : undefined;
  const command = binary.includes("/") ? resolve(cwd ?? process.cwd(), binary) : binary;
  const collect = async (args: string[]) => {
    const result = await runFile(command, [...args, "--help"], {
      ...options, cwd, timeoutMs: options.timeoutMs ?? 6000, maxBuffer: 512 * 1024,
      env: { ...process.env, NO_COLOR: "1", LC_ALL: "C" }, includeStderr: true,
    });
    const help = parseCliHelp(result.rawText ?? "");
    if (!help.usage && !help.options.length && !help.commands.length) throw new Error("No parseable help from " + [command, ...args].join(" ") +
      (result.error ? ": " + result.error : ""));
    return help;
  };
  const root = await collect([]);
  const build = (args: string[], help: Help, fallbackDescription = "", includeOperands = true): Capability => {
    const properties: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
    const required = new Set<string>();
    const operands: string[] = [];
    for (const option of help.options) {
      const flag = option.aliases.find(alias => alias.startsWith("--")) ?? option.aliases[0];
      if (["--help", "-h", "--version"].includes(flag)) continue;
      const id = flag.replace(/^-+/, "");
      const type = option.arg ? (/^(?:N|NUM|NUMBER|COUNT|INT|INTEGER|PORT)$/i.test(option.arg) ? "integer" : "string") : "boolean";
      const rule: JsonSchema = option.repeat && option.arg ? { type: "array", items: { type } } : { type };
      properties[id] = { ...rule, description: option.description, "x-ec-flag": flag };
      const usage = help.usage.replace(/\[[^\]]*\]/g, "");
      if (option.arg && (/^(?:required\b)|\((?:required|mandatory)\)|\[required\]/i.test(option.description) ||
        usage.split(/[\s=,]+/).includes(flag))) required.add(id);
    }
    for (const operand of includeOperands ? usageOperands(help) : []) {
      let id = capabilityId(operand.name);
      if (Object.hasOwn(properties, id)) id = "arg-" + id;
      if (Object.hasOwn(properties, id)) continue;
      operands.push(id);
      properties[id] = operand.repeat ? { type: "array", items: { type: "string" }, minItems: 1 } : { type: "string" };
      if (operand.required) required.add(id);
    }
    return {
      id: args[0] ? capabilityId(args[0]) : "run", name: [basename(binary), ...args].join(" "),
      description: help.description || fallbackDescription || help.usage, safetyLevel: "destructive",
      inputSchema: { type: "object", properties, required: [...required], additionalProperties: false, "x-ec-operands": operands },
      binding: { type: "exec", binary: command, argsTemplate: [...args, "{{...flags}}", "{{...operands}}"], cwd },
      evidence: [protocolEvidence(command, [...args, "--help"].join(" "), help.usage || undefined)],
    };
  };
  const capabilities: Capability[] = [];
  const diagnostics: string[] = [];
  if (options.discoverSubcommands !== false) {
    const commands = [...new Map(root.commands.map(cmd => [cmd.name, cmd])).values()];
    if (commands.length > max) diagnostics.push("Subcommand scan limited to " + max);
    for (const cmd of commands.slice(0, max)) {
      options.signal?.throwIfAborted();
      try { capabilities.push(build([cmd.name], await collect([cmd.name]), cmd.description)); }
      catch (error) {
        options.signal?.throwIfAborted();
        diagnostics.push(cmd.name + ": " + (error instanceof Error ? error.message : String(error)));
      }
    }
  }
  if (root.commands.length === 0 || root.options.some(option => option.arg)) {
    capabilities.unshift(build([], root, undefined, !root.commands.length));
  }
  if (!capabilities.length || diagnostics.length) capabilities.push({
    id: "help", name: basename(binary) + " help", description: "Print CLI help.", safetyLevel: "read-only",
    inputSchema: emptyInput, binding: { type: "exec", binary: command, argsTemplate: ["--help"], cwd },
    evidence: [protocolEvidence(command, "--help", diagnostics.join("; ") || undefined)],
  });
  return labeledPackage("cli", options, basename(binary), capabilities);
}

export type McpIngestConfig = McpEndpoint & PackageIdentity & { cwd?: string; timeoutMs?: number; signal?: AbortSignal };
export async function ingestMcp(config: McpIngestConfig): Promise<ConnectPackage> {
  const signal = deadline(config);
  const session = await connectMcp(config, config, signal);
  try {
    const tools: Tool[] = [], seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await session.client.listTools(cursor ? { cursor } : undefined, { signal });
      tools.push(...page.tools);
      cursor = page.nextCursor;
      if (tools.length > 5000 || (cursor && (seen.has(cursor) || seen.size >= 500))) throw new Error("MCP tool pagination limit reached");
      if (cursor) seen.add(cursor);
    } while (cursor);
    if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error("MCP server advertised duplicate tool names");
    const info = session.client.getServerVersion();
    const normalize = (schema: unknown) => {
      const json = JsonSchemaObjectSchema.parse(schema);
      return { ...json, $schema: json.$schema ?? "https://json-schema.org/draft/2020-12/schema" };
    };
    const capabilities: Capability[] = tools.map(tool => ({
      id: capabilityId(tool.name), name: tool.title ?? tool.name, description: tool.description ?? "",
      safetyLevel: tool.annotations?.readOnlyHint && tool.annotations.destructiveHint !== true ? "read-only" :
        tool.annotations?.destructiveHint === false ? "mutating" : "destructive",
      inputSchema: normalize(tool.inputSchema), outputSchema: tool.outputSchema ? normalize(tool.outputSchema) : undefined,
      binding: { type: "mcp-client", endpoint: config.endpoint, transport: config.transport,
        args: config.args, env: config.env, toolName: tool.name },
      evidence: [protocolEvidence(info?.name ?? config.endpoint, "tools/list:" + tool.name)],
    }));
    return labeledPackage("mcp", { ...config, version: config.version ?? info?.version },
      info?.name ?? (config.transport === "http" ? new URL(config.endpoint).hostname : basename(config.endpoint)), capabilities, true);
  } finally { await session.close(); }
}

export type AcpIngestConfig = AcpEndpoint & PackageIdentity & { commandWaitMs?: number; timeoutMs?: number; signal?: AbortSignal };
export async function ingestAcp(config: AcpIngestConfig): Promise<ConnectPackage> {
  const wait = config.commandWaitMs ?? 600;
  if (!Number.isSafeInteger(wait) || wait < 0 || wait > 10_000) throw new Error("Invalid ACP command observation window");
  const signal = deadline(config), session = await connectAcp(config, config, signal);
  try {
    const commands = await session.waitForCommands(wait, signal);
    const agent = session.initialization.agentInfo;
    const name = agent?.name ?? basename(config.command);
    const cmd = { type: "acp-client" as const, command: config.command, args: config.args, cwd: resolve(config.cwd ?? process.cwd()) };
    const capabilities: Capability[] = [{
      id: "run_prompt", name: "Run prompt", description: "Send text to the configured ACP agent.",
      safetyLevel: "destructive", inputSchema: { type: "object", properties: { prompt: { type: "string", minLength: 1 } },
        required: ["prompt"], additionalProperties: false },
      binding: { ...cmd, mode: "prompt" },
      evidence: [protocolEvidence(name, "initialize/session/new", "ACP v1. " + commands.length +
        " slash commands observed within " + wait + " ms; agents may advertise later.")],
    }];
    const observed = new Set<string>();
    for (const command of commands) {
      const commandName = command.name.replace(/^\//, "");
      if (!/^[A-Za-z0-9_.-]+$/.test(commandName) || observed.has(commandName)) continue;
      observed.add(commandName);
      const schema = JsonSchemaObjectSchema.safeParse(command._meta?.[ACP_INPUT_SCHEMA_META]);
      const safety = command._meta?.[ACP_SAFETY_META];
      capabilities.push({
        id: capabilityId(commandName), name: "/" + commandName, description: command.description,
        safetyLevel: safety === "read-only" || safety === "mutating" ? safety : "destructive",
        inputSchema: schema.success ? schema.data : command.input ? { type: "object", properties: {
          input: { type: "string", description: command.input.hint },
        }, additionalProperties: false } : emptyInput,
        binding: { ...cmd, mode: "slash-command", commandName },
        evidence: [protocolEvidence(name, "available_commands_update:" + commandName)],
      });
    }
    return labeledPackage("acp", { ...config, version: config.version ?? agent?.version }, name, capabilities, true);
  } finally { await session.close(); }
}
