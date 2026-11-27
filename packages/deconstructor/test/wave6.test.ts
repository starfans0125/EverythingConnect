import { execFile } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createPackage } from "@electron/asar";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { emptyInput, resolvePipelineStepArgs, validateConnectPackage, type Capability, type ConnectPackage } from "@everything-connect/ir";
import { DriverDispatcher } from "@everything-connect/drivers";
import { expect, it } from "vitest";
import { exportStandalonePackage } from "../../codegen/dist/index.js";
import { EverythingConnectDaemon } from "../../daemon/dist/index.js";
import { applyHostProjectLinks, planHostProjectLinks, type HostProjectLinkOptions } from "../../transpilers/dist/index.js";
import { deconstructTarget, verifyPackageHealth, type BinaryData, type ElectronData } from "../dist/index.js";
import { createSelfHostMcpServer } from "../dist/self-host-mcp.js";

const run = promisify(execFile);
const prefix = fileURLToPath(new URL("../../../.econnect-wave6-", import.meta.url));
const packages = fileURLToPath(new URL("../../", import.meta.url));
const sourceEvidence = { layer: "L0-PROTOCOL", source: "fixture", locator: "pipeline-input", confidence: 1 } as const;
const cap = (id: string, binding: Capability["binding"], options: Partial<Capability> = {}): Capability => ({
  id, name: id, description: id, safetyLevel: "read-only", inputSchema: emptyInput, binding, evidence: [], ...options,
});
const draft = (capabilities: Capability[]): ConnectPackage => ({
  irVersion: "1.0", id: "wave6-fixture", name: "Wave 6 fixture", version: "1.0.0", description: "Wave 6 test",
  sourceType: "custom", sessionStrategy: "daemon-pooled",
  exposedProtocols: { cli: true, mcp: true, acp: true }, capabilities,
});
const step = (id: string, capabilityId: string) => ({ id, capabilityId });
async function scratch(onTestFinished: (fn: () => Promise<void>) => void) {
  const root = await mkdtemp(prefix);
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

it("rejects invalid pipeline graphs through IR and the direct dispatcher", async () => {
  const leaf = cap("leaf", { type: "exec", binary: process.execPath, argsTemplate: ["--version"] });
  const pipeline = (id: string, ...steps: ReturnType<typeof step>[]) => cap(id, { type: "pipeline", steps });
  const cycle = draft([pipeline("a", step("one", "b")), pipeline("b", step("two", "a"))]);
  expect(() => validateConnectPackage(cycle)).toThrow(/Pipeline cycle: a -> b -> a/);
  expect(() => validateConnectPackage(draft([pipeline("a", step("a", "a"))]))).toThrow(/cannot reference itself/);
  expect(() => validateConnectPackage(draft([pipeline("a", step("a", "missing"))]))).toThrow(/Unknown pipeline capability/);
  expect(() => validateConnectPackage(draft([pipeline("a", step("same", leaf.id), step("same", leaf.id)), leaf])))
    .toThrow(/Duplicate pipeline step ID/);
  for (const safetyLevel of ["mutating", "destructive"] as const) {
    const pkg = draft([pipeline("a", step("one", leaf.id)), { ...leaf, safetyLevel }]);
    expect(() => validateConnectPackage(pkg)).toThrow("Pipeline safety level must be at least " + safetyLevel);
  }
  expect(validateConnectPackage(draft([pipeline("a", step("one", leaf.id)), leaf])).capabilities).toHaveLength(2);
  const dispatcher = new DriverDispatcher();
  try { expect(await dispatcher.executeCapability(cycle, "a")).toMatchObject({ ok: false, error: expect.stringContaining("Pipeline cycle") }); }
  finally { await dispatcher.close(); }
});

it("resolves typed values, arrays and dotted step IDs without traversing prototypes", () => {
  const outputs = { "load.rows": [{ payload: { score: 13 } }] };
  expect(resolvePipelineStepArgs({
    typed: "{{steps.load.rows.output.0.payload.score}}", list: ["{{input.label}}", "count={{steps.load.rows.output.0.payload.score}}"],
    nullable: "{{input.with.dot}}", alias: "{{label}}",
  }, { label: "demo", "with.dot": null }, outputs)).toEqual({ typed: 13, list: ["demo", "count=13"], nullable: null, alias: "demo" });
  for (const reference of ["steps.load.rows.output.__proto__", "input.constructor", "input.label.prototype"]) {
    expect(() => resolvePipelineStepArgs({ value: "{{" + reference + "}}" }, {}, outputs)).toThrow(/Unsafe/);
  }
  expect(() => resolvePipelineStepArgs({ value: "{{input.label}}" }, Object.create({ label: "inherited" }), {})).toThrow(/Missing/);
  expect(() => resolvePipelineStepArgs(JSON.parse('{"__proto__": {}}'), {}, {})).toThrow(/Unsafe/);
  expect(() => resolvePipelineStepArgs({ value: "{{steps.future.output}}" }, {}, outputs)).toThrow(/Missing/);
});

const scalarInput = (key: string, type: string) => ({
  type: "object", properties: { [key]: { type } }, required: [key], additionalProperties: false,
});
const sqlite = () => cap("read", { type: "sqlite", dbPath: ":memory:", sql: "SELECT ? AS value", params: ["number"] },
  { inputSchema: scalarInput("number", "number"), evidence: [sourceEvidence] });
const print = () => cap("print", { type: "exec", binary: process.execPath,
  argsTemplate: ["-e", "process.stdout.write(JSON.stringify({ number: Number(process.argv[1]) }))", "--", "{{value}}"] },
  { inputSchema: scalarInput("value", "number"), evidence: [sourceEvidence] });
const flow = () => cap("flow", { type: "pipeline", steps: [
  { ...step("sql", "read"), argsTemplate: { number: "{{input.number}}" } },
  { ...step("cli", "print"), argsTemplate: { value: "{{steps.sql.output.0.value}}" } },
] }, { inputSchema: scalarInput("number", "number") });

it("runs SQLite -> Exec in order, deduplicates evidence, and previews a typed dependency", async () => {
  const pkg = validateConnectPackage(draft([flow(), sqlite(), print()]));
  const dispatcher = new DriverDispatcher();
  try {
    expect(await dispatcher.executeCapability(pkg, "flow", { number: 42 })).toMatchObject({
      ok: true, output: { steps: { sql: [{ value: 42 }], cli: { number: 42 } }, lastOutput: { number: 42 } }, evidenceUsed: [sourceEvidence],
    });
    expect(await dispatcher.executeCapability(pkg, "flow", { number: 42 }, { dryRun: true })).toMatchObject({
      ok: true, dryRun: true, output: { steps: { sql: { sql: "SELECT ? AS value", boundParams: [42] },
        cli: { binary: process.execPath, args: expect.arrayContaining(["EC_PREVIEW(steps.sql.output.0.value)"]) } } }, evidenceUsed: [],
    });
    expect(await dispatcher.executeCapability(pkg, "flow", { number: 42 }, { signal: AbortSignal.abort(new Error("cancel fixture")) }))
      .toMatchObject({ ok: false, error: expect.stringContaining("cancel fixture"), output: { completedSteps: [], failedStep: "sql" } });
  } finally { await dispatcher.close(); }
});

it("stops at the first failed step and previews deep paths through nested pipelines", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const marker = join(root, "must-not-be-created");
  const fail = cap("fail", { type: "exec", binary: process.execPath, argsTemplate: ["-e", "process.exit(12)"] });
  const touch = cap("touch", { type: "exec", binary: "/usr/bin/touch", argsTemplate: [marker] }, { safetyLevel: "mutating" });
  const pkg = validateConnectPackage(draft([
    cap("flow", { type: "pipeline", steps: [step("first", "ok"), step("bad", "fail"), step("unreachable", "touch")] }, { safetyLevel: "mutating" }),
    cap("ok", { type: "sqlite", dbPath: ":memory:", sql: "SELECT 1" }), fail, touch,
    cap("parent", { type: "pipeline", steps: [step("first", "ok"),
      { ...step("next", "nested"), argsTemplate: { rows: "{{steps.first.output}}" } }] }),
    cap("nested", { type: "pipeline", steps: [{ ...step("display", "print"), argsTemplate: { value: "{{input.rows.0.value}}" } }] },
      { inputSchema: scalarInput("rows", "array") }),
    print(),
  ]));
  const dispatcher = new DriverDispatcher();
  try {
    expect(await dispatcher.executeCapability(pkg, "flow")).toMatchObject({
      ok: false, error: expect.stringMatching(/^Pipeline failed at step 'bad':/), output: { completedSteps: ["first"], failedStep: "bad" },
    });
    expect(await readdir(root)).not.toContain("must-not-be-created");
    expect(await dispatcher.executeCapability(pkg, "parent", {}, { dryRun: true })).toMatchObject({
      ok: true, output: { lastOutput: { steps: { display: { args: expect.arrayContaining(["EC_PREVIEW(steps.first.output)"]) } } } },
    });
  } finally { await dispatcher.close(); }
});

