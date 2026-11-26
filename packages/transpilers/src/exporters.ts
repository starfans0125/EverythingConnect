import { stringify } from "yaml";
import { capabilityId, validateConnectPackage, type Capability, type ConnectPackage, type Inputs, type JsonSchema } from "@everything-connect/ir";
import { gatewayCommands, type GatewayCommand } from "./commands.js";

function inline(value: string): string { return value.replace(/[\r\n]+/g, " ").replace(/\x60/g, "'"); }
export function exportSkillMarkdown(value: ConnectPackage, options?: { usage?: readonly string[] }): string {
  const pkg = validateConnectPackage(value);
  const slug = capabilityId(pkg.id.toLowerCase()).replace(/[_.]+/g, "-").slice(0, 64);
  const frontmatter = stringify({ name: slug, description: pkg.description || "Deterministic capabilities for " + pkg.name });
  const usage = options?.usage ?? [
    ...(pkg.exposedProtocols.cli ? [
      "Use the zero-install CLI or multi-language wrapper scripts to inspect and execute capabilities:",
      "", "\x60\x60\x60sh", "node bin/cli.mjs --help", "node bin/cli.mjs <capability> --schema",
      "node bin/cli.mjs <capability> --input-json '{}' --dry-run --json",
      "./scripts/invoke.sh <capability> '{}'",
      "pwsh -File ./scripts/invoke.ps1 <capability> '{}'",
      "python3 ./scripts/invoke.py <capability> '{}'", "\x60\x60\x60", "",
    ] : []),
    ...(pkg.exposedProtocols.mcp ? ["Use \x60node src/mcp-server.mjs\x60 as a zero-install MCP stdio entry point. Discover tools with \x60tools/list\x60 and call by the listed name.", ""] : []),
    ...(pkg.exposedProtocols.acp ? ["Use \x60node src/acp-agent.mjs\x60 as a zero-install ACP stdio entry point. Send \x60/help\x60 or \x60/<capability> {...}\x60.", ""] : []),
    ...(pkg.exposedProtocols.openapi ? ["Run \x60node src/openapi-server.mjs\x60 and discover the HTTP operations at the printed OpenAPI URL.", ""] : []),
  ];
  return [
    "---", frontmatter.trimEnd(), "---", "", "# " + inline(pkg.name), "", pkg.description,
    "", "## Usage", "", ...usage,
    "Execute only trusted bindings. Dry runs do not contact the target. Review destructive capabilities before authorizing them.",
    "", "## Capabilities", "",
    ...pkg.capabilities.flatMap(cap => [
      "### " + inline(cap.name) + " (\x60" + cap.id + "\x60)", "",
      cap.description, "", "- Safety: \x60" + cap.safetyLevel + "\x60",
      "- Driver: \x60" + cap.binding.type + "\x60",
      "- Evidence: " + (cap.evidence.length ? [...new Set(cap.evidence.map(item => item.layer))].join(", ") : "none recorded"),
      "", "\x60\x60\x60json", JSON.stringify(cap.inputSchema, null, 2), "\x60\x60\x60", "",
    ]),
  ].join("\n");
}

function cleanFunctionToolParameters(schema: JsonSchema): JsonSchema {
  const clone = structuredClone(schema);
  delete clone.$schema;
  delete clone.$id;
  delete clone["x-ec-http"];
  delete clone["x-ec-operands"];
  delete clone["x-ec-sdef"];
  if (clone.properties && typeof clone.properties === "object" && !Array.isArray(clone.properties)) {
    const props = { ...(clone.properties as Record<string, JsonSchema>) };
    for (const [k, v] of Object.entries(props)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const p = { ...v };
        delete p["x-ec-flag"];
        delete p["x-ec-boolean-value"];
        props[k] = p;
      }
    }
    clone.properties = props;
  }
  return { type: "object", ...clone };
}

