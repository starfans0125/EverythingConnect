import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { dirname, join, relative } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { AGENT_METHODS, CLIENT_METHODS, PROTOCOL_VERSION, client as acpClient, ndJsonStream } from "@agentclientprotocol/sdk";
import { DriverDispatcher, inspectPlistFile, isValidAxSelector, plistCapabilities, PlistDriver, resolveAxProbe } from "@everything-connect/drivers";
import { emptyInput, evaluatePipelineCondition, validateConnectPackage, type Capability, type ConnectPackage,
  type JsonSchema } from "@everything-connect/ir";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, type TestContext } from "vitest";
import { exportStandalonePackage } from "../../codegen/dist/index.js";
import { deconstructTarget, L3AxProbe, synthesizeCapabilityInput, verifyPackageContracts, verifyPackageHealth,
  type SystemData } from "../../deconstructor/dist/index.js";
import { createSelfHostMcpServer } from "../../deconstructor/dist/self-host-mcp.js";
import { AcpGatewayAgent, exportOpenApiSpec, ingestCli, ingestMcp, ingestOpenApi, McpGatewayServer, OpenApiGatewayServer } from "../dist/index.js";

const rootPrefix = fileURLToPath(new URL("../../../.econnect-wave10-", import.meta.url));
const packages = fileURLToPath(new URL("../../", import.meta.url));
const run = promisify(execFile);
const timeout = 5000;
const capability = (id: string, binding: Capability["binding"], safetyLevel: Capability["safetyLevel"] = "read-only",
  inputSchema = emptyInput): Capability => ({ id, binding, safetyLevel, inputSchema, name: id, description: "", evidence: [] });
const pkg = (capabilities: Capability[], id = "wave10"): ConnectPackage => validateConnectPackage({
  irVersion: "1.0", sourceType: "custom", id, name: "Wave 10", description: "Wave 10 fixture", version: "0.5.0",
  sessionStrategy: "daemon-pooled", exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true }, capabilities,
});
const transport = (input: PassThrough, output: PassThrough) => ndJsonStream(
  Writable.toWeb(output), Readable.toWeb(input) as ReadableStream<Uint8Array>);