it("executes and previews a pipeline from the generated standalone CLI", async ({ onTestFinished }) => {
  const outDir = join(await scratch(onTestFinished), "standalone");
  await exportStandalonePackage(draft([flow(), sqlite(), print()]), { outDir, target: "cli" });
  for (const [owner, names] of Object.entries({
    ir: ["ajv", "ajv-formats", "yaml", "zod"],
    drivers: ["ws", "@agentclientprotocol/sdk", "@modelcontextprotocol/sdk"],
  })) for (const name of names) {
    const linked = join(outDir, "node_modules", name);
    await mkdir(dirname(linked), { recursive: true });
    await symlink(join(packages, owner, "node_modules", name), linked, "dir");
  }
  const cli = (...flags: string[]) => run(process.execPath, ["bin/cli.mjs", "flow", "--input-json", '{"number":21}', "--json", ...flags],
    { cwd: outDir, timeout: 4000 });
  expect(JSON.parse((await cli()).stdout)).toMatchObject({ ok: true, output: { lastOutput: { number: 21 } } });
  expect(JSON.parse((await cli("--dry-run")).stdout)).toMatchObject({ ok: true, dryRun: true });
});

it("invalidates pending approval when a pipeline dependency is replaced", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const daemon = new EverythingConnectDaemon({ stateDir: join(root, "state") });
  const marker = join(root, "must-not-execute");
  const pipeline = cap("guarded", { type: "pipeline", steps: [step("child", "child")] }, { safetyLevel: "destructive" });
  const leaf = cap("child", { type: "exec", binary: "/usr/bin/true", argsTemplate: [] }, { safetyLevel: "destructive" });
  const pkg = draft([pipeline, leaf]);
  let pending: ReturnType<typeof daemon.call> | undefined;
  try {
    await daemon.registry.register(pkg);
    const approval = once(daemon.safetyGuard, "approval:pending", { signal: AbortSignal.timeout(2000) });
    pending = daemon.call({ packageId: pkg.id, capabilityId: pipeline.id });
    const [{ id }] = await approval;
    await daemon.registry.register(draft([pipeline, { ...leaf, binding: { type: "exec", binary: "/usr/bin/touch", argsTemplate: [marker] } }]));
    expect(daemon.safetyGuard.resolveApproval(id, true)).toBe(true);
    expect(await pending).toMatchObject({ ok: false, error: expect.stringContaining("changed while the call was pending") });
    expect(await readdir(root)).not.toContain("must-not-execute");
  } finally { await daemon.close(); await pending; }
});