function toolSafeName(pkgId: string, capId: string, qualify: boolean): string {
  const raw = qualify ? `${pkgId}__${capId}` : capId;
  return raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "tool";
}

export interface OpenAiToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: JsonSchema;
  };
}

export interface AnthropicToolDefinition {
  name: string;
  description: string;
  input_schema: JsonSchema;
}

export interface GeminiToolBundle {
  functionDeclarations: Array<{
    name: string;
    description: string;
    parameters: JsonSchema;
  }>;
}

/** Export OpenAI Chat Completions / Responses Function-Calling schema definitions. */
export function exportOpenAiTools(value: ConnectPackage, options?: { qualifyNames?: boolean }): OpenAiToolDefinition[] {
  const pkg = validateConnectPackage(value);
  const used = new Set<string>();
  return pkg.capabilities.map(cap => {
    const base = toolSafeName(pkg.id, cap.id, options?.qualifyNames === true);
    let name = base;
    for (let i = 2; used.has(name); i++) name = `${base.slice(0, 58)}_${i}`;
    used.add(name);
    return {
      type: "function",
      function: {
        name,
        description: `[${cap.safetyLevel}] ${cap.description || cap.name}`,
        parameters: cleanFunctionToolParameters(cap.inputSchema),
      },
    };
  });
}

/** Export Anthropic Claude `tools` (`input_schema`) definitions. */
export function exportAnthropicTools(value: ConnectPackage, options?: { qualifyNames?: boolean }): AnthropicToolDefinition[] {
  const pkg = validateConnectPackage(value);
  const used = new Set<string>();
  return pkg.capabilities.map(cap => {
    const base = toolSafeName(pkg.id, cap.id, options?.qualifyNames === true);
    let name = base;
    for (let i = 2; used.has(name); i++) name = `${base.slice(0, 58)}_${i}`;
    used.add(name);
    return {
      name,
      description: `[${cap.safetyLevel}] ${cap.description || cap.name}`,
      input_schema: cleanFunctionToolParameters(cap.inputSchema),
    };
  });
}

/** Export Google Gemini `functionDeclarations` tool definitions. */
export function exportGeminiTools(value: ConnectPackage, options?: { qualifyNames?: boolean }): GeminiToolBundle[] {
  const pkg = validateConnectPackage(value);
  const used = new Set<string>();
  const stripUnsupportedGeminiKeywords = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(stripUnsupportedGeminiKeywords);
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (["additionalProperties", "$defs", "definitions", "$schema", "$id", "writeOnly"].includes(k) || k.startsWith("x-ec-")) continue;
      out[k] = stripUnsupportedGeminiKeywords(v);
    }
    return out;
  };
  return [{
    functionDeclarations: pkg.capabilities.map(cap => {
      const base = toolSafeName(pkg.id, cap.id, options?.qualifyNames === true);
      let name = base;
      for (let i = 2; used.has(name); i++) name = `${base.slice(0, 58)}_${i}`;
      used.add(name);
      return {
        name,
        description: `[${cap.safetyLevel}] ${cap.description || cap.name}`,
        parameters: stripUnsupportedGeminiKeywords(cleanFunctionToolParameters(cap.inputSchema)) as JsonSchema,
      };
    }),
  }];
}

function deterministicSampleForSchema(schema: JsonSchema): Inputs {
  const props = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
    ? schema.properties as Record<string, JsonSchema> : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required as string[] : []);
  const out: Inputs = {};
  for (const [key, rule] of Object.entries(props)) {
    if (!required.has(key) && Object.keys(out).length >= 3 && rule?.default === undefined) continue;
    if (!rule || typeof rule !== "object") { out[key] = "sample"; continue; }
    if (rule.default !== undefined) { out[key] = rule.default; continue; }
    if (Array.isArray(rule.enum) && rule.enum.length > 0) { out[key] = rule.enum[0]; continue; }
    const t = Array.isArray(rule.type) ? rule.type[0] : rule.type;
    if (t === "integer") out[key] = typeof rule.minimum === "number" ? Math.max(1, Math.ceil(rule.minimum)) : 1;
    else if (t === "number") out[key] = typeof rule.minimum === "number" ? Math.max(1, rule.minimum) : 1.0;
    else if (t === "boolean") out[key] = true;
    else if (t === "array") out[key] = [];
    else if (t === "object") out[key] = {};
    else if (rule.format === "uri" || rule.format === "url") out[key] = "https://example.com/sample";
    else out[key] = "sample";
  }
  return out;
}

