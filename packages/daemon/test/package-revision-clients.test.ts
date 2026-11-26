import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../../apps/cli/dist/index.js", import.meta.url));
const exec = promisify(execFile);

it("uses the same revision across CLI processes and a live stdio Control MCP session", async () => {
  const root = await mkdtemp(join(tmpdir(), "ec-shared-revision-")), file = join(root, "input.json");
  const env = { ...process.env, ECONNECT_HOME: join(root, "state") };
  const run = async (...args: string[]) => (await exec(process.execPath, [cli, ...args], { env, timeout: 8000 })).stdout.trim();
  const agent = new Client({ name: "revision-test", version: "1" });
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await agent.callTool({ name, arguments: args });
    const block = Array.isArray(result.content) && result.content.find(b => b.type === "text");
    if (!block || result.isError) throw new Error(block?.text ?? "Missing MCP payload");
    return JSON.parse(block.text);
  };
  try {
    const pkg = { irVersion: "2.0", id: "example", name: "Example", description: "", version: "1", sourceType: "custom",
      sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [] };
    await writeFile(file, JSON.stringify(pkg)); await run("register", file);
    await agent.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env: env as Record<string, string>, stderr: "ignore" }));
    const initial = await run("inspect", pkg.id, "--revision");
    const selector = { packageId: pkg.id };
    expect(await tool("ec_get_package", selector)).toEqual(pkg);
    expect(await tool("ec_get_package", { ...selector, includeRevision: true })).toEqual({ package: pkg, revision: initial });
    await writeFile(file, JSON.stringify({ ...pkg, name: "Second writer" }));
    await run("register", file, "--if-revision", initial);
    await expect(run("toggle", pkg.id, "--mcp", "on", "--if-revision", initial)).rejects.toMatchObject({ stderr: expect.stringContaining("Package changed") });
    await expect(tool("ec_register_package", { ir: pkg, expectedRevision: initial })).rejects.toThrow(/Package changed/);
    await expect(tool("ec_remove_package", { ...selector, expectedRevision: initial })).rejects.toThrow(/Package changed/);
    const current = await run("inspect", pkg.id, "--revision");
    const changed = await tool("ec_toggle_protocols", { ...selector, mcp: true, expectedRevision: current });
    expect(changed.revision).toBe(await run("inspect", pkg.id, "--revision"));
    await expect(run("unregister", pkg.id, "--if-revision", current)).rejects.toMatchObject({ stderr: expect.stringContaining("Package changed") });
    expect(JSON.parse(await run("unregister", pkg.id, "--if-revision", changed.revision, "--json"))).toEqual({ ...selector, removed: true });
    expect(JSON.parse(await run("unregister", pkg.id, "--json"))).toEqual({ ...selector, removed: false });
  } finally { await agent.close(); await rm(root, { recursive: true, force: true }); }
}, 20_000);