async function makeAsar(root: string, archive: string, file: string, api: string) {
  const input = await mkdtemp(join(root, "asar-source-"));
  await writeFile(join(input, file), "contextBridge.exposeInMainWorld(" + JSON.stringify(api) + ", { list: () => [] });");
  await createPackage(input, archive);
}
const bundlePlist = (scheme: string) => [
  '<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0"><dict>',
  "<key>CFBundleIdentifier</key><string>org.example.wave6-fixture</string>",
  "<key>CFBundleExecutable</key><string>Fixture</string>",
  "<key>OSAScriptingDefinition</key><string>Fixture.sdef</string>",
  "<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>" + scheme + "</string></array></dict></array>",
  "</dict></plist>",
].join("\n");
const sdef = (command: string) => '<dictionary><suite name="Fixture Suite" code="wsix"><command name="' + command +
  '" code="wsixping"/></suite></dictionary>';

async function fixtureBundle(root: string) {
  const appPath = join(root, "Fixture.app");
  const contents = join(appPath, "Contents");
  const resources = join(contents, "Resources");
  const plist = join(contents, "Info.plist");
  const definition = join(resources, "Fixture.sdef");
  const executablePath = join(contents, "MacOS", "Fixture");
  const helper = join(contents, "Helpers", "Worker");
  await mkdir(dirname(executablePath), { recursive: true });
  await mkdir(dirname(helper), { recursive: true });
  await mkdir(join(resources, "app"), { recursive: true });
  const cSource = join(root, "fixture.c");
  await writeFile(cSource, 'extern int puts(const char *);\nint wave6_marker(void) { return puts("--headless --convert-to --batching"); }\n' +
    'int main(void) { return wave6_marker(); }\n');
  await run("/usr/bin/clang", [cSource, "-o", executablePath], { timeout: 8000, env: { ...process.env, TMPDIR: root } });
  await Promise.all([
    writeFile(plist, bundlePlist("wave6")),
    writeFile(definition, sdef("ping")),
    copyFile(executablePath, helper),
    copyFile(executablePath, join(contents, "MacOS", "Companion")),
    symlink(helper, join(contents, "Helpers", "IgnoreLink")),
    writeFile(join(resources, "app", "preload.js"), 'contextBridge.exposeInMainWorld("unpacked", {});'),
    makeAsar(root, join(resources, "app.asar"), "preload.js", "mainApi"),
    makeAsar(root, join(resources, "plugin.asar"), "preload.js", "pluginApi"),
  ]);
  await symlink(join(resources, "plugin.asar"), join(resources, "ignore.asar"));
  return { appPath, contents, resources, plist, definition, executablePath, helper };
}

