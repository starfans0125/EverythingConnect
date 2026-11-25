import { validateConnectPackage, type Capability, type ConnectPackage, type Inputs, type JsonSchema } from "@everything-connect/ir";

export interface GatewayCommand { name: string; pkg: ConnectPackage; capability: Capability }
export const ACP_INPUT_SCHEMA_META = "io.everythingconnect/inputSchema";
export const ACP_SAFETY_META = "io.everythingconnect/safetyLevel";
export function gatewayCommands(packages: ConnectPackage | readonly ConnectPackage[], protocol: "mcp" | "acp" | "openapi",
  qualifyNames = false):
  Map<string, GatewayCommand> {
  const selected = (Array.isArray(packages) ? packages : [packages]).map(validateConnectPackage)
    .filter(pkg => Boolean(pkg.exposedProtocols[protocol]));
  if (new Set(selected.map(pkg => pkg.id)).size !== selected.length) throw new Error("Duplicate package ID in gateway");
  const commands = new Map<string, GatewayCommand>();
  for (const pkg of selected) for (const capability of pkg.capabilities) {
    const qualified = pkg.id + "." + capability.id;
    const name = qualifyNames || selected.length > 1 || (protocol === "acp" && ["help", "schema"].includes(capability.id)) ? qualified : capability.id;
    if (commands.has(name)) throw new Error("Duplicate gateway command: " + name);
    if (protocol === "mcp" && name.length > 128) throw new Error("MCP tool name exceeds 128 characters: " + name);
    commands.set(name, { name, pkg, capability });
  }
  return commands;
}

function isObject(value: unknown): value is Inputs {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function parseJsonObject(text: string): Inputs {
  const value: unknown = JSON.parse(text);
  if (!isObject(value)) throw new Error("Expected a JSON object");
  return value;
}
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let token = "", quote: "'" | '"' | undefined, present = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && quote !== "'") {
      if (++i === text.length) throw new Error("Unterminated backslash escape");
      token += text[i];
      present = true;
    } else if (quote) {
      if (ch === quote) quote = undefined;
      else token += ch;
    } else if (ch === "'" || ch === '"') { quote = ch; present = true; }
    else if (/\s/.test(ch)) {
      if (present) tokens.push(token);
      token = ""; present = false;
    } else { token += ch; present = true; }
  }
  if (quote) throw new Error("Unterminated quoted argument");
  if (present) tokens.push(token);
  return tokens;
}

function convert(text: string, rule: Inputs): unknown {
  if (rule.type === "string") return text;
  const types = Array.isArray(rule.type) ? rule.type : [rule.type];
  if (types.includes("integer") || types.includes("number")) {
    if (/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) {
      const value = Number(text);
      if (Number.isFinite(value) && (!types.includes("integer") || types.includes("number") || Number.isSafeInteger(value))) return value;
    }
    if (!types.includes("string")) throw new Error("Expected a numeric flag value");
  }
  if (types.includes("boolean")) {
    if (text === "true" || text === "false") return text === "true";
    if (!types.includes("string")) throw new Error("Boolean flags accept only true or false");
  }
  if (types.includes("object") || types.includes("array")) {
    try { return JSON.parse(text) as unknown; }
    catch { if (!types.includes("string")) throw new Error("Expected a JSON flag value"); }
  }
  if (types.includes("null") && text === "null") return null;
  return text;
}

