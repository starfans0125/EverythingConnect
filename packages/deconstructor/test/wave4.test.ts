import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DriverDispatcher, SqliteDriver, prepareHttp } from "@everything-connect/drivers";
import { emptyInput, validateConnectPackage, type Capability } from "@everything-connect/ir";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { exportStandalonePackage } from "../../codegen/dist/index.js";
import { getHubTemplate, listHubTemplates, materializeHubTemplate, McpGatewayServer } from "../../transpilers/dist/index.js";
import { captureCdpHttpTraces, deconstructTarget, disassembleMachOSymbol, inspectAppEntitlements,
  inspectSqliteDatabase, synthesizeCapabilitiesFromHttpTraces, type BinaryData } from "../dist/index.js";
import { createSelfHostMcpServer } from "../dist/self-host-mcp.js";

const run = promisify(execFile);
const prefix = fileURLToPath(new URL("../../../.econnect-wave4-", import.meta.url));
const packages = fileURLToPath(new URL("../../", import.meta.url));
async function scratch(onFinish: (fn: () => Promise<void>) => void) {
  const root = await mkdtemp(prefix);
  onFinish(() => rm(root, { recursive: true, force: true }));
  return root;
}
function sqliteFixture(root: string) {
  const path = join(root, "fixture.sqlite");
  const db = new DatabaseSync(path);
  try { db.exec(`CREATE TABLE "odd""table" (id INTEGER PRIMARY KEY, label TEXT);
    INSERT INTO "odd""table" VALUES (2,'second'), (1,'first'); CREATE TABLE tables (id INTEGER);`); }
  finally { db.close(); }
  return path;
}
function packageWith(...capabilities: Capability[]) {
  return validateConnectPackage({ irVersion: "1.0", id: "wave4", name: "Wave 4", description: "Wave 4 test package",
    version: "1.0.0", sourceType: "custom", sessionStrategy: "stateless", capabilities,
    exposedProtocols: { cli: true, mcp: true, acp: true } });
}

it("binds positional and named SQLite values and enforces read-only and single-statement SQL", async ({ onTestFinished }) => {
  const dbPath = sqliteFixture(await scratch(onTestFinished));
  const driver = new SqliteDriver();
  const execute = (sql: string, args = {}, params?: string[], mode?: "read-write") =>
    driver.execute({ type: "sqlite", sql, dbPath, params, mode }, args);
  const payload = "literal ' quote ; ? -- text";
  const sql = 'SELECT id FROM "odd""table" WHERE label = :label OR label = :label';
  expect(await driver.execute({ type: "sqlite", dbPath: "/does-not-exist/no.sqlite", sql }, { label: payload }, { dryRun: true }))
    .toMatchObject({ ok: true, output: { sql, boundParams: { label: payload }, readOnly: true } });
  expect((await execute(sql, { label: payload })).output).toEqual([]);
  expect((await execute(`/* :ignored */ SELECT '?' AS literal, ? AS bound -- :also_ignored`, { label: payload }, ["label"])).output)
    .toEqual([{ literal: "?", bound: payload }]);
  await expect(execute("SELECT :label")).rejects.toThrow(/Missing template parameter/);
  await expect(execute('WITH c(x) AS (VALUES (1)) DELETE FROM "odd""table" WHERE id IN c')).rejects.toThrow();
  await expect(execute("PRAGMA journal_mode = DELETE")).rejects.toThrow();
  await expect(execute("SELECT 1; SELECT 2")).rejects.toThrow(/exactly one/);
  await expect(execute("SELECT 1; /* trailing comment */ SELECT 2")).rejects.toThrow(/exactly one/);
  expect((await execute('WITH c(x) AS (VALUES (?)) INSERT INTO "odd""table" (label) SELECT x FROM c', { label: payload }, ["label"], "read-write")).output)
    .toEqual({ changes: 1, lastInsertRowid: 3 });
  expect((await execute(sql, { label: payload })).output).toEqual([{ id: 3 }]);
  expect((await execute('PRAGMA table_info("odd""table")')).output).toHaveLength(2);
  const cap: Capability = { id: "list", name: "List", description: "", safetyLevel: "read-only", inputSchema: emptyInput, evidence: [],
    binding: { type: "sqlite", dbPath, sql: "SELECT 1" } };
  expect(packageWith(cap).capabilities[0].binding).toMatchObject({ mode: "read-only" });
  expect(() => packageWith({ ...cap, binding: { type: "sqlite", dbPath, sql: "SELECT 1", mode: "read-write" } })).toThrow(/read-only/i);
});