const post = (body: unknown, headers?: Record<string, string>): RequestInit => ({
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
});
async function scratch({ onTestFinished }: TestContext) {
  const root = await mkdtemp(rootPrefix);
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function binaryPlist(root: string) {
  const path = join(root, "vault.plist");
  await writeFile(path, JSON.stringify({ enabled: true, rate: 1.25, retries: 987654, profiles: [{ secret: "wave10-private-value" }] }));
  await run("/usr/bin/plutil", ["-convert", "binary1", "--", path], { timeout });
  expect((await readFile(path)).subarray(0, 8).toString()).toBe("bplist00");
  return path;
}
const jsonTool = (value: unknown) => {
  const reply = value as { content: [{ text: string }]; isError?: boolean };
  expect(reply.isError).not.toBe(true);
  return JSON.parse(reply.content[0].text);
};

it("round-trips a real CLI through MCP, ACP and a live authenticated OpenAPI listener", async context => {
  const root = await scratch(context);
  const entryFile = join(root, "fixture.mjs");
  await writeFile(entryFile, [
    'const [command, flag, value] = process.argv.slice(2);',
    'if (command === "--help") console.log("Usage: fixture <command>\\nCommands:\\n  show  Show a value");',
    'else if (command === "show" && flag === "--help") console.log("Usage: fixture show --label <VALUE>\\nOptions:\\n  --label <VALUE>  Value to show");',
    'else if (command === "show" && flag === "--label") console.log(JSON.stringify({ label: value }));',
    'else process.exitCode = 2;',
  ].join("\n"));
  const cli = await ingestCli(process.execPath, { id: "fixture", entryFile });
  const original = cli.capabilities.find(cap => cap.id === "show")!;
  const value = validateConnectPackage({ ...cli, exposedProtocols: { ...cli.exposedProtocols, openapi: true },
    capabilities: [{ ...original, safetyLevel: "read-only", inputSchema: { ...original.inputSchema,
      $defs: { label: { type: "string", minLength: 1 } },
      properties: { label: { type: "string", $ref: "#/$defs/label", "x-ec-flag": "--label" } },
    }, outputSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] } }] });
  const mcp = new McpGatewayServer(value);
  const acp = new AcpGatewayAgent(value);
  const gateway = new OpenApiGatewayServer(value, { bearerToken: "wave10-fixture-token" });
  const mcpConnection = new McpClient({ name: "wave10", version: "1" });
  const dispatcher = new DriverDispatcher();
  const fromClient = new PassThrough(), fromAgent = new PassThrough();
  const updates: string[] = [];
  const acpConnection = acpClient().onNotification(CLIENT_METHODS.session_update, ({ params: { update } }) => {
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") updates.push(update.content.text);
  }).connect(transport(fromAgent, fromClient));
  const agentConnection = acp.start(transport(fromClient, fromAgent));
  try {
    const headers = { authorization: "Bearer wave10-fixture-token" };
    const mcpListener = await mcp.listen();
    await mcpConnection.connect(new StreamableHTTPClientTransport(new URL(mcpListener.url)));
    const tool = await mcpConnection.callTool({ name: "show", arguments: { label: "from-mcp" } }, undefined, { timeout });
    expect(tool.structuredContent).toEqual({ label: "from-mcp" });
    expect((await ingestMcp({ transport: "http", endpoint: mcpListener.url, timeoutMs: timeout })).capabilities[0].id).toBe("show");
    const opts = () => ({ cancellationSignal: AbortSignal.timeout(timeout) });
    await acpConnection.agent.request(AGENT_METHODS.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }, opts());
    const { sessionId } = await acpConnection.agent.request(AGENT_METHODS.session_new, { cwd: root, mcpServers: [] }, opts());
    expect(await acpConnection.agent.request(AGENT_METHODS.session_prompt, { sessionId,
      prompt: [{ type: "text", text: "/show {\"label\":\"from-acp\"}" }] }, opts())).toMatchObject({ stopReason: "end_turn" });
    expect(JSON.parse(updates.join("").slice(8, -4))).toMatchObject({ ok: true, output: { label: "from-acp" } });

    const listener = await gateway.listen();
    const endpoint = listener.url + "/capabilities/show";
    expect((await fetch(listener.specUrl)).status).toBe(401);
    expect((await fetch(endpoint, post({ label: "x" }, { authorization: "Bearer wrong" }))).status).toBe(401);
    expect((await fetch(endpoint, post({ label: "x" }, { ...headers, origin: "https://example.com" }))).status).toBe(403);
    const badHost = await new Promise<number | undefined>((resolve, reject) => {
      request(listener.specUrl, { headers: { ...headers, host: "localhost:" + listener.port } },
        reply => { reply.resume(); resolve(reply.statusCode); }).once("error", reject).end();
    });
    expect(badHost).toBe(403);
    expect(await (await fetch(listener.url + "/health", { headers })).json()).toEqual({ ok: true, operations: 1 });
    const spec = await (await fetch(listener.specUrl, { headers })).json();
    expect(spec).toMatchObject({ openapi: "3.1.0", servers: [{ url: listener.url }], security: [{ bearerAuth: [] }],
      components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
      paths: { "/capabilities/show": { post: { operationId: "show", "x-ec-binding-type": "exec", "x-ec-safety-level": "read-only" } } } });
    expect(JSON.stringify(spec)).not.toContain("wave10-fixture-token");
    const http = ingestOpenApi(JSON.stringify(spec));
    expect(await dispatcher.executeCapability(http, "show", { body: { label: "from-http" }, bearerToken: "wave10-fixture-token" }))
      .toMatchObject({ ok: true, output: { label: "from-http" } });
    expect(await (await fetch(endpoint, post({ label: "preview" }, { ...headers, "x-ec-dry-run": "true" }))).json())
      .toMatchObject({ ok: true, dryRun: true, output: { args: [entryFile, "show", "--label", "preview"] } });
    expect(await (await fetch(endpoint, post({ label: "envelope" }, { ...headers, "x-ec-envelope": "true" }))).json())
      .toMatchObject({ ok: true, output: { label: "envelope" } });
    expect((await fetch(endpoint, post({ label: "" }, headers))).status).toBe(400);
    expect((await fetch(endpoint, post({ label: "x".repeat(1024 * 1024) }, headers))).status).toBe(413);
    expect((await fetch(endpoint, { ...post({}, headers), body: '{"label":"valid","__proto__":{"polluted":true}}' })).status).toBe(400);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const invalidResult = { ...value, id: "invalid", capabilities: [{ ...value.capabilities[0],
      outputSchema: { type: "object", required: ["missing"] } }] };
    gateway.updatePackages([value, invalidResult, { ...value, id: "disabled", exposedProtocols: cli.exposedProtocols }]);
    expect((await fetch(endpoint, post({ label: "x" }, headers))).status).toBe(404);
    expect((await fetch(listener.url + "/capabilities/invalid.show", post({ label: "x" }, headers))).status).toBe(502);
    expect(Object.keys(gateway.spec().paths)).toEqual(["/capabilities/fixture.show", "/capabilities/invalid.show"]);
    expect(Object.keys(exportOpenApiSpec({ ...value, exposedProtocols: cli.exposedProtocols }).paths)).toEqual(["/capabilities/show"]);
  } finally {
    acpConnection.close(); agentConnection.close();
    fromClient.destroy(); fromAgent.destroy();
    await Promise.all([dispatcher.close(), mcpConnection.close(), mcp.close(), acp.close(), gateway.close()]);
  }
}, 20_000);

