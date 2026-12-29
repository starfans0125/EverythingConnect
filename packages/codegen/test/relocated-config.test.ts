import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { validateConnectPackage } from "@everything-connect/ir";
import { connectAcp, connectMcp } from "@everything-connect/drivers";
import { exportStandalonePackage, recoverStandaloneToolkit, verifyStandaloneToolkit } from "../dist/index.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../../../apps/cli/dist/index.js", import.meta.url));
const pkg = validateConnectPackage({ irVersion: "2.0", id: "portable", name: "Portable", version: "1.0.0", description: "",
  sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: false, mcp: true, acp: true },
  capabilities: [{ id: "version", name: "Version", description: "Node version", safetyLevel: "read-only",
    inputSchema: { type: "object" }, binding: { type: "exec", binary: process.execPath, argsTemplate: ["--version"] }, evidence: [] }] });

// Both relocation paths start separate CLI, MCP and ACP processes. Allow for cold starts.
it("generates working MCP and ACP host configurations after moving a toolkit", async ctx => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ec-relocation-")));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const { outDir } = await exportStandalonePackage(pkg, { outDir: join(root, "original"), target: "all" });
  const moved = join(root, "移动工具 #% kit");
  await rename(outDir, moved);
  const script = join(moved, "scripts/invoke.mjs");
  const standalone = JSON.parse((await run(process.execPath, [script, "--client-config", "mcp"], { cwd: root })).stdout);
  const host = JSON.parse((await run(process.execPath, [cli, "toolkit-config", moved, "--protocol", "acp"], { cwd: root })).stdout);
  const mcp = standalone.mcpServers.portable;
  const acp = host.agent_servers.portable;
  expect(mcp).toEqual({ command: process.execPath, args: [join(moved, "src/mcp-server.mjs")] });
  expect(acp).toEqual({ type: "custom", command: process.execPath, args: [join(moved, "src/acp-agent.mjs")] });
  const mcpClient = await connectMcp({ transport: "stdio", endpoint: mcp.command, args: mcp.args }, { cwd: root });
  try { expect((await mcpClient.client.listTools()).tools.map(t => t.name)).toEqual(["version"]); }
  finally { await mcpClient.close(); }
  const acpClient = await connectAcp({ command: acp.command, args: acp.args, cwd: root });
  try { expect((await acpClient.prompt("/help", AbortSignal.timeout(4000))).rawText).toContain("version"); }
  finally { await acpClient.close(); }
  await writeFile(join(moved, "src/acp-agent.mjs"), "// incomplete copy");
  await expect(run(process.execPath, [cli, "toolkit-config", moved, "--protocol", "acp"])).rejects.toMatchObject({ code: 1 });
}, 20_000);

it("advertises only exported launchers and gives usable manual commands for an MCP-only target", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-protocol-config-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const { outDir } = await exportStandalonePackage(pkg, { outDir: join(root, "mcp"), target: "mcp" });
  expect(JSON.parse(await readFile(join(outDir, "schemas/acp-client.json"), "utf8"))).toEqual({ agent_servers: {} });
  const manual = await readFile(join(outDir, "TOOLS.md"), "utf8");
  expect(manual).not.toContain("bin/cli.mjs");
  expect(manual).toContain("scripts/invoke.mjs");
  await expect(run(process.execPath, [join(outDir, "scripts/invoke.mjs"), "--client-config", "acp"]))
    .rejects.toMatchObject({ code: 2, stdout: expect.stringMatching(/ACP.*disabled/i) });
});

it("ships usable static host configs in recovered copies and preserves archive bytes on request", async ctx => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ec-restored-config-")));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "old root"), target = join(root, "恢复 #%"), archive = join(root, "archive");
  const original = await exportStandalonePackage(pkg, { outDir: source, target: "all" });
  const configPath = "schemas/mcp-config.json", manifestPath = join(source, "package-integrity.json");
  const config = JSON.parse(await readFile(join(source, configPath), "utf8"));
  config.mcpServers.portable.args.unshift("--no-warnings");
  config.mcpServers.portable.env = { FIXTURE_COLOR: "blue" };
  config.mcpServers.additional = { command: "another-tool", args: ["other"] };
  const text = JSON.stringify(config) + "\n", manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.files[configPath] = { ...manifest.files[configPath], bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
  await writeFile(join(source, configPath), text);
  await writeFile(manifestPath, JSON.stringify(manifest) + "\n");
  const restored = JSON.parse((await run(process.execPath, [cli, "recover-toolkit", source, "--to", target, "--json"])).stdout);
  expect(restored.configFingerprint).toBe(original.configFingerprint);
  expect((await recoverStandaloneToolkit(source, { outDir: target })).alreadyPublished).toBe(true);
  await run(process.execPath, [cli, "recover-toolkit", source, "--to", archive, "--exact", "--json"]);
  expect(await readFile(join(archive, "package-integrity.json"), "utf8")).toBe(await readFile(join(source, "package-integrity.json"), "utf8"));
  const hosts = JSON.parse(await readFile(join(target, configPath), "utf8")).mcpServers;
  const mcp = hosts.portable;
  const acp = JSON.parse(await readFile(join(target, "schemas/acp-client.json"), "utf8")).agent_servers.portable;
  expect(mcp.args).toEqual(["--no-warnings", join(target, "src/mcp-server.mjs")]);
  expect(mcp.env).toEqual({ FIXTURE_COLOR: "blue" });
  expect(hosts.additional).toEqual(config.mcpServers.additional);
  expect(acp.args).toEqual([join(target, "src/acp-agent.mjs")]);
  await rename(source, join(root, "source-offline"));
  expect((await verifyStandaloneToolkit(target)).ok).toBe(true);
  const mcpClient = await connectMcp({ transport: "stdio", endpoint: mcp.command, args: mcp.args }, { cwd: root });
  try { expect((await mcpClient.client.callTool({ name: "version", arguments: {} })).isError).not.toBe(true); }
  finally { await mcpClient.close(); }
  const acpClient = await connectAcp({ command: acp.command, args: acp.args, cwd: root });
  try { expect(await acpClient.prompt("/version", AbortSignal.timeout(3000))).toMatchObject({ ok: true }); }
  finally { await acpClient.close(); }
}, 20_000);