it("discovers quoted SQLite tables, integrates explicitly supplied paths into L1, and executes Hub read capabilities", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const dbPath = sqliteFixture(root);
  const dir = join(root, "empty-app");
  await mkdir(dir);
  const schema = inspectSqliteDatabase(dbPath);
  expect(schema.tables).toEqual([expect.objectContaining({ name: 'odd"table', columns: [
    expect.objectContaining({ name: "id", primaryKeyOrder: 1 }), expect.objectContaining({ name: "label" }),
  ] }), expect.objectContaining({ name: "tables" })]);
  const { draftPackage, report } = await deconstructTarget({ appPath: dir, sqlitePaths: [dbPath, dbPath] });
  expect(report.probes[0]).toMatchObject({ status: "ok", data: { sqliteDatabases: [schema] } });
  expect(draftPackage.capabilities).toHaveLength(3);
  const pkg = materializeHubTemplate("sqlite-explorer", { dbPath });
  const dispatcher = new DriverDispatcher();
  try {
    expect((await dispatcher.executeCapability(pkg, "list_tables")).output).toEqual([{ name: 'odd"table' }, { name: "tables" }]);
    expect(await dispatcher.executeCapability(pkg, "list_odd-table", { limit: 1, offset: 1 })).toMatchObject({
      ok: true, output: [{ id: 2, label: "second" }], evidenceUsed: [{ layer: "L1-SYSTEM" }],
    });
    expect((await dispatcher.executeCapability(pkg, "get_odd-table", { key: 1 })).output).toEqual([{ id: 1, label: "first" }]);
    expect((await dispatcher.executeCapability(pkg, "list_odd-table", { limit: -1, offset: 0 })).ok).toBe(false);
  } finally { await dispatcher.close(); }
});

it("exports and actually runs a standalone SQLite CLI with Node's built-in driver", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const pkg = materializeHubTemplate("sqlite-explorer", { dbPath: sqliteFixture(root) });
  const outDir = join(root, "standalone");
  await exportStandalonePackage(pkg, { outDir, target: "cli" });
  const manifest = JSON.parse(await readFile(join(outDir, "package.json"), "utf8"));
  expect(manifest.engines.node).toBe(">=24.10");
  expect(manifest.dependencies).not.toHaveProperty("node:sqlite");
  const providers = { ir: ["ajv", "ajv-formats", "yaml", "zod"],
    drivers: ["ws", "@agentclientprotocol/sdk", "@modelcontextprotocol/sdk"] };
  for (const [provider, names] of Object.entries(providers)) for (const name of names) {
    const linked = join(outDir, "node_modules", name);
    await mkdir(dirname(linked), { recursive: true });
    await symlink(join(packages, provider, "node_modules", name), linked, "dir");
  }
  const { stdout } = await run(process.execPath, ["bin/cli.mjs", "list_odd-table", "--limit", "1", "--offset", "0", "--json"],
    { cwd: outDir, timeout: 4000 });
  expect(JSON.parse(stdout)).toMatchObject({ ok: true, output: [{ id: 1, label: "first" }] });
});