it.skipIf(process.platform !== "darwin")("inspects and edits a real binary plist without exposing values in schema reports", async context => {
  const root = await scratch(context);
  const plistPath = await binaryPlist(root);
  const schema = await inspectPlistFile(plistPath);
  expect(schema).toMatchObject({ plistPath, format: "binary", rootType: "object", entryCount: 4, truncated: false });
  expect(schema.entries).toEqual(expect.arrayContaining([
    { keyPath: "profiles", valueType: "array", containerSize: 1 }, { keyPath: "profiles.0.secret", valueType: "string" },
    { keyPath: "retries", valueType: "integer" }, { keyPath: "rate", valueType: "number" },
  ]));
  expect(JSON.stringify(schema)).not.toMatch(/wave10-private-value|987654|1\.25/);
  const { report, draftPackage } = await deconstructTarget({ appPath: root, plistPaths: [plistPath] });
  expect((report.probes[0].data as SystemData).plistFiles).toEqual([schema]);
  expect(draftPackage.capabilities.find(cap => cap.id === "plist-get-enabled")).toMatchObject({
    safetyLevel: "read-only", evidence: [{ layer: "L1-SYSTEM", locator: "plist:enabled" }],
  });
  expect(await verifyPackageHealth(draftPackage)).toMatchObject({ status: "healthy" });
  const driver = new PlistDriver();
  const binding = { type: "plist", plistPath: "vault.plist" } as const;
  expect(await driver.execute(binding, {}, { cwd: root })).toMatchObject({ ok: true, output: { enabled: true, retries: 987654 } });
  expect(await driver.execute({ ...binding, keyPath: "profiles.0.secret" }, {}, { cwd: root }))
    .toEqual({ ok: true, output: { keyPath: "profiles.0.secret", exists: true, value: "wave10-private-value" } });
  const set = { ...binding, mode: "read-write", operation: "set", keyPath: "enabled", valueParam: "value" } as const;
  expect(await driver.execute({ ...set, plistPath: "nonexistent.plist" }, { value: false }, { cwd: root, dryRun: true }))
    .toMatchObject({ ok: true, output: { driver: "plist", operation: "set", mode: "read-write" } });
  await expect(driver.execute(set, {}, { cwd: root, dryRun: true })).rejects.toThrow(/Missing template parameter/);
  expect(await driver.execute(set, { value: false }, { cwd: root })).toMatchObject({ output: { updated: true, operation: "set" } });
  expect(await driver.execute({ ...binding, keyPath: "enabled" }, {}, { cwd: root })).toMatchObject({ output: { value: false } });
  expect(await driver.execute({ ...binding, mode: "read-write", operation: "delete", keyPath: "enabled" }, {}, { cwd: root }))
    .toMatchObject({ output: { updated: true, operation: "delete" } });
  expect(await driver.execute({ ...binding, keyPath: "enabled" }, {}, { cwd: root })).toMatchObject({ output: { exists: false, value: null } });
  expect((await inspectPlistFile(plistPath)).format).toBe("binary");
  expect(await verifyPackageHealth(draftPackage)).toMatchObject({ status: "broken" });
  const dispatcher = new DriverDispatcher();
  try {
    const invalid = { ...draftPackage, capabilities: [capability("unsafe", { ...binding, mode: "read-write" })] };
    expect(() => validateConnectPackage(invalid)).toThrow(/Read-only capabilities/);
    expect(await dispatcher.executeCapability(invalid, "unsafe", {}, { dryRun: true })).toMatchObject({ ok: false });
    expect(() => pkg([capability("bad", { ...binding, keyPath: "profiles.__proto__.secret" })])).toThrow(/Unsafe plist key path/);
  } finally { await dispatcher.close(); }
  const link = join(root, "link.plist");
  await symlink(plistPath, link);
  await expect(inspectPlistFile(link)).rejects.toThrow(/Symbolic/);
  await expect(driver.execute({ ...set, plistPath: link }, { value: true })).rejects.toThrow(/Symbolic/);
}, 12_000);

