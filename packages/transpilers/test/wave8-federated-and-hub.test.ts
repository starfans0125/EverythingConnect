import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { AcpClientDriver, connectMcp, DriverDispatcher, executeCapability, runFile } from "@everything-connect/drivers";
import { ConnectPackageSchema, emptyInput, validatePackageCatalog, type Binding, type Capability, type ConnectPackage } from "@everything-connect/ir";
import { expect, it, vi } from "vitest";
import { exportStandalonePackage } from "../../codegen/dist/index.js";
import { verifyPackageHealth } from "../../deconstructor/dist/index.js";
import { listHubTemplates, materializeHubTemplate } from "../dist/index.js";

const packages = fileURLToPath(new URL("../../", import.meta.url));
const prefix = fileURLToPath(new URL("../../../.econnect-wave8-", import.meta.url));
const blenderPath = "/Applications/Blender.app/Contents/MacOS/Blender";
const sofficePath = "/Applications/LibreOffice.app/Contents/MacOS/soffice";
const pathInput = { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false };

async function scratch(onFinish: (fn: () => Promise<void>) => void) {
  const root = await mkdtemp(prefix);
  onFinish(() => rm(root, { recursive: true, force: true }));
  return root;
}

function pipeline(id: string, steps: Binding<"pipeline">["steps"], overrides: Partial<Capability> = {}): Capability {
  return { id, name: id, description: id, safetyLevel: "mutating", inputSchema: emptyInput, evidence: [],
    binding: { type: "pipeline", steps }, ...overrides };
}

async function installOfflineDependencies(outDir: string) {
  const { dependencies } = JSON.parse(await readFile(join(outDir, "package.json"), "utf8"));
  for (const [owner, names] of Object.entries({
    ir: ["ajv", "ajv-formats", "yaml", "zod"], drivers: ["ws", "@agentclientprotocol/sdk", "@modelcontextprotocol/sdk"],
  })) for (const name of names) {
    const source = join(packages, owner, "node_modules", name);
    expect(JSON.parse(await readFile(join(source, "package.json"), "utf8")).version).toBe(dependencies[name]);
    const destination = join(outDir, "node_modules", name);
    await mkdir(dirname(destination), { recursive: true });
    await symlink(source, destination, "dir");
  }
}

