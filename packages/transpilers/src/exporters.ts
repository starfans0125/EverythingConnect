import { stringify } from "yaml";
import { capabilityId, validateConnectPackage, type ConnectPackage, type JsonSchema } from "@everything-connect/ir";
import { gatewayCommands, type GatewayCommand } from "./commands.js";

function inline(value: string): string { return value.replace(/[\r\n]+/g, " ").replace(/\x60/g, "'"); }
export function exportSkillMarkdown(value: ConnectPackage, options?: { usage?: readonly string[] }): string {
  const pkg = validateConnectPackage(value);
  const slug = capabilityId(pkg.id.toLowerCase()).replace(/[_.]+/g, "-").slice(0, 64);
  const frontmatter = stringify({ name: slug, description: pkg.description || "Deterministic capabilities for " + pkg.name });
  const usage = options?.usage ?? [
    ...(pkg.exposedProtocols.cli ? [
      "Use the CLI to inspect a capability before executing it:",
      "", "\x60\x60\x60sh", "node bin/cli.mjs --help", "node bin/cli.mjs <capability> --schema",
      "node bin/cli.mjs <capability> --input-json '{}' --dry-run --json", "\x60\x60\x60", "",
    ] : []),
    ...(pkg.exposedProtocols.mcp ? ["Use \x60node src/mcp-server.mjs\x60 as an MCP stdio entry point. Discover tools with \x60tools/list\x60 and call by the listed name.", ""] : []),
    ...(pkg.exposedProtocols.acp ? ["Use \x60node src/acp-agent.mjs\x60 as an ACP stdio entry point. Send \x60/help\x60 or \x60/<capability> {...}\x60.", ""] : []),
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
  // Relocate schema-local JSON pointers to the embedded component's document location.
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
      { title: "EverythingConnect Gateway", version: "0.5.0", description: "Live ConnectIR capabilities" },
    ...(options?.serverUrl ? { servers: [{ url: options.serverUrl }] } : {}),
    ...(options?.bearerAuth ? { security: [{ bearerAuth: [] }] } : {}),
    paths, components: { schemas, ...(options?.bearerAuth ? { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } } : {}) },
  };
}
