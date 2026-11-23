import { stringify } from "yaml";
import { capabilityId, validateConnectPackage, type ConnectPackage } from "@everything-connect/ir";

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

export function exportOpenApiSpec(value: ConnectPackage) {
  const pkg = validateConnectPackage(value);
  const schemaName = (id: string, direction: string) => id + "." + direction;
  const schemaRef = (id: string, direction: string) => ({ $ref: "#/components/schemas/" + schemaName(id, direction) });
  const paths = Object.fromEntries(pkg.capabilities.map(cap => ["/capabilities/" + encodeURIComponent(cap.id), {
    post: {
      operationId: cap.id, summary: cap.name, description: cap.description,
      "x-ec-safety-level": cap.safetyLevel, "x-ec-binding-type": cap.binding.type,
      requestBody: { required: true, content: { "application/json": { schema: schemaRef(cap.id, "input") } } },
      responses: {
        200: { description: "Capability output", content: { "application/json": { schema: cap.outputSchema ? schemaRef(cap.id, "output") : {} } } },
        default: { description: "Capability execution error" },
      },
    },
  }]));
  const schemas = Object.fromEntries(pkg.capabilities.flatMap(cap =>
    ([["input", cap.inputSchema], ["output", cap.outputSchema]] as const).flatMap(([direction, schema]) =>
      schema ? [[schemaName(cap.id, direction), { $id: "urn:everything-connect:" + pkg.id + ":" + cap.id + ":" + direction, ...schema }]] : [])));
  return {
    openapi: "3.1.0", info: { title: pkg.name, version: pkg.version, description: pkg.description },
    paths, components: { schemas },
  };
}