it("correlates preload and ipcMain parameters from separate Electron ASTs", async context => {
  const root = await scratch(context);
  const preload = [
    "window.vaultApi = {",
    '  saveDoc: (docId, markdown) => ipcRenderer.invoke("vault:save", docId, markdown),',
    '  forwardAll(...args) { return ipcRenderer.invoke("vault:batch", ...args); },',
    '  sendAll: (...args) => ipcRenderer.send("vault:uncorrelated", ...args),',
    "};",
  ].join("\n");
  const main = [
    'ipcMain.handle("vault:save", (_event, id, content) => ({ id, content }));',
    'ipcMain.handle("vault:batch", async (_event, batchId, items = []) => ({ batchId, items }));',
  ].join("\n");
  await Promise.all([writeFile(join(root, "main.js"), main), writeFile(join(root, "preload.js"), preload)]);
  const { draftPackage, report } = await deconstructTarget({ appPath: root });
  expect(report.probes[1].data).toMatchObject({ findings: expect.arrayContaining([
    expect.objectContaining({ kind: "ipc-handle", name: "vault:batch", params: ["batchId", "items"] }),
    expect.objectContaining({ name: "vaultApi", methods: expect.arrayContaining([
      expect.objectContaining({ name: "forwardAll", restParam: "args", ipcChannel: "vault:batch", ipcMode: "invoke" }),
    ]) }),
  ]) });
  const byId = new Map(draftPackage.capabilities.map(cap => [cap.id, cap]));
  expect(byId.get("inspect-vaultApi")).toMatchObject({ safetyLevel: "read-only" });
  expect(byId.get("bridge-vaultapi-savedoc")?.inputSchema.required).toEqual(["docId", "markdown"]);
  expect(byId.get("bridge-vaultapi-forwardall")).toMatchObject({
    safetyLevel: "destructive", binding: { type: "cdp", awaitPromise: true, expressionTemplate: expect.stringContaining("{{batchId}}, {{items}}") },
    inputSchema: { required: ["batchId", "items"] },
    evidence: [{ layer: "L2-ELECTRON", locator: "preload.js:3" }, { layer: "L2-ELECTRON", locator: "main.js:2" }],
  });
  expect(byId.get("bridge-vaultapi-sendall")).toMatchObject({ inputSchema: { properties: { args: { type: "array" } } },
    binding: { expressionTemplate: expect.stringContaining("...({{args}} ?? [])") } });
});