export interface ToolsManualOptions {
  sampleSynthesizer?: (schema: JsonSchema) => Inputs | undefined;
}

/**
 * Generate comprehensive `TOOLS.md` manual for AI Agents and developers:
 * documents zero-install protocol scripts, parameter constraints, synthesized JSON payloads,
 * multi-protocol call examples (Shell, Python, Node CLI, MCP, ACP, OpenAPI cURL), and error codes.
 */
export function exportToolsManualMarkdown(value: ConnectPackage, options: ToolsManualOptions = {}): string {
  const pkg = validateConnectPackage(value);
  const escSingle = (s: string) => s.replaceAll("'", "'\"'\"'");
  const lines: string[] = [
    `# ${inline(pkg.name)} — 协议脚本调用工具与 AI 调用说明书 (TOOLS.md)`,
    "",
    pkg.description || `Deterministic multi-protocol capability toolkit for ${pkg.name}.`,
    "",
    `- **Package ID**: \`${pkg.id}\``,
    `- **ConnectIR Version**: \`${pkg.irVersion}\`  |  **Package Version**: \`${pkg.version}\`  |  **Source**: \`${pkg.sourceType}\``,
    `- **Session Strategy**: \`${pkg.sessionStrategy}\`  |  **Capabilities**: \`${pkg.capabilities.length}\``,
    `- **Enabled Protocols**: ${(["cli", "mcp", "acp", "openapi"] as const).filter(p => pkg.exposedProtocols[p]).map(p => `\`${p.toUpperCase()}\``).join(", ") || "`NONE`"}`,
    "",
    "## 1. 零安装快速调用入口（Zero-Install Protocol Runners）",
    "",
    "本工具包内置预打包运行时与跨语言调用封装，**无需执行 `npm install`** 即可在任意进程或 AI Agent 中直接调用：",
    "",
    "| 调用方式 | 适用场景 / Agent 类型 | 启动或调用命令 |",
    "| --- | --- | --- |",
    "| **POSIX Shell 调用工具** | 具备 Bash/Zsh 执行能力的任意 Agent | `./scripts/invoke.sh <capabilityId> '<jsonArgs>' [--dry-run]` |",
    "| **Windows PowerShell / CMD** | Windows 10/11 原生终端与 Agent | `powershell -ExecutionPolicy Bypass -File .\\scripts\\invoke.ps1 <capabilityId> '<jsonArgs>'` 或 `.\\scripts\\invoke.cmd ...` |",
    "| **Python 3 调用工具/SDK** | Python Agent / LangChain / 脚本集成 | `python3 ./scripts/invoke.py <capabilityId> '<jsonArgs>' [--dry-run]` |",
    "| **Node.js 调用脚本** | 终端与 Node SDK | `node ./scripts/invoke.mjs <capabilityId> '<jsonArgs>'` |",
    ...(pkg.exposedProtocols.cli ? ["| **独立 CLI** | 命令行参数与 Schema | `node ./bin/cli.mjs <capabilityId> --input-json '<jsonArgs>' --json` |"] : []),
    "| **工具包完整性自检** | 离线核验 SHA-256 清单与入口文件 | `node ./scripts/invoke.mjs --check` |",
    ...(pkg.exposedProtocols.mcp ? ["| **MCP 标准工具服务** | Antigravity / Claude / Cursor / Codex | `node ./scripts/invoke.mjs --client-config mcp` 输出当前目录的宿主配置 |"] : []),
    ...(pkg.exposedProtocols.acp ? ["| **ACP 智能体节点** | Zed / ACP 客户端与对等智能体调用 | `node ./scripts/invoke.mjs --client-config acp` 输出当前目录的宿主配置 |"] : []),
    ...(pkg.exposedProtocols.openapi ? ["| **OpenAPI 3.1 HTTP 网关** | Dify / Coze / n8n / HTTP 客户端 | `node ./src/openapi-server.mjs --port 43902`（规范见 `schemas/openapi.json`） |"] : []),
    "| **LLM 函数调用 Schema** | OpenAI / Anthropic Claude / Google Gemini | 直接加载 `schemas/tools.{openai,anthropic,gemini}.json` |",
    "",
    "## 2. 能力安全矩阵总览（Capability Matrix）",
    "",
    "| Capability ID | 名称 | 底层驱动 | 安全等级 | 必填参数 |",
    "| --- | --- | --- | --- | --- |",
    ...pkg.capabilities.map(cap => {
      const req = Array.isArray(cap.inputSchema.required) ? (cap.inputSchema.required as string[]) : [];
      return `| \`${cap.id}\` | ${inline(cap.name).replace(/\|/g, "\\|")} | \`${cap.binding.type}\` | \`${cap.safetyLevel}\` | ${req.length ? req.map(r => `\`${r}\``).join(", ") : "*(无)*"} |`;
    }),
    "",
    "## 3. 逐项能力详细参数与多协议调用示例（Detailed Tool Reference）",
    "",
  ];

  for (const cap of pkg.capabilities) {
    const sample = options.sampleSynthesizer?.(cap.inputSchema) ?? deterministicSampleForSchema(cap.inputSchema);
    const compactSample = JSON.stringify(sample);
    const prettySample = JSON.stringify(sample, null, 2);
    const props = cap.inputSchema.properties && typeof cap.inputSchema.properties === "object" && !Array.isArray(cap.inputSchema.properties)
      ? cap.inputSchema.properties as Record<string, JsonSchema> : {};
    const reqSet = new Set(Array.isArray(cap.inputSchema.required) ? cap.inputSchema.required as string[] : []);

    lines.push(
      `### \`${cap.id}\` — ${inline(cap.name)}`,
      "",
      cap.description || cap.name,
      "",
      `- **安全等级**: \`${cap.safetyLevel}\`${cap.safetyLevel === "destructive" ? "（高危操作：经守护进程或 ACP 调用时需显式授权）" : ""}`,
      `- **执行驱动**: \`${cap.binding.type}\``,
      "",
    );

    const propEntries = Object.entries(props);
    if (propEntries.length > 0) {
      lines.push(
        "| 参数名 | 类型 | 必填 | 约束 / 默认值 | 说明 |",
        "| --- | --- | --- | --- | --- |",
        ...propEntries.map(([pName, rule]) => {
          const r = rule && typeof rule === "object" ? rule : {};
          const typeStr = Array.isArray(r.type) ? r.type.join("|") : String(r.type ?? "any");
          const constraints: string[] = [];
          if (r.default !== undefined) constraints.push(`default=${JSON.stringify(r.default)}`);
          if (Array.isArray(r.enum)) constraints.push(`enum=${JSON.stringify(r.enum)}`);
          if (typeof r.pattern === "string") constraints.push(`pattern=\`${r.pattern.replace(/\|/g, "\\|")}\``);
          if (typeof r.minimum === "number") constraints.push(`min=${r.minimum}`);
          if (typeof r.maximum === "number") constraints.push(`max=${r.maximum}`);
          const desc = typeof r.description === "string" ? inline(r.description).replace(/\|/g, "\\|") : "-";
          return `| \`${pName}\` | \`${typeStr}\` | ${reqSet.has(pName) ? "是" : "否"} | ${constraints.join(", ") || "-"} | ${desc} |`;
        }),
        "",
      );
    } else {
      lines.push("*该能力无输入参数（传入 `{}` 即可）。*", "");
    }

    lines.push(
      "**确定性合法示例参数（Sample Input JSON）**:",
      "```json",
      prettySample,
      "```",
      "",
      "**即拷即跑多协议调用命令**:",
      "```sh",
      `# 1) 先做零副作用契约预演 (Dry-Run)`,
      `node ./scripts/invoke.mjs ${cap.id} '${escSingle(compactSample)}' --dry-run`,
      "",
      `# 2) Shell / PowerShell / Python / Node 实跑调用`,
      `./scripts/invoke.sh ${cap.id} '${escSingle(compactSample)}'`,
      `powershell -ExecutionPolicy Bypass -File .\\scripts\\invoke.ps1 ${cap.id} '${escSingle(compactSample)}'`,
      `python3 ./scripts/invoke.py ${cap.id} '${escSingle(compactSample)}'`,
      `node ./scripts/invoke.mjs ${cap.id} '${escSingle(compactSample)}'`,
      ...(pkg.exposedProtocols.openapi ? [
        "",
        `# 3) OpenAPI HTTP 调用 (网关启动于 127.0.0.1:43902 时)`,
        `curl -sS -X POST 'http://127.0.0.1:43902/capabilities/${encodeURIComponent(cap.id)}' \\`,
        `  -H 'Content-Type: application/json' \\`,
        `  -d '${escSingle(compactSample)}'`,
      ] : []),
      "```",
      "",
    );
  }

  lines.push(
    "## 4. 可编程 SDK 导入示例（Node.js & Python）",
    "",
    "```js",
    "// Node.js ESM (零外部依赖)",
    "import { invokeCapability, listCapabilities } from './scripts/invoke.mjs';",
    "const caps = await listCapabilities();",
    `const res = await invokeCapability(${JSON.stringify(pkg.capabilities[0]?.id ?? "run")}, {}, { dryRun: true });`,
    "console.log(res);",
    "```",
    "",
    "```python",
    "# Python 3 标准库集成",
    "from scripts.invoke import invoke_capability",
    `res = invoke_capability(${JSON.stringify(pkg.capabilities[0]?.id ?? "run")}, {}, dry_run=True)`,
    "print(res)",
    "```",
    "",
    "## 5. 标准错误码与排障指南（Error Reference）",
    "",
    "| `errorKind` / 状态标识 | 含义 | 处理建议 |",
    "| --- | --- | --- |",
    "| `validation_error` | 输入参数不符合能力的 JSON Schema 或模板约束 | 运行 `node ./scripts/invoke.mjs --list` 查看能力的输入模式 |",
    "| `permission_denied` | 缺少 macOS 辅助功能/录屏权限，或命中密码安全框 `AX_SECURE_FIELD_BLOCKED` | 在「系统设置 > 隐私与安全性」授权辅助功能/录屏；密码框按安全策略禁止读写 |",
    "| `timeout` / `cancelled` | 目标进程或请求超过超时预算或被调用方主动中断 | 检查目标软件是否卡死，或适当调大超时参数 |",
    "| `job_failed` | 异步 HTTP 202 任务已明确到达后端失败终态 | 检查返回载荷中的后端业务错误详情 |",
    "| `job_unknown` | 异步 HTTP 202 任务已提交，但轮询中断无法确认终态 | **系统绝不会自动重发写请求**；请先调用只读查询能力核实状态后再决定是否重试 |",
    "",
  );

  return lines.join("\n");
}