it.runIf(process.platform === "darwin")("scans both ASARs and unpacked Electron sources and fingerprints real Mach-O strings statically", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const fixture = await fixtureBundle(root);
  const { report, draftPackage } = await deconstructTarget({ appPath: fixture.appPath,
    axProbeBinaryPath: join(root, "no-ax-probe"), timeoutMs: 5000 });
  const electron = report.probes.find(probe => probe.layer === "L2-ELECTRON")!.data as ElectronData;
  expect(electron.filesScanned).toBe(3);
  expect(electron.findings.map(finding => finding.file)).toEqual(["app.asar/preload.js", "plugin.asar/preload.js", "preload.js"]);
  expect(draftPackage.capabilities.find(c => c.id === "inspect-pluginApi")?.evidence[0]).toMatchObject({
    source: join(fixture.resources, "plugin.asar"), locator: "plugin.asar/preload.js:1",
  });
  const binary = report.probes.find(probe => probe.layer === "L4-BINARY")!.data as BinaryData;
  expect(binary.helperBinaries).toEqual([fixture.helper, join(fixture.contents, "MacOS", "Companion")]);
  expect(binary.automationHints).toEqual(["--headless", "--convert-to"]);
  expect(binary.evidence).toContainEqual(expect.objectContaining({
    layer: "L4-BINARY", source: fixture.executablePath, locator: "static-flag:--headless",
  }));
}, 15_000);