it.skipIf(process.platform !== "darwin")("checks the native AX release and synthesizes only eligible AX actions", async context => {
  const root = await scratch(context);
  const binary = resolveAxProbe();
  const permission = JSON.parse((await run(binary, ["check-permission"], { timeout })).stdout);
  expect(permission).toMatchObject({ ok: true, data: { trusted: expect.any(Boolean) } });
  expect((await run(binary, ["help"], { timeout })).stdout).toContain("AXReadValue");
  expect(isValidAxSelector("AXApplication/AXWindow[0]/AXButton[@title='Save document']")).toBe(true);
  expect(isValidAxSelector("AXApplication/AXTextField[@id='search']")).toBe(true);
  expect(isValidAxSelector("AXApplication//AXButton[-1]")).toBe(false);
  expect(isValidAxSelector("AXApplication/AXButton[@title='a\nb']")).toBe(false);
  const bundleId = "org.everythingconnect.wave10";
  const appPath = join(root, "Fixture.app");
  const node = (role: string, suffix: string, extra: object = {}) => ({
    role, selectorPath: "AXApplication/" + role + suffix, actions: [], children: [], ...extra,
  });
  const tree = { role: "AXApplication", selectorPath: "AXApplication", actions: [], children: [
    node("AXButton", "[@title='Save']", { title: "Save", actions: ["AXPress"] }),
    node("AXTextField", "[@id='editor']", { identifier: "editor" }),
    node("AXStaticText", "[0]", { title: "Summary" }),
    node("AXTextField", "[1]", { title: "Hidden", subrole: "AXSecureTextField" }),
    node("AXTextField", "[2]", { title: "Password" }),
    node("AXComboBox", "[0]", { descriptionText: "Preset" }),
  ] };
  const probe = join(root, "fixture-ax-probe");
  const payload = (data: unknown) => JSON.stringify({ ok: true, data });
  await writeFile(probe, [
    "#!/bin/sh", 'case "$1" in',
    "  check-permission) printf '%s\\n' '" + payload({ trusted: true }) + "' ;;",
    "  list-apps) printf '%s\\n' '" + payload([{ bundleId, bundlePath: appPath, pid: 1, name: "Fixture" }]) + "' ;;",
    "  dump) /bin/cat <<'EC_AX_JSON'", payload(tree), "EC_AX_JSON", "    ;;", "esac", "",
  ].join("\n"), { mode: 0o700 });
  const report = await new L3AxProbe().run({ name: "Fixture", bundleId, appPath }, { appPath, axProbeBinaryPath: probe });
  expect(report.status).toBe("ok");
  expect(report.capabilities.map(cap => cap.id)).toEqual(["ax-save", "ax-set-editor", "ax-read-editor", "ax-read-summary", "ax-set-preset"]);
  expect(report.capabilities[1]).toMatchObject({ safetyLevel: "mutating", inputSchema: { required: ["value"] },
    binding: { type: "os-ax", action: "AXSetValue", valueParam: "value" } });
  expect(report.capabilities[2]).toMatchObject({ safetyLevel: "read-only", binding: { action: "AXReadValue" } });
  expect((await verifyPackageHealth(pkg(report.capabilities))).summary.healthy).toBe(5);
  if (permission.data.trusted) await checkLiveAxFixture(root, binary);
}, 30_000);