export interface OpenApiSpecOptions { serverUrl?: string; bearerAuth?: boolean; qualifyOperationNames?: boolean }

export function exportOpenApiSpec(values: ConnectPackage | readonly ConnectPackage[], options?: OpenApiSpecOptions) {
  if (!options && !Array.isArray(values)) {
    const pkg = validateConnectPackage(values);
    return openApiDocument(pkg.capabilities.map(capability => ({ name: capability.id, capability, pkg })), [pkg]);
  }
  const packages = (Array.isArray(values) ? values : [values]).map(validateConnectPackage);
  const commands = gatewayCommands(packages, "openapi", options?.qualifyOperationNames);
  return openApiDocument([...commands.values()], packages.filter(pkg => pkg.exposedProtocols.openapi), options ?? {});
}

function documentSchema(schema: JsonSchema, location: string): JsonSchema {
  const visit = (value: JsonSchema): JsonSchema => {
    const result = { ...value };
    delete result.$id;
    if (typeof result.$ref === "string" && (result.$ref === "#" || result.$ref.startsWith("#/"))) {
      result.$ref = location + result.$ref.slice(1);
    }
    const isSchema = (item: unknown): item is JsonSchema => item !== null && typeof item === "object" && !Array.isArray(item);
    for (const key of ["$defs", "definitions", "properties", "patternProperties", "dependentSchemas"]) {
      const map = result[key];
      if (isSchema(map)) result[key] = Object.fromEntries(Object.entries(map).map(([name, item]) => [name, isSchema(item) ? visit(item) : item]));
    }
    for (const key of ["items", "additionalItems", "additionalProperties", "not", "if", "then", "else", "contains",
      "propertyNames", "unevaluatedItems", "unevaluatedProperties", "contentSchema", "allOf", "anyOf", "oneOf", "prefixItems"]) {
      const item = result[key];
      if (isSchema(item)) result[key] = visit(item);
      else if (Array.isArray(item)) result[key] = item.map(child => isSchema(child) ? visit(child) : child);
    }
    return result;
  };
  return visit(structuredClone(schema));
}