export function parseFlagArguments(tokens: readonly string[], schema: JsonSchema): Inputs {
  const values = new Map<string, unknown>();
  const properties = isObject(schema.properties) ? schema.properties : {};
  const aliases = new Map<string, string>();
  for (const [name, rule] of Object.entries(properties)) {
    if (isObject(rule) && typeof rule["x-ec-flag"] === "string") aliases.set(rule["x-ec-flag"], name);
  }
  const lookup = (key: string): Inputs => Object.hasOwn(properties, key) && isObject(properties[key]) ? properties[key] as Inputs : {};
  const positional: string[] = [];
  let operandsOnly = false;
  for (let i = 0; i < tokens.length; i++) {
    const arg = tokens[i];
    if (!operandsOnly && arg === "--") { operandsOnly = true; continue; }
    const match = !operandsOnly && /^(--[A-Za-z0-9][A-Za-z0-9_.-]*|-[A-Za-z0-9])(?:=([\s\S]*))?$/.exec(arg);
    if (!match) {
      if (operandsOnly || !arg.startsWith("-") || /^-\d/.test(arg)) { positional.push(arg); continue; }
      throw new Error("Invalid flag syntax: " + arg);
    }
    const flag = match[1];
    const rawKey = flag.replace(/^-+/, "");
    const negatedKey = flag.startsWith("--no-") && !aliases.has(flag) && !Object.hasOwn(properties, rawKey)
      && Object.hasOwn(properties, rawKey.slice(3)) && isObject(properties[rawKey.slice(3)])
      && (properties[rawKey.slice(3)] as Inputs).type === "boolean" ? rawKey.slice(3) : undefined;
    const key = negatedKey ?? aliases.get(flag) ?? rawKey;
    const rule = lookup(key);
    const array = rule.type === "array";
    const valueRule = array && isObject(rule.items) ? rule.items : rule;
    const next = tokens[i + 1];
    const expectsNumber = valueRule.type === "number" || valueRule.type === "integer" ||
      (Array.isArray(valueRule.type) && (valueRule.type.includes("number") || valueRule.type.includes("integer")));
    const nextIsNegativeNum = expectsNumber && next !== undefined && /^-(?:\d+(?:\.\d+)?|\.\d+)$/.test(next);
    const nextIsFlag = !nextIsNegativeNum && (next === "--" || /^--?[A-Za-z]/.test(next ?? ""));
    let value = match[2];
    if (negatedKey && value === undefined) {
      if (values.has(key)) throw new Error("Duplicate flag: " + flag);
      values.set(key, false);
      continue;
    }
    if (value === undefined && valueRule.type === "boolean" && ["true", "false"].includes(next)) value = tokens[++i];
    else if (value === undefined && valueRule.type !== "boolean" && next !== undefined && !nextIsFlag) value = tokens[++i];
    if (!array && values.has(key)) throw new Error("Duplicate flag: " + flag);
    if (value === undefined && rule.type !== undefined && valueRule.type !== "boolean") throw new Error("Missing value for " + flag);
    const converted = value === undefined ? true : convert(value, valueRule);
    if (array) {
      const previous = (values.get(key) ?? []) as unknown[];
      previous.push(converted);
      values.set(key, previous);
    } else values.set(key, converted);
  }
  const operands = Array.isArray(schema["x-ec-operands"]) ? schema["x-ec-operands"] : [];
  for (const operand of operands) {
    if (typeof operand !== "string" || !positional.length) break;
    if (values.has(operand)) throw new Error("Duplicate positional operand: " + operand);
    const rule = lookup(operand);
    values.set(operand, rule.type === "array" ?
      positional.splice(0).map(value => convert(value, isObject(rule.items) ? rule.items : {})) :
      convert(positional.shift()!, rule));
  }
  if (positional.length) throw new Error("Unexpected positional arguments; use --key value or a JSON object");
  return Object.fromEntries(values);
}

export function commandSynopsis(command: GatewayCommand) {
  return { command: "/" + command.name, description: command.capability.description, inputSchema: command.capability.inputSchema,
    safetyLevel: command.capability.safetyLevel };
}

export function parseAcpCommand(text: string, commands: ReadonlyMap<string, GatewayCommand>):
  { kind: "info"; data: unknown } | { kind: "execute"; command: GatewayCommand; args: Inputs } {
  const prompt = text.trim();
  if (prompt === "/help") return { kind: "info", data: [...commands.values()].map(commandSynopsis) };
  if (prompt === "/schema") return { kind: "info", data: Object.fromEntries([...commands].map(([name, entry]) =>
    [name, entry.capability.inputSchema])) };
  if (prompt.startsWith("/schema ")) {
    const name = prompt.slice(8).trim().replace(/^\//, "");
    const command = commands.get(name);
    if (!command) throw new Error("Unknown command: " + name);
    return { kind: "info", data: commandSynopsis(command) };
  }
  let name: string, rest = "", raw: Inputs | undefined;
  if (prompt.startsWith("{")) {
    const request = parseJsonObject(prompt);
    if (typeof request.capability !== "string" || Object.keys(request).some(key => key !== "capability" && key !== "args") ||
      (request.args !== undefined && !isObject(request.args))) throw new Error("Expected {\"capability\":\"name\",\"args\":{}}");
    name = request.capability.replace(/^\//, "");
    raw = request.args as Inputs | undefined ?? {};
  } else {
    const match = /^\/([A-Za-z0-9_.-]+)(?:\s+([\s\S]*))?$/.exec(prompt);
    if (!match) throw new Error("Use /help, /command with arguments, or a JSON command");
    name = match[1];
    rest = match[2]?.trim() ?? "";
  }
  const command = commands.get(name);
  if (!command) throw new Error("Unknown command: " + name);
  const args = raw ?? (rest.startsWith("{") ? parseJsonObject(rest) :
    parseFlagArguments(tokenize(rest), command.capability.inputSchema));
  return { kind: "execute", command, args };
}