async function checkLiveAxFixture(root: string, probe: string) {
  const bundleId = "org.everythingconnect.wave10." + root.slice(-8).toLowerCase().replace(/[^a-z0-9]/g, "x");
  const contents = join(root, "Wave10AX.app", "Contents"), swift = join(root, "AxFixture.swift");
  const binary = join(contents, "MacOS", "AxFixture");
  await mkdir(dirname(binary), { recursive: true });
  await writeFile(join(contents, "Info.plist"), [
    '<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0"><dict>',
    "<key>CFBundleIdentifier</key><string>" + bundleId + "</string>",
    "<key>CFBundleExecutable</key><string>AxFixture</string>", "<key>CFBundlePackageType</key><string>APPL</string>",
    "<key>LSUIElement</key><true/>", "</dict></plist>",
  ].join("\n"));
  await writeFile(swift, [
    "import AppKit",
    "let application = NSApplication.shared",
    "application.setActivationPolicy(.accessory)",
    "let window = NSWindow(contentRect: NSRect(x: 40, y: 40, width: 280, height: 140),",
    "                      styleMask: [.titled], backing: .buffered, defer: false)",
    'window.title = "Wave 10 AX Fixture"',
    "let text = NSTextField(frame: NSRect(x: 20, y: 84, width: 240, height: 24))",
    'text.stringValue = "public fixture value"',
    'text.setAccessibilityIdentifier("public-field")',
    "window.contentView!.addSubview(text)",
    "let secret = NSSecureTextField(frame: NSRect(x: 20, y: 48, width: 240, height: 24))",
    'secret.stringValue = "never dump this fixture secret"',
    'secret.setAccessibilityIdentifier("secure-field")',
    "window.contentView!.addSubview(secret)",
    "for x in [20.0, 140.0] {",
    '    let button = NSButton(title: "Duplicate", target: nil, action: nil)',
    "    button.frame = NSRect(x: x, y: 12, width: 100, height: 26)",
    "    window.contentView!.addSubview(button)",
    "}",
    "window.orderBack(nil)",
    "DispatchQueue.main.async {",
    '    print("READY")',
    "    fflush(stdout)",
    "}",
    "application.run()",
  ].join("\n"));
  // The Swift frontend rejects non-ASCII absolute TMPDIR paths.
  await run("/usr/bin/swiftc", [swift, "-o", binary, "-module-cache-path", join(root, "module-cache")], {
    timeout: 10_000, env: { ...process.env, TMPDIR: relative(process.cwd(), root) + "/" },
  });
  const child = spawn(binary, [], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => {
      let output = "", diagnostics = "";
      const timer = setTimeout(() => finish(new Error("AX fixture did not signal READY: " + diagnostics)), 8_000);
      const closed = (code: number | null, signal: NodeJS.Signals | null) =>
        finish(new Error(`AX fixture exited before READY (${code ?? signal}): ${diagnostics}`));
      const onStdout = (chunk: Buffer) => {
        output += chunk.toString();
        if (/(^|\n)READY\n/.test(output)) finish();
      };
      const onStderr = (chunk: Buffer) => { diagnostics += chunk.toString(); };
      function finish(error?: Error) {
        clearTimeout(timer);
        child.off("close", closed).off("error", finish);
        child.stdout.off("data", onStdout).resume();
        child.stderr.off("data", onStderr).resume();
        if (error) reject(error); else resolve();
      }
      child.once("close", closed).once("error", finish);
      child.stdout.on("data", onStdout);
      child.stderr.on("data", onStderr);
    });

    // The Cocoa runloop can be ready before NSWorkspace sees the bundle.
    const probeArgs = ["--bundle-id", bundleId];
    const deadline = performance.now() + 8_000;
    let dump = "";
    for (;;) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) break;
      const result = await run(probe, ["dump", ...probeArgs, "--max-depth", "6", "--include-values"],
        { timeout: Math.min(timeout, remaining) })
        .catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
      if (result.stdout) dump = result.stdout;
      if (dump.includes("public-field")) break;
      await delay(100);
    }
    expect(dump).toContain("public-field");
    expect(dump).toContain("AXWindow[@title='Wave 10 AX Fixture']");
    expect(dump).toContain("AXButton[0]");
    expect(dump).toContain("AXButton[1]");
    expect(dump).not.toMatch(/secure-field|never dump this fixture secret/);
    const path = "AXApplication/AXWindow[@title='Wave 10 AX Fixture']";
    const perform = (selector: string) => run(probe, ["perform", ...probeArgs, "--selector", selector, "--action", "AXReadValue"], { timeout });
    expect(JSON.parse((await perform(path + "/AXTextField[@id='public-field']")).stdout)).toMatchObject({ ok: true, data: {
      action: "AXReadValue", role: "AXTextField", identifier: "public-field", enabled: true, value: "public fixture value",
    } });
    expect(JSON.parse((await perform("AXApplication/AXWindow/AXTextField[0]")).stdout)).toMatchObject({
      ok: true, data: { identifier: "public-field" },
    });
    await expect(perform(path + "/AXButton[@title='Duplicate']")).rejects.toMatchObject({ code: 4 });
    await expect(perform(path + "/AXTextField[@id='secure-field']")).rejects.toMatchObject({
      code: 6, stdout: expect.stringContaining("AX_SECURE_FIELD_BLOCKED"),
    });
  } finally { child.kill(); await exited; }
}