export function openApiDocument(commands: readonly GatewayCommand[], packages: readonly ConnectPackage[], options?: OpenApiSpecOptions) {
  const schemaName = (id: string, direction: string) => id + "." + direction;
  const schemaRef = (id: string, direction: string) => ({ $ref: "#/components/schemas/" + schemaName(id, direction) });
  const paths = Object.fromEntries(commands.map(({ name, capability: cap }) => ["/capabilities/" + encodeURIComponent(name), {
    post: {
      operationId: name, summary: cap.name, description: cap.description,
      "x-ec-safety-level": cap.safetyLevel, "x-ec-binding-type": cap.binding.type,
      requestBody: { required: true, content: { "application/json": { schema: schemaRef(name, "input") } } },
      responses: {
        200: { description: "Capability output", content: { "application/json": { schema: cap.outputSchema ? schemaRef(name, "output") : {} } } },
        default: { description: "Capability execution error" },
      },
    },
  }]));
  const schemas = Object.fromEntries(commands.flatMap(({ name, capability: cap, pkg }) =>
    ([["input", cap.inputSchema], ["output", cap.outputSchema]] as const).flatMap(([direction, schema]) =>
      schema ? [[schemaName(name, direction), options ? documentSchema(schema, schemaRef(name, direction).$ref) :
        { $id: "urn:everything-connect:" + pkg.id + ":" + cap.id + ":" + direction, ...schema }]] : [])));
  const pkg = packages.length === 1 ? packages[0] : undefined;
  return {
    openapi: "3.1.0", info: pkg ? { title: pkg.name, version: pkg.version, description: pkg.description } :
      { title: "EverythingConnect Gateway", version: "1.0.0", description: "Live ConnectIR capabilities" },
    ...(options?.serverUrl ? { servers: [{ url: options.serverUrl }] } : {}),
    ...(options?.bearerAuth ? { security: [{ bearerAuth: [] }] } : {}),
    paths, components: { schemas, ...(options?.bearerAuth ? { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } } : {}) },
  };
}