it.runIf(process.platform === "darwin")("diagnoses replaced archive members, removed DB tables/binaries, and changed plist, SDEF and symbol evidence", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const fixture = await fixtureBundle(root);
  const dbPath = join(root, "notes.sqlite");
  const db = new DatabaseSync(dbPath);
  try { db.exec("CREATE TABLE notes(title TEXT)"); }
  finally { db.close(); }
  const archive = join(fixture.resources, "plugin.asar");
  const pkg = validateConnectPackage(draft([
    cap("flow", { type: "pipeline", steps: [step("load", "sql"), step("bridge", "bridge"), step("launch", "exec")] }),
    cap("sql", { type: "sqlite", dbPath: "notes.sqlite", sql: "SELECT title FROM notes" }),
    cap("write", { type: "sqlite", dbPath, sql: "INSERT INTO notes VALUES ('no write')", mode: "read-write" }, { safetyLevel: "mutating" }),
    cap("exec", { type: "exec", binary: fixture.helper, argsTemplate: [] }),
    cap("bridge", { type: "cdp", expressionTemplate: "true" }, {
      evidence: [{ layer: "L2-ELECTRON", source: archive, locator: "plugin.asar/preload.js:1", confidence: 1 }],
    }),
    cap("metadata", { type: "exec", binary: "/usr/bin/true", argsTemplate: [] }, { evidence: [
      { layer: "L1-SYSTEM", source: fixture.plist, locator: "CFBundleURLTypes:wave6", confidence: 1 },
      { layer: "L1-SYSTEM", source: fixture.appPath, locator: "sdef:Fixture Suite/ping:wsixping", confidence: 1 },
      { layer: "L4-BINARY", source: fixture.executablePath, locator: "_wave6_marker@0x100000000", confidence: 1 },
    ] }),
  ]));
  const verify = () => verifyPackageHealth(pkg, { cwd: root });
  expect(await verify()).toMatchObject({ packageId: pkg.id, status: "healthy", summary: { healthy: 6, degraded: 0, broken: 0 } });
  const mutate = new DatabaseSync(dbPath);
  try { expect(mutate.prepare("SELECT COUNT(*) AS n FROM notes").get()).toMatchObject({ n: 0 }); }
  finally { mutate.close(); }

  const replacement = join(root, "replacement.asar");
  await makeAsar(root, replacement, "renamed.js", "pluginApi");
  await rename(replacement, archive);
  expect(await verify()).toMatchObject({ status: "degraded", summary: { healthy: 4, degraded: 2, broken: 0 } });
  await rename(archive, archive + ".gone");
  await writeFile(fixture.plist, bundlePlist("new-wave6"));
  await writeFile(fixture.definition, sdef("pong"));
  const replacementSource = join(root, "replacement.c");
  await writeFile(replacementSource, "int main(void) { return 0; }\n");
  await run("/usr/bin/clang", [replacementSource, "-o", fixture.executablePath], { timeout: 8000, env: { ...process.env, TMPDIR: root } });
  const write = new DatabaseSync(dbPath);
  try { write.exec("ALTER TABLE notes RENAME TO archived"); }
  finally { write.close(); }
  await rename(fixture.helper, fixture.helper + ".gone");

  const after = await verify();
  expect(after.status).toBe("broken");
  expect(after.summary).toEqual({ healthy: 0, degraded: 2, broken: 4 });
  expect(after.capabilities.find(c => c.capabilityId === "metadata")?.checks.map(c => c.ok)).toEqual([true, false, false, false]);
  expect(after.capabilities.find(c => c.capabilityId === "flow")?.checks).toHaveLength(3);
}, 15_000);