it("validates federated graphs, checks dependency health, and runs live SQLite-to-vault pipelines including standalone exports", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const vaultDir = join(root, "vault"), dbPath = join(root, "metrics.sqlite");
  await mkdir(vaultDir);
  const db = new DatabaseSync(dbPath);
  try { db.exec("CREATE TABLE metrics(id INTEGER PRIMARY KEY, label TEXT, total INTEGER); INSERT INTO metrics VALUES (1, 'Shipped', 21)"); }
  finally { db.close(); }

  const notes = materializeHubTemplate("obsidian-vault", { vaultDir });
  const sqlite = materializeHubTemplate("sqlite-explorer", { dbPath });
  const report = pipeline("report", [
    { id: "row", packageId: sqlite.id, capabilityId: "get_metrics", argsTemplate: { key: 1 } },
    { id: "note", packageId: notes.id, capabilityId: "upsert_note",
      argsTemplate: { path: "{{input.path}}", content: "# {{steps.row.output.0.label}}\n\nTotal: {{steps.row.output.0.total}}\n" } },
  ], { inputSchema: pathInput });
  const flow = ConnectPackageSchema.parse({ ...sqlite, capabilities: [...sqlite.capabilities, report] });
  const wrapper = pipeline("publish", [{ id: "report", packageId: flow.id, capabilityId: report.id, argsTemplate: { path: "{{path}}" } }],
    { inputSchema: pathInput });
  const top = ConnectPackageSchema.parse({ ...sqlite, id: "publisher", capabilities: [wrapper] });
  const catalog = [top, flow, notes];
  expect(() => validatePackageCatalog(catalog)).not.toThrow();
  expect(() => validatePackageCatalog([top, flow])).toThrow(/Missing pipeline package: obsidian-vault/);
  expect(() => validatePackageCatalog([top, flow, { ...notes, capabilities: [] }])).toThrow(/obsidian-vault:upsert_note/);

  const cyclic = ConnectPackageSchema.parse({ ...notes, capabilities: [
    pipeline("upsert_note", [{ id: "back", packageId: top.id, capabilityId: wrapper.id }]),
  ] });
  expect(() => validatePackageCatalog([top, flow, cyclic])).toThrow(/Pipeline cycle:.*publisher:publish.*sqlite-explorer:report.*obsidian-vault:upsert_note/);
  const unsafe = ConnectPackageSchema.parse({ ...notes, capabilities: notes.capabilities.map(cap =>
    cap.id === "upsert_note" ? { ...cap, safetyLevel: "destructive" } : cap) });
  expect(() => validatePackageCatalog([top, flow, unsafe])).toThrow(/must be at least destructive/);
  const samePackage = pipeline("self", [{ id: "self", packageId: flow.id, capabilityId: "self" }]);
  expect(() => ConnectPackageSchema.parse({ ...flow, capabilities: [samePackage] })).toThrow(/cannot reference itself/);

  expect(await verifyPackageHealth(top, { packages: [flow, notes] })).toMatchObject({ status: "healthy", summary: { healthy: 1 } });
  expect(await verifyPackageHealth(top, { packages: [flow] })).toMatchObject({ status: "broken" });
  expect(await verifyPackageHealth(top, { packages: [flow, { ...notes, capabilities: [] }] })).toMatchObject({ status: "broken" });
  const broken: ConnectPackage = { ...notes, capabilities: notes.capabilities.map(cap => cap.binding.type === "exec" ?
    { ...cap, binding: { ...cap.binding, binary: join(root, "missing-executable") } } : cap) };
  expect(await verifyPackageHealth(top, { packages: [flow, broken] })).toMatchObject({ status: "broken" });
  expect(await verifyPackageHealth(top, { packages: [flow, cyclic] })).toMatchObject({ status: "broken" });

  const dispatcher = new DriverDispatcher();
  try {
    const resolvePackage = vi.fn((id: string) => id === notes.id ? notes : undefined);
    const run = (path: string, dryRun = false) => dispatcher.executeCapability(flow, "report", { path }, { resolvePackage, dryRun });
    expect(await run("preview.md", true)).toMatchObject({ ok: true, dryRun: true, output: { steps: { note: { stdinParam: "content" } } } });
    expect(resolvePackage).toHaveBeenCalledExactlyOnceWith(notes.id);
    expect(await dispatcher.executeCapability(top, "publish", { path: "cycle.md" }, {
      resolvePackage: id => id === flow.id ? flow : cyclic, dryRun: true,
    })).toMatchObject({ ok: false, error: expect.stringContaining("Pipeline cycle") });
    expect(await dispatcher.executeCapability(top, "publish", { path: "unsafe.md" }, {
      resolvePackage: id => id === flow.id ? flow : unsafe,
    })).toMatchObject({ ok: false, error: expect.stringContaining("must be at least destructive") });
    expect(await dispatcher.executeCapability(flow, "report", { path: "missing.md" }))
      .toMatchObject({ ok: false, error: expect.stringContaining("Missing pipeline package: obsidian-vault") });
    expect(await readdir(vaultDir)).toEqual([]);
    expect(await run("direct.md")).toMatchObject({ ok: true, output: { steps: {
      row: [{ id: 1, label: "Shipped", total: 21 }], note: { path: "direct.md" },
    } } });
    const markdown = "# Shipped\n\nTotal: 21\n";
    expect(await readFile(join(vaultDir, "direct.md"), "utf8")).toBe(markdown);

    const outDir = join(root, "standalone");
    await expect(exportStandalonePackage(top, { outDir, target: "all", bundlePackages: [flow] })).rejects.toThrow(/obsidian-vault/);
    expect(existsSync(outDir)).toBe(false);
    const exported = await exportStandalonePackage(top, { outDir, target: "all", bundlePackages: catalog });
    expect(exported.files).toContain("bundled-packages.json");
    const bundled = JSON.parse(await readFile(join(outDir, "bundled-packages.json"), "utf8")) as ConnectPackage[];
    expect(bundled.map(pkg => pkg.id)).toEqual([flow.id, notes.id]);
    expect(JSON.parse(await readFile(join(outDir, "package.json"), "utf8")).engines.node).toBe(">=24.10");
    await installOfflineDependencies(outDir);
    const cli = (path: string, ...flags: string[]) => runFile(process.execPath,
      ["bin/cli.mjs", "publish", "--input-json", JSON.stringify({ path }), "--json", ...flags], { cwd: outDir, timeoutMs: 5000 });
    expect(await cli("standalone-preview.md", "--dry-run")).toMatchObject({ ok: true, output: { ok: true, dryRun: true } });
    expect(existsSync(join(vaultDir, "standalone-preview.md"))).toBe(false);
    expect(await cli("cli.md")).toMatchObject({ ok: true, output: { ok: true } });
    expect(await readFile(join(vaultDir, "cli.md"), "utf8")).toBe(markdown);

    const mcp = await connectMcp({ transport: "stdio", endpoint: process.execPath, args: ["src/mcp-server.mjs"] }, { cwd: outDir, timeoutMs: 5000 });
    try {
      expect((await mcp.client.listTools(undefined, { timeout: 5000 })).tools.map(tool => tool.name)).toEqual(["publish"]);
      expect((await mcp.client.callTool({ name: "publish", arguments: { path: "mcp.md" } }, undefined, { timeout: 5000 })).isError).not.toBe(true);
      expect(await readFile(join(vaultDir, "mcp.md"), "utf8")).toBe(markdown);
    } finally { await mcp.close(); }
    expect(await new AcpClientDriver().execute({ type: "acp-client", mode: "slash-command", commandName: "publish",
      command: process.execPath, args: ["src/acp-agent.mjs"], cwd: outDir }, { path: "acp.md" }, { timeoutMs: 5000 })).toMatchObject({ ok: true });
    expect(await readFile(join(vaultDir, "acp.md"), "utf8")).toBe(markdown);
  } finally { await dispatcher.close(); }
}, 20_000);