function waitForStandalone(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = "", diagnostics = "";
    const timer = setTimeout(() => finish(new Error("Standalone OpenAPI did not start: " + diagnostics)), timeout);
    const closed = () => finish(new Error("Standalone OpenAPI exited: " + diagnostics));
    function finish(error?: Error, url?: string) {
      clearTimeout(timer);
      child.off("close", closed).off("error", finish);
      if (error) reject(error); else resolve(url!);
    }
    child.once("close", closed).once("error", finish);
    child.stderr?.on("data", chunk => { diagnostics += String(chunk); });
    child.stdout?.on("data", chunk => {
      output += String(chunk);
      const match = /OpenAPI spec: (http:\/\/127\.0\.0\.1:\d+\/openapi\.json)\n/.exec(output);
      if (match) finish(undefined, match[1]);
    });
  });
}

it.skipIf(process.platform !== "darwin")("verifies conditional projections and runs a generated OpenAPI server plus self-host tools", async context => {
  const root = await scratch(context);
  const plistPath = await binaryPlist(root);
  const readCap = plistCapabilities(await inspectPlistFile(plistPath)).find(cap => cap.id === "plist-get-enabled")!;
  const writeCap = capability("write", { type: "plist", plistPath, operation: "set", keyPath: "enabled", mode: "read-write",
    valueParam: "enabled" }, "mutating", { type: "object", properties: { enabled: { const: false } }, required: ["enabled"] });
  const schema: JsonSchema = {
    $defs: { date: { type: "string", format: "date" } },
    allOf: [
      { type: "object", required: ["when", "count", "pair"] },
      { properties: { when: { $ref: "#/$defs/date" }, count: { type: "integer", minimum: 6, maximum: 9 },
        pair: { type: "array", minItems: 2, maxItems: 2, uniqueItems: true, items: { oneOf: [{ const: "a" }, { const: "b" }] } } } },
    ],
  };
  expect(synthesizeCapabilityInput(schema)).toMatchObject({ ok: true, input: { when: "2026-01-01", count: 6 } });
  expect(synthesizeCapabilityInput({ definitions: { pick: { anyOf: [{ const: "a" }, { type: "boolean", default: false }] } },
    type: "object", required: ["nested"], properties: { nested: { $ref: "#/definitions/pick" } } })).toEqual({ ok: true, input: { nested: "a" } });
  expect(synthesizeCapabilityInput({ type: "object", required: ["bad"], properties: { bad: false } })).toMatchObject({ ok: false });
  expect(evaluatePipelineCondition({ path: "input.shape", equals: { b: [1, false], a: null } },
    { shape: { a: null, b: [1, false] } }, {})).toBe("matched");
  expect(evaluatePipelineCondition({ path: "input.count", gt: 4 }, { count: "5" }, {})).toBe("skipped");
  const pipeline = capability("pipeline", { type: "pipeline", steps: [
    { id: "read", capabilityId: readCap.id },
    { id: "second", capabilityId: readCap.id, when: { path: "steps.read.output.value", in: [true] } },
    { id: "excluded", capabilityId: readCap.id, when: { path: "input.missing", exists: true } },
  ], outputTemplate: { result: "{{steps.second.output.value}}", message: "enabled={{steps.read.output.value}}" } });
  const value = pkg([readCap, writeCap, pipeline]);
  const dispatcher = new DriverDispatcher();
  try {
    expect(await dispatcher.executeCapability(value, pipeline.id)).toMatchObject({ ok: true, output: {
      steps: { read: { value: true }, second: { value: true } }, skippedSteps: ["excluded"],
      projected: { result: true, message: "enabled=true" }, lastOutput: { result: true, message: "enabled=true" },
    } });
    const preview = await dispatcher.executeCapability(value, pipeline.id, {}, { dryRun: true });
    expect(preview).toMatchObject({ ok: true, output: { skippedSteps: ["excluded"], projected: { result: "EC_PREVIEW(steps.second.output.value)" } } });
    const missing = pkg([readCap, { ...pipeline, binding: { ...(pipeline.binding as Extract<Capability["binding"], { type: "pipeline" }>),
      outputTemplate: "{{steps.excluded.output}}" } }]);
    expect(await dispatcher.executeCapability(missing, pipeline.id)).toMatchObject({ ok: false, error: expect.stringContaining("output projection failed") });
  } finally { await dispatcher.close(); }
  expect(await verifyPackageContracts(value)).toMatchObject({ mode: "dry-run", status: "passed", summary: { verified: 3 } });
  expect(await verifyPackageContracts(value, { liveReadOnly: true })).toMatchObject({
    mode: "live-read-only", status: "partial", summary: { verified: 2, skipped: 1, failed: 0 },
    capabilities: [{ stage: "live-read-only", status: "verified" }, { status: "skipped" }, { status: "verified" }],
  });
  expect(JSON.stringify(await inspectPlistFile(plistPath))).not.toContain("wave10-private-value");

  const server = await createSelfHostMcpServer({ allowedReadRoots: [root] });
  const connection = new McpClient({ name: "wave10-self-host", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await connection.connect(a);
    const tools = (await connection.listTools()).tools;
    expect(tools).toHaveLength(13);
    expect(tools.filter(tool => ["inspect_plist_schema", "verify_package_contracts"].includes(tool.name))
      .every(tool => tool.annotations?.readOnlyHint)).toBe(true);
    const call = (name: string, args: Record<string, unknown>) => connection.callTool({ name, arguments: args }, undefined, { timeout });
    expect(jsonTool(await call("inspect_plist_schema", { plistPath }))).toEqual(await inspectPlistFile(plistPath));
    expect((await call("inspect_plist_schema", { plistPath: "/System/Applications/Notes.app/Contents/Info.plist" })).isError).toBe(true);
    expect(jsonTool(await call("verify_package_contracts", { ir: JSON.stringify(value), cwd: root })))
      .toMatchObject({ mode: "dry-run", summary: { verified: 3 } });
    expect((await call("verify_package_contracts", { ir: JSON.stringify(value), cwd: "/System" })).isError).toBe(true);
  } finally { await connection.close(); await server.close(); }

  const outDir = join(root, "export");
  const exported = await exportStandalonePackage(value, { outDir, target: "openapi" });
  expect(exported.files).toContain("src/openapi-server.mjs");
  const manifest = JSON.parse(await readFile(join(outDir, "package.json"), "utf8"));
  expect(manifest.scripts).toEqual({ openapi: "node ./src/openapi-server.mjs" });
  expect(validateConnectPackage(JSON.parse(await readFile(join(outDir, "connect.ir.json"), "utf8"))).capabilities).toEqual(value.capabilities);
  for (const [provider, dependencies] of Object.entries({ ir: ["ajv", "ajv-formats", "yaml", "zod"],
    drivers: ["ws", "@agentclientprotocol/sdk", "@modelcontextprotocol/sdk"] })) for (const name of dependencies) {
    const module = join(outDir, "node_modules", name);
    await mkdir(dirname(module), { recursive: true });
    await symlink(join(packages, provider, "node_modules", name), module, "dir");
  }
  const child = spawn(process.execPath, ["src/openapi-server.mjs", "--port", "0"], { cwd: outDir,
    env: { ...process.env, EC_OPENAPI_TOKEN: "wave10-standalone-token" }, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  try {
    const specUrl = await waitForStandalone(child);
    const headers = { authorization: "Bearer wave10-standalone-token" };
    expect(await (await fetch(specUrl, { headers })).json()).toMatchObject({ paths: { "/capabilities/pipeline": expect.any(Object) } });
    expect(await (await fetch(new URL("/capabilities/pipeline", specUrl), post({}, headers))).json())
      .toMatchObject({ projected: { result: true, message: "enabled=true" }, skippedSteps: ["excluded"] });
    expect(await (await fetch(new URL("/capabilities/write?dryRun=true", specUrl), post({ enabled: false }, headers))).json())
      .toMatchObject({ ok: true, dryRun: true });
  } finally {
    child.kill("SIGTERM");
    expect(await closed).toEqual([0, null]);
  }
}, 20_000);
