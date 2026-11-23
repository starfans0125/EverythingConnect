import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createPackage } from "@electron/asar";
import { validateConnectPackage } from "@everything-connect/ir";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { exportStandalonePackage } from "../../codegen/dist/index.js";
import { deconstructTarget, type ElectronData, type SystemData } from "../dist/index.js";
import { createSelfHostMcpServer } from "../dist/self-host-mcp.js";

const prefix = fileURLToPath(new URL("../../../.econnect-deconstruct-", import.meta.url));
const packages = fileURLToPath(new URL("../../", import.meta.url));
const runFile = promisify(execFile);
const main = "const { ipcMain } = require('electron');\n\nipcMain.handle('notes:list', () => []);\n";
const preload = "const { contextBridge, ipcRenderer } = require('electron');\n" +
  "contextBridge.exposeInMainWorld('notesApi', {\n  list: () => ipcRenderer.invoke('notes:list'),\n});\n";

async function scratch(onTestFinished: (fn: () => Promise<void>) => void) {
  const root = await mkdtemp(prefix);
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function buildArchive(root: string) {
  const source = join(root, "source");
  await mkdir(source);
  await Promise.all([
    writeFile(join(source, "package.json"), JSON.stringify({ name: "fixture", main: "main.js" })),
    writeFile(join(source, "main.js"), main),
    writeFile(join(source, "preload.js"), preload),
  ]);
  const archive = join(root, "fixture.asar");
  await createPackage(source, archive);
  return archive;
}

it("extracts the installed macOS Notes Info.plist and SDEF into valid L1 capabilities", async ({ onTestFinished }) => {
  expect(process.platform).toBe("darwin");
  const appPath = "/System/Applications/Notes.app";
  const plist = join(appPath, "Contents", "Info.plist");
  const { stdout } = await runFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], { timeout: 4_000 });
  const info = JSON.parse(stdout);
  expect(info.CFBundleIdentifier).toBe("com.apple.Notes");
  const root = await scratch(onTestFinished);
  // Limit the real-app test to metadata; never inspect a running Notes UI.
  const { draftPackage, report } = await deconstructTarget({ appPath, timeoutMs: 4_000,
    axProbeBinaryPath: join(root, "disabled-ax-probe") });
  const ir = validateConnectPackage(draftPackage);
  expect(ir).toMatchObject({ id: info.CFBundleIdentifier.toLowerCase(), sourceType: "deconstructed-app",
    version: info.CFBundleShortVersionString, targetApp: { appPath, bundleId: info.CFBundleIdentifier,
      executablePath: join(appPath, "Contents", "MacOS", info.CFBundleExecutable) } });
  const probe = report.probes.find(probe => probe.layer === "L1-SYSTEM")!;
  expect(["ok", "partial"]).toContain(probe.status);
  const data = probe.data as SystemData;
  expect(data.schemes).toContain("notes");
  expect(data.scriptingCommands).toContainEqual(expect.objectContaining({
    suite: "Notes Suite", name: "open note location", code: "noteopen",
    parameters: [expect.objectContaining({ type: "text", direct: true })],
  }));
  expect(ir.capabilities.find(cap => cap.id === "open-notes")).toMatchObject({ binding: { type: "exec" },
    evidence: [{ layer: "L1-SYSTEM", source: plist, locator: "CFBundleURLTypes:notes" }] });
  expect(ir.capabilities.find(cap => cap.id === "script-open-note-location")).toMatchObject({
    binding: { type: "applescript" }, inputSchema: { properties: { direct: { type: "string" } }, required: ["direct"] },
    evidence: [{ layer: "L1-SYSTEM", source: appPath, locator: "sdef:Notes Suite/open note location:noteopen" }],
  });
}, 15_000);

it("scans a real ASAR for IPC and preload locations and puts exact L2 evidence into ConnectIR", async ({ onTestFinished }) => {
  const archive = await buildArchive(await scratch(onTestFinished));
  const { draftPackage, report } = await deconstructTarget({ appPath: archive, timeoutMs: 4_000 });
  const probe = report.probes.find(probe => probe.layer === "L2-ELECTRON")!;
  expect(probe.status).toBe("ok");
  const data = probe.data as ElectronData;
  expect(data).toMatchObject({ kind: "asar", source: archive, filesScanned: 2, findings: [
    { kind: "ipc-handle", name: "notes:list", file: "main.js", line: 3, confidence: 0.95 },
    { kind: "bridge", name: "notesApi", file: "preload.js", line: 2, confidence: 0.95, methods: [{ name: "list", line: 3 }] },
  ] });
  const ir = validateConnectPackage(draftPackage);
  expect(ir.capabilities).toMatchObject([{
    id: "inspect-notesApi", safetyLevel: "read-only", binding: { type: "cdp" }, evidence: [
      { layer: "L2-ELECTRON", source: archive, locator: "preload.js:2" },
      { layer: "L2-ELECTRON", source: archive, locator: "preload.js:3", notes: "list" },
    ],
  }]);
});