it("confines Obsidian Markdown CRUD and validates the new Hub catalog and Chrome URL inputs", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const vaultDir = join(root, "vault");
  await mkdir(vaultDir);
  const outside = join(root, "outside.md");
  await writeFile(outside, "must remain unchanged");
  await symlink(outside, join(vaultDir, "symlink.md"));
  await symlink(root, join(vaultDir, "linked-dir"), "dir");
  await link(outside, join(vaultDir, "hardlink.md"));
  const notes = materializeHubTemplate("obsidian-vault", { vaultDir });
  const run = (cap: string, args = {}) => executeCapability(notes, cap, args, { timeoutMs: 5000 });
  for (const path of ["../escape.md", outside, "linked-dir/outside.md", "symlink.md", "hardlink.md"]) {
    expect(await run("upsert_note", { path, content: "must not write" })).toMatchObject({ ok: false });
    expect(await run("read_note", { path })).toMatchObject({ ok: false });
  }
  expect(existsSync(join(root, "escape.md"))).toBe(false);
  expect(await readFile(outside, "utf8")).toBe("must remain unchanged");
  const path = "Meeting notes/Shipping.md";
  expect(await run("upsert_note", { path, content: "# Release\n" })).toMatchObject({ ok: true, output: { path, mode: "overwrite" } });
  expect(await run("upsert_note", { path, content: "Ready to SHIP.\n", mode: "append" })).toMatchObject({ ok: true, output: { path, mode: "append" } });
  expect(await run("search_notes", { query: "ship" })).toMatchObject({ ok: true, output: [{ path, line: 2, snippet: "Ready to SHIP." }] });
  expect(await run("read_note", { path })).toMatchObject({ ok: true, output: { path, content: "# Release\nReady to SHIP.\n" } });
  expect(await run("list_notes")).toMatchObject({ ok: true, output: [{ path, modifiedAt: expect.stringMatching(/^\d{4}-/) }] });
  expect(await run("upsert_note", { path, content: "Replacement" })).toMatchObject({ ok: true });
  expect(await readFile(join(vaultDir, path), "utf8")).toBe("Replacement");

  const templates = listHubTemplates();
  expect(templates).toHaveLength(10);
  expect(templates.slice(-4)).toMatchObject([
    { id: "obsidian-vault", name: "Obsidian Vault", parameters: ["vaultDir"] },
    { id: "blender-headless", platform: "darwin", parameters: [] },
    { id: "libreoffice-headless", platform: "darwin", parameters: [] },
    { id: "chrome-tabs", name: "Google Chrome Tabs", platform: "darwin", parameters: [] },
  ]);
  const chrome = materializeHubTemplate("chrome-tabs");
  expect(await executeCapability(chrome, "open_url", { url: "https://example.test/path?q=1" }, { dryRun: true }))
    .toMatchObject({ ok: true, output: { language: "jxa" } });
  for (const url of ["javascript:alert(1)", "https://user@example.test", "https://example.test\\elsewhere"]) {
    expect(await executeCapability(chrome, "open_url", { url }, { dryRun: true })).toMatchObject({ ok: false });
  }
}, 15_000);

