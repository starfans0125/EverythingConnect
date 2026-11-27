import { stat } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import { connectAcp, connectMcp, deadline, runFile, type AcpEndpoint, type McpEndpoint } from "@everything-connect/drivers";
import { capabilityId, emptyInput, validateConnectPackage, JsonSchemaObjectSchema,
  type Capability, type ConnectPackage, type Evidence, type JsonSchema, type SafetyLevel } from "@everything-connect/ir";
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

type Option = { aliases: string[]; arg?: string; repeat?: boolean; enumValues?: string[]; defaultValue?: string; description: string };
type Operand = { name: string; required: boolean; repeat: boolean };
export type Help = { description: string; commands: { name: string; description: string }[];
  options: Option[]; operands: Operand[]; usage: string };
const ansi = /\x1B\[[0-?]*[ -/]*[@-~]/g;

const intMetavar = /^(?:N|NUM|NUMBER|COUNT|INT|INTEGER|PORT|LIMIT|MAX|MIN|DEPTH|LINES|JOBS|THREADS|RETRIES|PID|UID|GID|TIMEOUT|MS|SECONDS|SECS|WIDTH|HEIGHT|SIZE|OFFSET|PAGE|LEVEL)$/i;
const floatMetavar = /^(?:FLOAT|DOUBLE|RATE|RATIO|SCALE|PERCENT|WEIGHT|SCORE|THRESHOLD|QUALITY|DURATION)$/i;
const uriMetavar = /^(?:URL|URI|ENDPOINT|BASE[-_]?URL)$/i;
const readOnlyVerbs = /^(?:list|ls|get|show|status|info|version|describe|inspect|search|find|grep|diff|log|cat|view|read|print|stat|ps|check|verify|validate|help|dump|explain|blame|which|whoami|env|pwd|tree|count|ping|health|doctor|history|branches?|tags?|query|lookup)$/i;
const mutatingOrDestructiveVerbs = /\b(?:delete|del|rm|remove|destroy|drop|reset|kill|force|purge|prune|wipe|clean|clear|set|add|create|new|init|install|uninstall|update|upgrade|edit|write|push|pull|merge|rebase|commit|apply|deploy|start|stop|restart|run|exec|open|close|move|mv|copy|cp|rename|chmod|chown|login|logout|auth|publish|checkout|switch|restore|revert|stash|format|fix|patch|sync|upload|download|clone|fetch|send|post|put)\b/i;

/** Conservative deterministic classifier for CLI subcommands when opt-in safety inference is requested. */
export function inferCliSafetyLevel(commandPath: readonly string[], description: string): SafetyLevel {
  const leaf = commandPath.at(-1) ?? "";
  const joined = commandPath.join(" ");
  if (mutatingOrDestructiveVerbs.test(joined)) {
    return /\b(?:delete|del|rm|remove|destroy|drop|reset|kill|force|purge|prune|wipe|clean|clear|uninstall|format)\b/i.test(joined)
      ? "destructive" : "mutating";
  }
  if (readOnlyVerbs.test(leaf) && !/\b(?:deletes?|removes?|modifies|mutates|overwrites?|writes?|creates?|destroys?|kills?)\b/i.test(description)) {
    return "read-only";
  }
  return "destructive";
}

function extractChoices(syntax: string, description: string): string[] | undefined {
  const inline = /<([A-Za-z0-9_.-]+(?:\|[A-Za-z0-9_.-]+)+)>|\{([A-Za-z0-9_.-]+(?:,[A-Za-z0-9_.-]+)+)\}/.exec(syntax);
  if (inline) {
    const raw = inline[1] ? inline[1].split("|") : inline[2].split(",");
    const cleaned = raw.map(item => item.trim()).filter(Boolean);
    if (cleaned.length >= 2 && cleaned.length <= 32) return [...new Set(cleaned)];
  }
  const descChoices = /(?:\[possible values:|choices:|one of:|\(choices:)\s*([^\])]+?)(?:[\])]|\.|$)/i.exec(description);
  if (descChoices) {
    const cleaned = descChoices[1].split(/[,|]/).map(item => item.trim().replace(/^["'`]|["'`]$/g, ""))
      .filter(item => /^[A-Za-z0-9_.-]{1,40}$/.test(item));
    if (cleaned.length >= 2 && cleaned.length <= 32) return [...new Set(cleaned)];
  }
  return undefined;
}

function extractDefault(description: string): string | undefined {
  const match = /(?:\[default:\s*([^\]]+)\])|(?:\(default:?\s*([^)]+)\))|(?:default\s*=\s*([^\s,.;)]+))/i.exec(description);
  const raw = (match?.[1] ?? match?.[2] ?? match?.[3])?.trim().replace(/^["'`]|["'`]$/g, "");
  return raw && raw.length <= 64 ? raw : undefined;
}

function optionLine(line: string): Option | undefined {
  const trimmed = line.trim();
  if (!/^--?(?:\[no-\])?[A-Za-z0-9]/.test(trimmed)) return;
  let syntax = trimmed, description = "";
  const split = trimmed.split(/\s{2,}|\t+/);
  if (split.length > 1) {
    syntax = split[0];
    description = split.slice(1).join(" ");
  } else {
    // Handle single-space option lines such as sips/BSD/Go flags: "-g, --getProperty key"
    syntax = trimmed;
  }
  // Normalize --[no-]flag into --flag so both the positive flag and schema key are clean.
  const normalized = syntax.replace(/--\[no-\]([A-Za-z0-9][A-Za-z0-9_.-]*)/g, "--$1");
  const aliases = [...normalized.matchAll(/(?:^|[ ,|/])(--[A-Za-z0-9][A-Za-z0-9_.-]*|-[A-Za-z0-9])(?=$|[\s,|=\[<{(])/g)]
    .map(match => match[1]);
  if (!aliases.length) return;
  const arg = /[=<\[]<?([A-Za-z][A-Za-z0-9_.-]*)(?:[>\]]|\b)|\s([A-Z][A-Z0-9_-]{1,})(?=\.\.\.|$|[\s,])|\s([a-z][A-Za-z0-9_-]{1,})(?:\s+[a-z][A-Za-z0-9_-]*)?$/.exec(
    normalized.replace(/(?:^|[ ,|/])--?[A-Za-z0-9][A-Za-z0-9_.-]*/g, " ")
  );
  const argName = arg?.[1] ?? arg?.[2] ?? (split.length === 1 ? arg?.[3] : undefined);
  const repeat = normalized.includes("...") || /\b(?:multiple times|repeatable|may be repeated|can be specified more than once)\b/i.test(description);
  const enumValues = extractChoices(normalized, description);
  const defaultValue = extractDefault(description);
  return { aliases: [...new Set(aliases)], arg: argName ?? (enumValues ? "VALUE" : undefined),
    repeat, enumValues, defaultValue, description };
}

function inlineUsageOptions(usage: string): Option[] {
  const options: Option[] = [];
  const seen = new Set<string>();
  const add = (flag: string, arg?: string) => {
    if (seen.has(flag)) return;
    seen.add(flag);
    options.push({ aliases: [flag], arg, description: "" });
  };
  for (const match of usage.matchAll(/(--[A-Za-z0-9][A-Za-z0-9_.-]*)(?:\[?=\s*<([^>]+)>\]?|=\s*([A-Za-z][A-Za-z0-9_.-]*)|\s+<([^>]+)>)?/g)) {
    const flag = match[1].replace(/^--no-/, "--");
    add(match[1], match[2] ?? match[3] ?? match[4]);
    if (flag !== match[1] && !seen.has(flag)) add(flag, match[2] ?? match[3] ?? match[4]);
  }
  for (const match of usage.matchAll(/(?:^|[\s\[|(])(-[A-Za-z0-9])\s+<([^>]+)>/g)) add(match[1], match[2]);
  return options;
}

function classifyHeading(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 96) return undefined;
  const colon = /^([A-Za-z][A-Za-z0-9 /()_-]*):\s*$/.exec(trimmed);
  if (colon) {
    const label = colon[1].toLowerCase();
    if (/^(?:usages?|synopsis|syntax)$/.test(label)) return "usage";
    if (/\b(?:commands?|subcommands?)\b/.test(label)) return "commands";
    if (/\b(?:options?|flags?|functions?)\b/.test(label)) return "options";
    if (/\b(?:arguments?|positionals?|operands?)\b/.test(label)) return "arguments";
    return label;
  }
  // ALL-CAPS section headers without colons (e.g. gh CLI, man-style output).
  if (/^[A-Z][A-Z0-9 /-]{2,48}$/.test(trimmed)) {
    const label = trimmed.toLowerCase();
    if (/^(?:usages?|synopsis|syntax)$/.test(label)) return "usage";
    if (/\b(?:commands?|subcommands?)\b/.test(label)) return "commands";
    if (/\b(?:options?|flags?)\b/.test(label)) return "options";
    if (/\b(?:arguments?|positionals?|operands?)\b/.test(label)) return "arguments";
    return label;
  }
  // Git-style narrative command group headings at column 0: "start a working area (see also: ...)"
  if (!/^\s/.test(line) && /^[a-z][a-z ,-]+(?:\s+\([^)]+\))?$/.test(trimmed) && !/[.!?]$/.test(trimmed)) {
    return "git-commands";
  }
  return undefined;
}

export function parseCliHelp(raw: string): Help {
  // Strip man-page backspace overstrikes (e.g. N\bNA\bAM\bME\bE) and ANSI escape codes.
  const cleaned = raw.replace(/.\x08/g, "").replace(ansi, "").replace(/\r/g, "");
  const lines = cleaned.split("\n");
  const isManPage = /^\s*NAME\s*$/m.test(cleaned) && /^\s*SYNOPSIS\s*$/m.test(cleaned);
  const parsed: Help = { description: "", commands: [], options: [], operands: [], usage: "" };
  let section = "", last: Option | undefined;
  let inUsageBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const usage = /^\s*(?:usages?|syntax):\s*(.*)/i.exec(line);
    if (usage) {
      if (usage[1].trim()) parsed.usage = parsed.usage ? parsed.usage + " " + usage[1].trim() : usage[1].trim();
      section = "usage";
      inUsageBlock = true;
      last = undefined;
      continue;
    }
    if (/followed by one of the following:\s*$/i.test(line.trim())) {
      if (inUsageBlock && line.trim()) parsed.usage = parsed.usage ? parsed.usage + " " + line.trim() : line.trim();
      section = "commands";
      inUsageBlock = false;
      last = undefined;
      continue;
    }
    const heading = classifyHeading(line);
    if (heading) {
      if (heading === "git-commands") {
        // Only treat unindented lowercase headers as command groups outside man pages, and verify command-table shape.
        if (isManPage) continue;
        const next = lines.slice(i + 1).find(item => item.trim().length > 0) ?? "";
        if (!/^\s{2,}[a-z0-9][a-z0-9_-]*\s{2,}[A-Za-z]/.test(next) || /[;={}|$]/.test(next)) continue;
        section = "commands";
      } else section = heading;
      inUsageBlock = section === "usage";
      last = undefined;
      continue;
    }
    if (inUsageBlock) {
      if (line.trim() && (/^\s+/.test(line) || /^['"`]?[A-Za-z0-9_.-]+['"`]?\s+/.test(line))) {
        parsed.usage = parsed.usage ? parsed.usage + " " + line.trim() : line.trim();
        continue;
      }
      if (!line.trim()) {
        if (parsed.usage) inUsageBlock = false;
        continue;
      }
      inUsageBlock = false;
    }
    const option = optionLine(line);
    if (option) { parsed.options.push(option); last = option; continue; }
    if (section === "commands" || /^(?:available |sub)?commands$/.test(section)) {
      // Support "cmd  desc", "cmd:  desc" (gh CLI), "cmd <arg>  desc" (defaults), and "cmd, alias  desc".
      const cmd = /^\s+([A-Za-z0-9][A-Za-z0-9_.-]*):?(?:,\s*[A-Za-z0-9_.-]+)*(?:\s+(?:[<\[-]?\S+))*?(?:\s{2,}(.+)|\s*)$/.exec(line);
      if (cmd && !["help", "usage"].includes(cmd[1].toLowerCase()) && !cmd[1].startsWith("-") && !/[;={}|$]/.test(line)) {
        parsed.commands.push({ name: cmd[1], description: (cmd[2] ?? "").trim() });
      }
    } else if (section === "arguments" || /^(arguments|positionals|positional arguments|operands)$/.test(section)) {
      const arg = /^\s+(<[^>]+>|\[[^\]]+\]|[A-Za-z][A-Za-z0-9_-]*)(\.\.\.)?(?:\s{2,}.*)?$/.exec(line);
      if (arg) parsed.operands.push({
        name: arg[1].replace(/[<>\[\]]/g, "").replace(/\.\.\.$/, ""),
        required: !arg[1].startsWith("["), repeat: Boolean(arg[2]) || arg[1].includes("..."),
      });
    } else if (last && /^\s{6,}\S/.test(line)) last.description = (last.description + " " + line.trim()).trim();
    else if (!parsed.description && line.trim() && (section === "" || section === "description")) parsed.description = line.trim();
  }
  if (!parsed.options.length && parsed.usage) {
    parsed.options.push(...inlineUsageOptions(parsed.usage));
  }
  return parsed;
}

function usageOperands(help: Help): Operand[] {
  if (help.operands.length) return help.operands;
  const usage = help.usage.replace(/\[[^\]]*--?[A-Za-z][^\]]*\]/g, "")
    .replace(/--?[A-Za-z][A-Za-z0-9_.-]*(?:[ =]+<[^>]+>)?/g, "");
  return [...usage.matchAll(/(?:^|\s)(<([A-Za-z][\w.-]*?)(\.\.\.)?>|\[([A-Za-z][\w.-]*?)(\.\.\.)?\])(\.\.\.)?(?=\s|$)/g)]
    .map(m => ({
      name: (m[2] ?? m[4]).replace(/\.+$/, ""),
      required: !!m[2],
      repeat: !!(m[3] || m[5] || m[6] || (m[2] ?? m[4]).endsWith("...")),
    }))
    .filter(op => op.name && !/^(?:options?|flags?|commands?|subcommands?|args?|arguments?)$/i.test(op.name));
}

function coerceDefault(raw: string, type: string): string | number | boolean | undefined {
  if (type === "integer" && /^-?\d+$/.test(raw)) return Number(raw);
  if (type === "number" && /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw)) return Number(raw);
  if (type === "boolean" && (raw === "true" || raw === "false")) return raw === "true";
  return type === "string" ? raw : undefined;
}

export interface CliIngestOptions extends PackageIdentity {
  /** A local script passed as the interpreter's first argument for discovery and invocation. */
  entryFile?: string;
  discoverSubcommands?: boolean; maxSubcommands?: number; maxDepth?: number; inferSafety?: boolean;
  cwd?: string; timeoutMs?: number; signal?: AbortSignal;
}
export async function ingestCli(binary: string, options: CliIngestOptions = {}): Promise<ConnectPackage> {
  if (!binary) throw new Error("Missing CLI binary");
  const max = options.maxSubcommands ?? 40;
  if (!Number.isInteger(max) || max < 0 || max > 200) throw new Error("Invalid subcommand limit");
  const maxDepth = options.maxDepth ?? 2;
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 4) throw new Error("Invalid subcommand depth limit");
  const cwd = options.cwd ? resolve(options.cwd) : undefined;
  const command = binary.includes("/") || binary.includes(sep) ? resolve(cwd ?? process.cwd(), binary) : binary;
  const entry = options.entryFile === undefined ? undefined : resolve(cwd ?? process.cwd(), options.entryFile);
  if (entry && !(await stat(entry)).isFile()) throw new Error("Expected a regular CLI entry file: " + entry);
  const source = entry ?? command, name = basename(entry ?? binary);
  // The path is a literal even when its spelling contains ConnectIR template delimiters.
  const entryTemplate = entry ? [entry.replaceAll("{{", "\\{{").replaceAll("}}", "\\}}")] : [];
  const env = { ...process.env, NO_COLOR: "1", LC_ALL: "C", GIT_PAGER: "cat", PAGER: "cat" };

  const collect = async (args: string[]): Promise<{ help: Help; locator: string; fingerprint: string }> => {
    const probes: string[][] = [
      [...args, "--help"],
      [...args, "-h"],
      ...(args.length > 0 ? [["help", ...args]] : [["help"], ["-?"]]),
    ];
    let lastError = "";
    for (const probeArgs of probes) {
      options.signal?.throwIfAborted();
      const result = await runFile(command, entry ? [entry, ...probeArgs] : probeArgs, {
        ...options, cwd, timeoutMs: options.timeoutMs ?? 6000, maxBuffer: 512 * 1024,
        env, includeStderr: true,
      });
      const raw = result.rawText ?? "";
      const help = parseCliHelp(raw);
      if (help.usage || help.options.length || help.commands.length) {
        return { help, locator: probeArgs.join(" "), fingerprint: raw.trim().slice(0, 400) };
      }
      if (result.error) lastError = result.error;
    }
    throw new Error("No parseable help from " + [source, ...args].join(" ") + (lastError ? ": " + lastError : ""));
  };

  const root = await collect([]);
  const build = (args: string[], help: Help, locator: string, fallbackDescription = "", includeOperands = true): Capability => {
    const properties: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
    const required = new Set<string>();
    const operands: string[] = [];
    for (const option of help.options) {
      const flag = option.aliases.find(alias => alias.startsWith("--")) ?? option.aliases[0];
      if (["--help", "-h", "--version", "-V"].includes(flag)) continue;
      const id = capabilityId(flag.replace(/^-+/, ""));
      if (!id || Object.hasOwn(properties, id)) continue;
      const scalarType = option.arg
        ? (intMetavar.test(option.arg) ? "integer" : floatMetavar.test(option.arg) ? "number" : "string")
        : "boolean";
      const baseScalar: JsonSchema = {
        type: scalarType,
        ...(scalarType === "string" && option.arg && uriMetavar.test(option.arg) ? { format: "uri" } : {}),
        ...(option.enumValues ? { enum: option.enumValues.map(v => coerceDefault(v, scalarType) ?? v) } : {}),
      };
      const rule: JsonSchema = option.repeat && option.arg ? { type: "array", items: baseScalar } : baseScalar;
      const def = option.defaultValue !== undefined && !option.repeat ? coerceDefault(option.defaultValue, scalarType) : undefined;
      properties[id] = {
        ...rule,
        ...(def !== undefined && (!option.enumValues || option.enumValues.includes(option.defaultValue!)) ? { default: def } : {}),
        description: option.description,
        "x-ec-flag": flag,
      };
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
    const description = help.description || fallbackDescription || help.usage;
    return {
      id: args.length ? args.map(part => capabilityId(part)).join("-") : "run",
      name: [name, ...args].join(" "),
      description,
      safetyLevel: options.inferSafety ? inferCliSafetyLevel(args, description) : "destructive",
      inputSchema: { type: "object", properties, required: [...required], additionalProperties: false, "x-ec-operands": operands },
      binding: { type: "exec", binary: command, argsTemplate: [...entryTemplate, ...args, "{{...flags}}", "{{...operands}}"], cwd },
      evidence: [protocolEvidence(source, locator, help.usage || undefined)],
    };
  };

  const capabilities: Capability[] = [];
  const diagnostics: string[] = [];
  if (options.discoverSubcommands !== false && max > 0) {
    type Node = { args: string[]; description: string; depth: number };
    const queue: Node[] = [...new Map(root.help.commands.map(cmd => [cmd.name, cmd])).values()]
      .map(cmd => ({ args: [cmd.name], description: cmd.description, depth: 1 }));
    const seenPaths = new Set<string>(queue.map(item => item.args.join(" ")));
    const seenFingerprints = new Set<string>([root.fingerprint]);
    let probed = 0;
    while (queue.length && probed < max) {
      const node = queue.shift()!;
      probed++;
      options.signal?.throwIfAborted();
      try {
        const sub = await collect(node.args);
        if (seenFingerprints.has(sub.fingerprint)) {
          // Some tools print root help on unrecognized --help; still keep the leaf if depth 1.
          if (node.depth === 1) capabilities.push(build(node.args, { ...sub.help, commands: [] }, sub.locator, node.description));
          continue;
        }
        seenFingerprints.add(sub.fingerprint);
        const childCommands = [...new Map(sub.help.commands.map(cmd => [cmd.name, cmd])).values()]
          .filter(cmd => !node.args.includes(cmd.name));
        if (childCommands.length && node.depth < maxDepth) {
          let enqueued = 0;
          for (const child of childCommands) {
            const nextArgs = [...node.args, child.name];
            const key = nextArgs.join(" ");
            if (seenPaths.has(key)) continue;
            seenPaths.add(key);
            queue.push({ args: nextArgs, description: child.description, depth: node.depth + 1 });
            enqueued++;
          }
          if (sub.help.options.some(option => option.arg) || enqueued === 0) {
            capabilities.push(build(node.args, sub.help, sub.locator, node.description, false));
          }
        } else {
          capabilities.push(build(node.args, sub.help, sub.locator, node.description));
        }
      } catch (error) {
        options.signal?.throwIfAborted();
        diagnostics.push(node.args.join(" ") + ": " + (error instanceof Error ? error.message : String(error)));
      }
    }
    if (queue.length) diagnostics.push("Subcommand scan limited to " + max);
  }
  if (root.help.commands.length === 0 || root.help.options.some(option => option.arg)) {
    capabilities.unshift(build([], root.help, root.locator, undefined, !root.help.commands.length));
  }
  if (!capabilities.length || diagnostics.length) capabilities.push({
    id: "help", name: name + " help", description: "Print CLI help.", safetyLevel: "read-only",
    inputSchema: emptyInput, binding: { type: "exec", binary: command, argsTemplate: [...entryTemplate, root.locator.split(" ")[0] || "--help"], cwd },
    evidence: [protocolEvidence(source, root.locator, diagnostics.join("; ") || undefined)],
  });
  return labeledPackage("cli", options, name, capabilities);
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