it("uses a real MCP client to list and read ASAR members from the self-hosted server", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const archive = await buildArchive(root);
  const server = await createSelfHostMcpServer({ allowedReadRoots: [root] });
  const client = new Client({ name: "deconstructor-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport, { signal: AbortSignal.timeout(4_000) });
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["list_asar_files", "read_asar_file"]));
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 4_000 });
      expect(reply.isError).not.toBe(true);
      expect(reply.content).toEqual([{ type: "text", text: expect.any(String) }]);
      return JSON.parse((reply.content as [{ text: string }])[0].text);
    };
    const first = await call("list_asar_files", { asarPath: archive, limit: 2 });
    const second = await call("list_asar_files", { asarPath: archive, offset: first.nextOffset, limit: 2 });
    expect(first).toMatchObject({ total: 3, nextOffset: 2 });
    expect(second).toMatchObject({ total: 3, nextOffset: null });
    expect([...first.files, ...second.files].sort()).toEqual(["main.js", "package.json", "preload.js"]);
    expect(await call("read_asar_file", { asarPath: archive, file: "preload.js" })).toEqual({
      file: "preload.js", encoding: "utf8", content: preload,
    });
  } finally {
    await client.close();
    await server.close();
  }
});

it("exports all protocols and runs the generated CLI help and dry run outside the source package", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const outDir = join(root, "standalone");
  const notInstalled = join(root, "dry-run-must-not-execute");
  const pkg = validateConnectPackage({
    irVersion: "1.0", id: "standalone-fixture", name: "Standalone Fixture", version: "1.0.0", description: "Standalone test",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: true },
    capabilities: [{ id: "show", name: "show", description: "Show simulated output", safetyLevel: "destructive",
      inputSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false },
      binding: { type: "exec", binary: notInstalled, argsTemplate: ["--label", "{{label}}"] }, evidence: [] }],
  });
  const exported = await exportStandalonePackage(pkg, { outDir, target: "all" });
  expect(exported.files).toEqual(expect.arrayContaining([
    "connect.ir.json", "bin/cli.mjs", "src/mcp-server.mjs", "src/acp-agent.mjs", "src/runtime.mjs",
  ]));
  await Promise.all(exported.files.map(file => access(join(outDir, file))));
  expect(validateConnectPackage(JSON.parse(await readFile(join(outDir, "connect.ir.json"), "utf8")))).toEqual(pkg);

  // Reuse the pinned, installed third-party packages offline, never a workspace runtime package.
  const { dependencies } = JSON.parse(await readFile(join(outDir, "package.json"), "utf8"));
  const providers = { ir: ["ajv", "ajv-formats", "yaml", "zod"],
    drivers: ["ws", "@agentclientprotocol/sdk", "@modelcontextprotocol/sdk"] };
  expect(Object.keys(dependencies).sort()).toEqual(Object.values(providers).flat().sort());
  for (const [provider, names] of Object.entries(providers)) for (const name of names) {
    const installed = join(packages, provider, "node_modules", name);
    const linked = join(outDir, "node_modules", name);
    expect(JSON.parse(await readFile(join(installed, "package.json"), "utf8")).version).toBe(dependencies[name]);
    await mkdir(dirname(linked), { recursive: true });
    await symlink(installed, linked, "dir");
  }
  const run = (...args: string[]) => runFile(process.execPath, ["bin/cli.mjs", ...args], { cwd: outDir, timeout: 4_000 });
  const help = await run("--help");
  expect(help.stdout).toMatch(/Standalone Fixture 1\.0\.0[\s\S]*Capabilities:[\s\S]*show/);
  const dryRun = await run("show", "--label", "with space", "--dry-run", "--json");
  expect(JSON.parse(dryRun.stdout)).toMatchObject({ ok: true, dryRun: true,
    output: { binary: notInstalled, args: ["--label", "with space"] } });
});