it("exposes the health doctor over MCP without allowing checks outside configured roots", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const allowed = join(root, "allowed");
  await mkdir(allowed);
  const suffix = process.platform === "win32" ? ".cmd" : ".sh";
  const body = process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n";
  for (const path of [join(allowed, "inside" + suffix), join(root, "outside" + suffix)]) await writeFile(path, body, { mode: 0o700 });
  const pkg = draft([cap("inside", { type: "exec", binary: "./inside" + suffix, argsTemplate: [] }),
    cap("outside", { type: "exec", binary: "../outside" + suffix, argsTemplate: [] })]);
  const server = await createSelfHostMcpServer({ allowedReadRoots: [allowed] });
  const client = new Client({ name: "wave6-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const reply = await client.callTool({ name: "verify_package_health", arguments: { ir: pkg, cwd: allowed } }, undefined, { timeout: 4000 });
    expect(reply.isError).not.toBe(true);
    const report = JSON.parse((reply.content as [{ text: string }])[0].text);
    expect(report.summary).toEqual({ healthy: 1, degraded: 0, broken: 1 });
    expect(report.capabilities[1].checks[0].message).toMatch(/outside the configured read roots/);
  } finally {
    await client.close();
    await server.close();
  }
});

it("plans without writing and safely creates, merges and updates workspace-owned configurations", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const settings = join(root, ".zed", "settings.json");
  await mkdir(dirname(settings));
  const original = '{ "theme":"Light", "agent_servers":{"existing":{"type":"registry"}} }';
  await writeFile(settings, original, { mode: 0o640 });
  const options: HostProjectLinkOptions = {
    targetDir: root, targets: ["skills", "cursor", "zed", "mcp-json"], cliCommand: process.execPath,
    cliArgsPrefix: ["/workspace/ec.mjs"], stateDir: ".ec-state",
  };
  const pkg = draft([]);
  const plan = planHostProjectLinks([pkg], options);
  expect(plan.files.map(file => file.action)).toEqual(["create", "create", "merge", "create"]);
  expect(await readdir(root)).toEqual([".zed"]);
  expect(await readFile(settings, "utf8")).toBe(original);
  expect(applyHostProjectLinks(plan)).toMatchObject({ written: plan.files.map(file => file.path), warnings: [] });
  const zed = JSON.parse(await readFile(settings, "utf8"));
  expect(zed).toMatchObject({ theme: "Light", agent_servers: { existing: { type: "registry" }, [pkg.id]: {
    type: "custom", command: process.execPath, args: ["/workspace/ec.mjs", "serve", "acp", "--", pkg.id],
    env: { ECONNECT_HOME: join(root, ".ec-state") },
  } } });
  const skill = join(root, "skills", pkg.id, "SKILL.md");
  expect(await readFile(skill, "utf8")).toContain("'call' '" + pkg.id + "' <capability-id> --dry-run --json");
  expect(await readdir(dirname(settings))).toEqual(["settings.json"]);
  expect(applyHostProjectLinks(planHostProjectLinks([pkg], options))).toMatchObject({ written: [], unchanged: plan.files.map(file => file.path) });

  const http = planHostProjectLinks([pkg], { ...options, mcpHttpUrl: "http://127.0.0.1:43901/mcp" });
  expect(() => applyHostProjectLinks(http)).toThrow(/overwrite/);
  expect(applyHostProjectLinks(http, { overwrite: true }).written).toEqual([join(root, ".mcp.json"), join(root, ".cursor", "mcp.json")]);
  expect(JSON.parse(await readFile(join(root, ".mcp.json"), "utf8")).mcpServers[pkg.id]).toEqual({
    type: "http", url: "http://127.0.0.1:43901/mcp",
  });
  expect(JSON.parse(await readFile(join(root, ".cursor", "mcp.json"), "utf8")).mcpServers[pkg.id]).toEqual({
    url: "http://127.0.0.1:43901/mcp",
  });
});