it.runIf(process.platform === "darwin" && existsSync(blenderPath))("inspects the real Blender factory scene without a GUI", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  vi.stubEnv("TMPDIR", root);
  try {
    const blender = materializeHubTemplate("blender-headless");
    expect(await executeCapability(blender, "inspect_scene", {}, { cwd: root, timeoutMs: 25_000 })).toMatchObject({ ok: true,
      output: { scene: expect.any(String), frameRange: { start: expect.any(Number), end: expect.any(Number) },
        objects: expect.arrayContaining([{ name: expect.any(String), type: "MESH" }, { name: expect.any(String), type: "CAMERA" }]),
        meshes: expect.any(Array), cameras: expect.any(Array), materials: expect.any(Array) },
    });
    const custom = materializeHubTemplate("blender-headless", { blenderPath: join(root, "custom-blender") });
    expect(await executeCapability(custom, "inspect_scene", { blendFile: "Scene file.blend" }, { dryRun: true })).toMatchObject({ ok: true,
      output: { binary: join(root, "custom-blender"), args: expect.arrayContaining(["--disable-autoexec", "Scene file.blend", "--python-expr"]) } });
    expect(await executeCapability(blender, "inspect_scene", { blendFile: "--python-expr" }, { dryRun: true })).toMatchObject({ ok: false });
  } finally { vi.unstubAllEnvs(); }
}, 30_000);

it.runIf(process.platform === "darwin" && existsSync(sofficePath))("converts real documents to PDF concurrently with isolated LibreOffice profiles", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  vi.stubEnv("TMPDIR", root);
  try {
    const office = materializeHubTemplate("libreoffice-headless", { sofficePath });
    const files = [join(root, "test document.html"), join(root, "plain text.txt")];
    await writeFile(files[0], "<!doctype html><title>Wave 8</title><p>Real LibreOffice PDF export.</p>");
    await writeFile(files[1], "Parallel conversion profile test.\n");
    const jobs = files.map(inputFile => ({ inputFile, format: "pdf", outDir: root }));
    expect(await executeCapability(office, "convert_document", jobs[0], { dryRun: true })).toMatchObject({ ok: true,
      output: { args: expect.arrayContaining(["-env:UserInstallation=file:///EC_TEMP_DIR", "--headless"]) } });
    const results = await Promise.all(jobs.map(args => executeCapability(office, "convert_document", args, { cwd: root, timeoutMs: 25_000 })));
    expect(results).toMatchObject([{ ok: true }, { ok: true }]);
    for (const file of files) expect((await readFile(join(root, basename(file).replace(/\.[^.]+$/, ".pdf")))).subarray(0, 5).toString()).toBe("%PDF-");
    expect((await readdir(root)).filter(name => name.startsWith("ec-exec-"))).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
}, 30_000);