it("exposes MCP resources and safety prompts even for empty packages and refreshes catalog entries", async () => {
  const pkg = materializeHubTemplate("macos-notes");
  const gateway = new McpGatewayServer([pkg, packageWith(), { ...pkg, id: "hidden", exposedProtocols: { cli: true, acp: false, mcp: false } }]);
  const client = new Client({ name: "wave4-test", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await gateway.connect(st);
    await client.connect(ct);
    expect(client.getServerCapabilities()).toMatchObject({ resources: { listChanged: true }, prompts: { listChanged: true } });
    expect((await client.listResources()).resources).toHaveLength(6);
    const read = (kind: string) => client.readResource({ uri: "econnect://packages/macos-notes/" + kind });
    expect((await read("ir")).contents).toEqual([{ uri: "econnect://packages/macos-notes/ir", mimeType: "application/json", text: expect.any(String) }]);
    expect((await read("skill")).contents[0]).toMatchObject({ mimeType: "text/markdown", text: expect.stringContaining("Create note") });
    expect((await read("evidence")).contents[0]).toMatchObject({ text: expect.stringContaining("create_note") });
    expect((await client.listPrompts()).prompts.map(prompt => prompt.name)).toEqual(["use-macos-notes", "use-wave4"]);
    const prompt = await client.getPrompt({ name: "use-macos-notes" });
    expect(prompt.messages[0]).toMatchObject({ role: "user", content: { text: expect.stringContaining("macos-notes.create_note") } });
    gateway.updatePackages(pkg);
    expect((await client.listResources()).resources).toHaveLength(3);
    await expect(client.getPrompt({ name: "use-wave4" })).rejects.toThrow(/Unknown prompt/);
  } finally { await client.close(); await gateway.close(); }
});

it("materializes all six Hub recipes, validates JXA source, and runs Git status in an isolated repository", async ({ onTestFinished }) => {
  const cwd = await scratch(onTestFinished);
  expect(listHubTemplates().slice(0, 6).map(template => template.id)).toEqual([
    "macos-notes", "macos-finder", "macos-clipboard-notify", "macos-safari-tabs", "git-essentials", "sqlite-explorer",
  ]);
  expect(getHubTemplate("sqlite-explorer")?.parameters).toEqual(["dbPath"]);
  const dispatcher = new DriverDispatcher();
  try {
    for (const template of listHubTemplates().filter(t => t.platform === "darwin")) {
      const pkg = materializeHubTemplate(template.id);
      for (const cap of pkg.capabilities) if (cap.binding.type === "applescript") {
        expect(() => new Function("ecInputs", cap.binding.type === "applescript" ? cap.binding.scriptTemplate : "")).not.toThrow();
      }
    }
    const gitOptions = { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: join(cwd, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1" } };
    await run("git", ["init", "-q", "-b", "fixture"], gitOptions);
    await writeFile(join(cwd, "sample.txt"), "original\n");
    await run("git", ["add", "sample.txt"], gitOptions);
    await run("git", ["-c", "user.name=Wave4", "-c", "user.email=wave4@example.invalid", "-c", "commit.gpgSign=false",
      "commit", "-qm", "fixture commit"], gitOptions);
    await writeFile(join(cwd, "sample.txt"), "changed\n");
    const git = materializeHubTemplate("git-essentials", { cwd });
    expect(await dispatcher.executeCapability(git, "status")).toMatchObject({ ok: true, rawText: expect.stringMatching(/^## fixture/) });
    expect(await dispatcher.executeCapability(git, "recent_log")).toMatchObject({ ok: true, rawText: expect.stringContaining("fixture commit") });
    expect(await dispatcher.executeCapability(git, "diff_stat")).toMatchObject({ ok: true, rawText: expect.stringContaining("sample.txt") });
    expect(await dispatcher.executeCapability(git, "branch_list")).toMatchObject({ ok: true, rawText: expect.stringMatching(/^fixture\t/) });
    const clipboard = materializeHubTemplate("macos-clipboard-notify");
    expect(await dispatcher.executeCapability(clipboard, "write_clipboard", { text: "never touch pasteboard in test" }, { dryRun: true }))
      .toMatchObject({ ok: true, output: { binary: "/usr/bin/pbcopy", args: [], stdinParam: "text" } });
    const writer = clipboard.capabilities.find(cap => cap.id === "write_clipboard")!;
    if (writer.binding.type !== "exec") throw new Error("Expected clipboard exec binding");
    const piped = packageWith({ ...writer, binding: { ...writer.binding, binary: process.execPath, argsTemplate: ["-e", "process.stdin.pipe(process.stdout)"] } });
    expect(await dispatcher.executeCapability(piped, writer.id, { text: "$5; plain text\n" })).toMatchObject({ ok: true, rawText: "$5; plain text\n" });
  } finally { await dispatcher.close(); }
});

it.skipIf(process.platform !== "darwin")("inspects signed fixture entitlements and disassembles an exported Mach-O symbol", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const source = join(root, "fixture.m"), binary = join(root, "fixture"), plist = join(root, "entitlements.plist");
  await writeFile(source, `#import <Foundation/Foundation.h>
    @interface ECWave4Fixture : NSObject
    - (int)publicNumber:(int)value;
    @end
    @implementation ECWave4Fixture
    - (int)publicNumber:(int)value { return value + 9; }
    @end
    __attribute__((noinline)) int wave4_add(int n) { return n + 3; }
    int main(void) { return wave4_add(2); }`);
  await writeFile(plist, `<?xml version="1.0"?><plist version="1.0"><dict>
    <key>com.apple.security.app-sandbox</key><true/>
    <key>com.apple.security.application-groups</key><array><string>group.com.example.wave4</string></array>
    <key>com.apple.security.network.client</key><true/>
    <key>com.apple.security.temporary-exception.mach-lookup.global-name</key><array><string>com.example.wave4.service</string></array>
    </dict></plist>`);
  await run("/usr/bin/clang", ["-O0", source, "-framework", "Foundation", "-o", binary],
    { timeout: 10_000, env: { ...process.env, TMPDIR: root } });
  await run("/usr/bin/codesign", ["--force", "--sign", "-", "--entitlements", plist, binary], { timeout: 4000 });
  expect(await inspectAppEntitlements(binary)).toMatchObject({ sandboxed: true, applicationGroups: ["group.com.example.wave4"],
    machLookupServices: ["com.example.wave4.service"], network: { client: true, server: false } });
  const assembly = await disassembleMachOSymbol(binary, "wave4_add", 2);
  expect(assembly).toMatchObject({ symbol: "_wave4_add", address: expect.stringMatching(/^0x[0-9a-f]+$/),
    truncated: true, evidence: { layer: "L4-BINARY" } });
  expect(assembly.evidence.locator).toBe(assembly.symbol + "@" + assembly.address);
  await expect(disassembleMachOSymbol(binary, "not_an_export")).rejects.toThrow(/export not found/);
  const { report } = await deconstructTarget({ appPath: binary });
  expect((report.probes[3].data as BinaryData).objc).toMatchObject({ classes: ["ECWave4Fixture"], selectors: ["publicNumber:"] });
  const dispatcher = new DriverDispatcher();
  try {
    expect(await dispatcher.executeCapability(packageWith({ id: "inspect", name: "Inspect", description: "", evidence: [],
      inputSchema: emptyInput, safetyLevel: "read-only", binding: { type: "l4-hook", pluginId: "macho-inspector", symbolOrOffset: "wave4_add",
        signature: { executablePath: binary } } }), "inspect")).toMatchObject({ ok: true, output: { address: assembly.address } });
  } finally { await dispatcher.close(); }
}, 20_000);

it("captures bounded CDP traffic shapes, strips credentials, and creates disabled HTTP drafts", async () => {
  let port = 0;
  const events: string[] = [];
  const http = createServer((_, res) => res.end(JSON.stringify([{ id: "fixture", type: "page", url: `http://127.0.0.1:${port}/`,
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/fixture` }])));
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", socket => socket.on("message", raw => {
    const cmd = JSON.parse(raw.toString());
    events.push(cmd.method);
    const send = (value: unknown) => socket.send(JSON.stringify(value));
    send({ id: cmd.id, result: cmd.method === "Network.getResponseBody" ? { body: '{"items":[{"name":"private-name"}],"token":"secret"}' } : {} });
    if (cmd.method !== "Network.enable") return;
    const origin = `http://127.0.0.1:${port}`;
    send({ method: "Network.requestWillBeSent", params: { requestId: "ignored", type: "XHR", request: { url: "https://example.com/api", method: "GET" } } });
    send({ method: "Network.requestWillBeSent", params: { requestId: "1", type: "Fetch", request: {
      url: origin + "/widgets/123?limit=4&api_key=secret", method: "POST",
      headers: { Authorization: "Bearer secret", Cookie: "x=secret", "X-Api-Key": "secret", "Content-Type": "application/json" },
      postData: '{"name":"private-name","password":"secret"}',
    } } });
    send({ method: "Network.responseReceived", params: { requestId: "1", response: { status: 201, mimeType: "application/json", url: origin + "/widgets/123" } } });
    send({ method: "Network.loadingFinished", params: { requestId: "1", encodedDataLength: 64 } });
  }));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const addr = http.address();
  if (!addr || typeof addr === "string") throw new Error("No CDP fixture address");
  port = addr.port;
  try {
    const traces = await captureCdpHttpTraces({ port, durationMs: 500, maxRequests: 1 });
    expect(events).toEqual(["Network.enable", "Network.getResponseBody", "Network.disable"]);
    expect(traces).toMatchObject([{ route: "/widgets/{{id}}", responseStatus: 201, responseSchema: {
      properties: { items: { type: "array" } },
    } }]);
    const pkg = synthesizeCapabilitiesFromHttpTraces(traces);
    expect(JSON.stringify({ pkg, traces })).not.toMatch(/secret|api_key|password|private-name|Authorization|Cookie/);
    expect(pkg.exposedProtocols).toEqual({ cli: false, mcp: false, acp: false });
    const [cap] = pkg.capabilities;
    expect(cap).toMatchObject({ safetyLevel: "mutating", evidence: [{ layer: "L2-ELECTRON", locator: "POST /widgets/{{id}}" }] });
    if (cap.binding.type !== "http") throw new Error("Expected synthesized HTTP capability");
    const request = prepareHttp(cap.binding, { id: "5", limit: 2, body: { name: "example" } }, cap.inputSchema);
    expect(request.url.href).toBe(`http://127.0.0.1:${port}/widgets/5?limit=2`);
    expect(request.body).toBe('{"name":"example"}');
  } finally {
    for (const client of ws.clients) client.terminate();
    await new Promise<void>(resolve => ws.close(() => resolve()));
    await new Promise<void>(resolve => http.close(() => resolve()));
  }
});

it("keeps self-host inspection inside configured roots and CDP disabled by default", async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished);
  const dbPath = sqliteFixture(root);
  const server = await createSelfHostMcpServer({ allowedReadRoots: [root] });
  const client = new Client({ name: "wave4-selfhost", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(st);
    await client.connect(ct);
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(expect.arrayContaining([
      "inspect_app_entitlements", "inspect_sqlite_schema", "disassemble_binary_symbol", "capture_and_synthesize_cdp",
    ]));
    const schema = await client.callTool({ name: "inspect_sqlite_schema", arguments: { dbPath } });
    expect(schema.isError).not.toBe(true);
    expect(JSON.stringify(schema.content)).not.toContain("second");
    expect((await client.callTool({ name: "inspect_sqlite_schema", arguments: { dbPath: process.execPath } })).isError).toBe(true);
    expect((await client.callTool({ name: "capture_and_synthesize_cdp", arguments: { port: 9222 } })).isError).toBe(true);
  } finally { await client.close(); await server.close(); }
});

it("merges UUID and numeric route samples without retaining values or enabling protocols", () => {
  const origin = "https://example.invalid";
  const drafts = synthesizeCapabilitiesFromHttpTraces([
    { method: "GET", url: origin + "/widgets/123?limit=3&session=private" },
    { method: "GET", url: origin + "/widgets/e45674d6-87bf-46eb-9a00-48575f5deb08?limit=4" },
    { method: "DELETE", url: origin + "/widgets/222", responseStatus: 204 },
    { method: "POST", url: origin + "/ignored", responseStatus: 401 },
    { method: "GET", url: "https://other.invalid/ignored" },
  ], { allowedOrigins: [origin] });
  expect(drafts.capabilities).toHaveLength(2);
  expect(drafts.capabilities.map(cap => cap.safetyLevel).sort()).toEqual(["destructive", "read-only"]);
  const get = drafts.capabilities.find(cap => cap.safetyLevel === "read-only")!;
  expect(get.binding).toMatchObject({ urlTemplate: origin + "/widgets/{{id}}" });
  expect(get.inputSchema.properties).toMatchObject({ limit: { type: "integer" } });
  expect(JSON.stringify(drafts)).not.toMatch(/private|e45674d6|other\.invalid|\/ignored/);
});