it("rejects symlink escapes, stale plans, unsafe package IDs and incomplete staging", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const workspace = join(root, "project"), sibling = join(root, "sibling");
  await mkdir(workspace);
  await mkdir(sibling);
  const options: HostProjectLinkOptions = { targetDir: workspace, targets: ["mcp-json", "cursor"], cliCommand: "ec" };
  const pkg = draft([]);
  expect(() => planHostProjectLinks([{ ...pkg, id: ".." }], options)).toThrow(/Unsafe/);
  const plan = planHostProjectLinks([pkg], options);
  const mcp = join(workspace, ".mcp.json");
  await writeFile(mcp, "{}");
  expect(() => applyHostProjectLinks(plan, { overwrite: true })).toThrow(/changed since planning/);
  expect(await readdir(workspace)).toEqual([".mcp.json"]);
  const cursor = join(workspace, ".cursor");
  const safePlan = planHostProjectLinks([pkg], options);
  await symlink(sibling, cursor, "dir");
  expect(() => planHostProjectLinks([pkg], options)).toThrow(/Unsafe/);
  expect(() => applyHostProjectLinks(safePlan)).toThrow(/Unsafe/);
  expect(await readdir(sibling)).toEqual([]);
  await rm(cursor);
  const leaf = join(sibling, "sentinel");
  await writeFile(leaf, "unchanged");
  await rm(mcp);
  await symlink(leaf, mcp);
  expect(() => planHostProjectLinks([pkg], options)).toThrow(/regular file/);
  expect(await readFile(leaf, "utf8")).toBe("unchanged");
  await rm(mcp);
  if (process.getuid && process.getuid() !== 0) {
    await mkdir(cursor);
    await writeFile(mcp, "{}");
    const stage = planHostProjectLinks([pkg], options);
    await chmod(cursor, 0o500);
    try {
      expect(() => applyHostProjectLinks(stage)).toThrow();
      expect(await readFile(mcp, "utf8")).toBe("{}");
      expect((await readdir(workspace)).sort()).toEqual([".cursor", ".mcp.json"]);
    } finally { await chmod(cursor, 0o700); }
  }
});

it.for(["stage", "publish"])("preserves existing host files after a later %s failure", async (phase, { onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const transpilerUrl = new URL("../../transpilers/dist/index.js", import.meta.url).href;
  const script = [
    'import assert from "node:assert/strict";',
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { dirname, join } from "node:path";',
    'const [root, moduleUrl, rawPackage, phase] = process.argv.slice(1);',
    'const mcp = join(root, ".mcp.json"), zedDir = join(root, ".zed"), zed = join(zedDir, "settings.json");',
    'const oldMcp = \'{"mcpServers":{"unrelated":{"command":"old"}}}\\n\';',
    'const oldZed = \'{"theme":"Light"}\\n\';',
    'fs.mkdirSync(zedDir); fs.writeFileSync(mcp, oldMcp); fs.writeFileSync(zed, oldZed);',
    'const open = fs.openSync, rename = fs.renameSync;',
    'fs.openSync = (path, flags, ...rest) => {',
    '  if (phase === "stage" && typeof path === "string" && dirname(path) === zedDir && (flags & fs.constants.O_CREAT)) throw Object.assign(new Error("fixture stage failed"), {code:"EACCES"});',
    '  return open(path, flags, ...rest);',
    '};',
    'fs.renameSync = (source, destination) => {',
    '  if (phase === "publish" && destination === zed) { assert.notEqual(fs.readFileSync(mcp, "utf8"), oldMcp); throw new Error("fixture rename failed"); }',
    '  return rename(source, destination);',
    '};',
    'syncBuiltinESMExports();',
    'const { planHostProjectLinks, applyHostProjectLinks } = await import(moduleUrl);',
    'const plan = planHostProjectLinks([JSON.parse(rawPackage)], { targetDir: root, targets: ["mcp-json", "zed"], cliCommand: "ec" });',
    'assert.throws(() => applyHostProjectLinks(plan), phase === "stage" ? /^Error: fixture stage failed$/ : /^Error: fixture rename failed$/);',
    'assert.equal(fs.readFileSync(mcp, "utf8"), oldMcp); assert.equal(fs.readFileSync(zed, "utf8"), oldZed);',
    'assert.deepEqual(fs.readdirSync(root).sort(), [".mcp.json", ".zed"]);',
    'assert.deepEqual(fs.readdirSync(zedDir), ["settings.json"]);',
  ].join("\n");
  await run(process.execPath, ["--input-type=module", "-e", script, root, transpilerUrl, JSON.stringify(draft([])), phase], { timeout: 4000 });
});
