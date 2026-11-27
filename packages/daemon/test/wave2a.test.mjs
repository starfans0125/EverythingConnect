import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "vitest";
import { DaemonClient, EverythingConnectDaemon, PackageRegistry, SafetyGuard } from "@everything-connect/daemon";
import { connectAcp, connectMcp } from "@everything-connect/drivers";
import { serializeConnectPackage } from "@everything-connect/ir";

const prefix = fileURLToPath(new URL("../../../.econnect-wave2a-", import.meta.url));
const cli = fileURLToPath(new URL("../../../apps/cli/dist/index.js", import.meta.url));
const runFile = promisify(execFile);
const inputSchema = { type: "object", additionalProperties: false };
const timeout = 30_000;
const echo = value => ({ type: "exec", binary: process.execPath, argsTemplate: ["-e", "console.log(process.argv[1])", "--", value] });

function sample(id = "sample") {
  return {
    irVersion: "1.0", id, name: "Sample", version: "1.0.0", description: "Integration fixture",
    sessionStrategy: "daemon-pooled", sourceType: "custom", exposedProtocols: { cli: true, mcp: true, acp: true },
    capabilities: [
      { id: "read", name: "Read", description: "Echo a fixed value", safetyLevel: "read-only", inputSchema,
        binding: echo("ready"),
        evidence: [{ layer: "L0-PROTOCOL", source: "fixture", locator: "echo fixture", confidence: 1 }] },
      { id: "write", name: "Write", description: "Exercise approval without side effects", safetyLevel: "destructive", inputSchema,
        binding: echo("approved"), evidence: [] },
    ],
  };
}

function waitEvent(events, type) {
  return once(events, type, { signal: AbortSignal.timeout(3500) }).then(([event]) => event);
}

test("built CLI: ingest, YAML register, list, arbitrary flags, dry run and trusted --yes", async () => {
  const root = await mkdtemp(prefix);
  try {
    const stateDir = join(root, "state");
    const env = { ...process.env, ECONNECT_HOME: stateDir };
    const run = async (...args) => (await runFile(process.execPath, [cli, ...args], { env, timeout: 5_000 })).stdout;
    const entryFile = join(root, "example {{label}}.mjs");
    await writeFile(entryFile, [
      'const args = process.argv.slice(2);',
      'if (args[0] === "--help") console.log("Usage: example [OPTIONS]\\n\\nOptions:\\n  --count <N>  Count");',
      'else console.log(args.join("\\n"));',
    ].join("\n"));
    const pkg = JSON.parse(await run("ingest", "cli", process.execPath, "--entry-file", entryFile, "--id", "tiny", "--no-subcommands"));
    const file = join(root, "example.yaml");
    await writeFile(file, serializeConnectPackage(pkg, "yaml"));
    assert.match(await run("register", file), /Registered tiny/);
    assert.equal(JSON.parse(await run("list", "--json"))[0].id, "tiny");
    assert.match(await run("list"), /CLI:on.*MCP:on.*ACP:on/);
    const dry = JSON.parse(await run("call", "tiny", "run", "--count", "2", "--dry-run", "--json"));
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.output.args, [entryFile, "--count", "2"]);
    await assert.rejects(run("call", "tiny", "run", "--count", "2", "--json"), error =>
      JSON.parse(error.stdout).error.includes("requires approval"));
    assert.equal(JSON.parse(await run("call", "tiny", "run", "--count=2", "--json", "--yes")).rawText.trim(), "--count\n2");
    assert.match(await run("inspect", "tiny", "--skill"), /Capabilities/);
    assert.equal(JSON.parse(await run("inspect", "tiny", "--openapi")).openapi, "3.1.0");
    assert.match(await run("toggle", "tiny", "--acp", "off"), /ACP:off/);
    assert.equal(JSON.parse(await readFile(join(stateDir, "packages", "tiny.json"), "utf8")).exposedProtocols.acp, false);
    const out = join(root, "export");
    assert.match(await run("export", "tiny", "--out", out, "--target", "cli"), /Exported/);
    await access(join(out, "bin", "cli.mjs"));

    const child = spawn(process.execPath, [cli, "serve", "daemon", "--port", "0", "--state-dir", stateDir], { env, stdio: ["ignore", "pipe", "pipe"] });
    const exited = once(child, "close");
    const client = new DaemonClient({ stateDir, fallback: false });
    try {
      const [ready] = await once(child.stdout, "data", { signal: AbortSignal.timeout(4000) });
      assert.match(ready.toString(), /Daemon: http:\/\/127.0.0.1:\d+/);
      assert.equal(JSON.parse(await run("call", "tiny", "run", "--count=2", "--dry-run", "--json")).ok, true);
      assert.equal((await client.audit()).entries[0].protocol, "cli");
    } finally {
      await client.close();
      child.kill("SIGTERM");
      await exited;
    }

    const mcp = await connectMcp({ transport: "stdio", endpoint: process.execPath, args: [cli, "serve", "mcp", "tiny", "--state-dir", stateDir] });
    try {
      assert.deepEqual((await mcp.client.listTools()).tools.map(tool => tool.name), ["run"]);
    } finally { await mcp.close(); }
    const selfHost = await connectMcp({ transport: "stdio", endpoint: process.execPath, args: [cli, "deconstruct-mcp"] });
    try {
      assert.ok((await selfHost.client.listTools()).tools.length > 0);
    } finally { await selfHost.close(); }
    await run("toggle", "tiny", "--acp", "on");
    const acp = await connectAcp({
      command: process.execPath, args: [cli, "serve", "acp", "tiny", "--state-dir", stateDir, "--no-confirm"], cwd: root,
    });
    try {
      const reply = await acp.prompt("/run --count 3", AbortSignal.timeout(4000));
      assert.equal(reply.ok, true);
      assert.match(reply.rawText, /--count/);
    } finally { await acp.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
}, timeout);

test("daemon: UDS, auth, Studio assets, real WS approval, export, deconstruction and live MCP refresh", async () => {
  const root = await mkdtemp(prefix);
  const stateDir = join(root, "s"), studio = join(root, "studio");
  const daemon = new EverythingConnectDaemon({
    cliLaunch: { command: process.execPath, args: [cli] },
    stateDir, port: 0, unixSocket: process.platform !== "win32", mcp: true, studioDistDir: studio, approvalTimeoutMs: 2000,
  });
  const client = new DaemonClient({ stateDir, fallback: false, preferSocket: true });
  const events = new EventEmitter();
  let mcp;
  try {
    await mkdir(join(studio, "assets"), { recursive: true });
    await writeFile(join(studio, "index.html"), '<main id="studio">Studio fixture</main>');
    await writeFile(join(studio, "assets", "app.js"), "export const studio = true;");
    await writeFile(join(root, "outside"), "private fixture");
    await symlink(join(root, "outside"), join(studio, "assets", "outside.txt"));
    await daemon.start();
    assert.equal((await client.health()).packageCount, 0);
    assert.equal((await fetch(daemon.url + "/api/packages")).status, 401);
    assert.equal((await fetch(daemon.url + "/api/health", { headers: { Origin: "https://example.invalid" } })).status, 403);
    assert.match(await (await fetch(daemon.studioUrl)).text(), /Studio fixture/);
    assert.match(await (await fetch(daemon.url + "/assets/app.js")).text(), /studio = true/);
    assert.equal((await fetch(daemon.url + "/assets/outside.txt")).status, 404);
    assert.equal((await fetch(daemon.url + "/history", { headers: { Accept: "text/html" } })).status, 200);
    const ticket = daemon.createStudioLaunchUrl();
    const redirect = await fetch(ticket, { redirect: "manual" });
    assert.equal(redirect.status, 303);
    assert.equal((await fetch(ticket)).status, 403);
    const cookie = redirect.headers.get("set-cookie").split(";")[0];
    assert.equal((await fetch(daemon.url + "/api/packages", { headers: { cookie, Origin: daemon.url } })).status, 200);

    const seen = [];
    await client.connectEvents(event => { seen.push(event); events.emit(event.type, event); });
    const registered = waitEvent(events, "package:updated");
    await client.register(sample());
    assert.equal((await registered).action, "registered");
    assert.equal((await client.health()).packageCount, 1);
    assert.equal((await client.openApi("sample")).info.version, "1.0.0");
    assert.match(await client.skill("sample"), /Sample/);

    mcp = await connectMcp({ transport: "http", endpoint: daemon.mcpEndpoint });
    assert.deepEqual((await mcp.client.listTools()).tools.map(tool => tool.name), ["sample.read", "sample.write"]);
    assert.equal((await mcp.client.callTool({ name: "sample.read" })).isError, undefined);
    mcp.client.fallbackNotificationHandler = async notification => { events.emit(notification.method, notification); };
    const refreshed = waitEvent(events, "notifications/tools/list_changed");
    await client.setProtocolExposure("sample", { mcp: false });
    await refreshed;
    assert.equal((await mcp.client.listTools()).tools.length, 0);
    assert.equal((await mcp.client.callTool({ name: "sample.read" })).isError, true);
    await client.setProtocolExposure("sample", { mcp: true });
    assert.equal((await mcp.client.listTools()).tools.length, 2);
    const configs = await client.clientConfigs();
    assert.equal(configs.cursor.http.mcpServers["everything-connect"].url, daemon.mcpEndpoint);
    const bridgeLaunch = configs.claudeDesktop.http.mcpServers["everything-connect"];
    const bridge = await connectMcp({ transport: "stdio", endpoint: bridgeLaunch.command, args: bridgeLaunch.args });
    try {
      assert.deepEqual((await bridge.client.listTools()).tools.map(tool => tool.name), ["sample.read", "sample.write"]);
      assert.equal((await bridge.client.callTool({ name: "sample.read" })).isError, undefined);
    } finally { await bridge.close(); }
    assert.equal((await client.clientConfigs("sample")).zed.agent_servers.sample.type, "custom");

    const request = { packageId: "sample", capabilityId: "write", args: {} };
    const studioCall = (approveDestructive, signal) => fetch(daemon.url + "/api/call", {
      method: "POST", signal, headers: { cookie, Origin: daemon.url, "Content-Type": "application/json" },
      body: JSON.stringify({ ...request, approveDestructive }),
    });
    assert.equal((await studioCall(true)).status, 403);
    const pending = waitEvent(events, "approval:pending");
    const waiting = studioCall(false).then(response => response.json());
    const { id } = await pending;
    assert.equal((await client.audit()).pendingApprovals[0].id, id);
    assert.equal((await client.health()).activeApprovals, 1);
    assert.equal((await client.resolveApproval(id, true)).resolved, true);
    assert.equal((await waiting).rawText.trim(), "approved");
    assert.equal((await client.audit()).entries[0].status, "completed");
    await assert.rejects(client.resolveApproval(id, true), { status: 404 });

    const mcpPending = waitEvent(events, "approval:pending");
    const mcpWaiting = mcp.client.callTool({ name: "sample.write" });
    await client.resolveApproval((await mcpPending).id, false);
    assert.equal((await mcpWaiting).isError, true);
    assert.equal((await client.audit()).entries[0].status, "blocked");
    assert.equal((await client.audit()).entries[0].protocol, "mcp");

    const changing = waitEvent(events, "approval:pending");
    const outdated = client.call(request);
    const outdatedId = (await changing).id;
    const updated = sample();
    updated.capabilities[1].binding = echo("changed");
    await client.register(updated);
    await client.resolveApproval(outdatedId, true);
    assert.match((await outdated).error, /changed while the call was pending/);

    const disconnected = waitEvent(events, "approval:pending");
    const cancelled = new AbortController();
    const aborted = assert.rejects(client.call(request, cancelled.signal));
    await disconnected;
    const resolved = waitEvent(events, "approval:resolved");
    cancelled.abort();
    await aborted;
    assert.equal((await resolved).reason, "Request cancelled");

    const source = join(root, "openapi.json");
    await writeFile(source, JSON.stringify({
      openapi: "3.1.0", info: { title: "Example", version: "1.0.0" }, servers: [{ url: "https://example.invalid" }],
      paths: { "/items": { get: { operationId: "items", responses: { 200: { description: "Okay" } } } } },
    }));
    assert.equal((await client.ingest({ kind: "openapi", fileOrUrl: source, id: "imported", register: true })).id, "imported");
    const target = join(root, "fixture-app");
    await mkdir(target);
    assert.equal((await client.deconstruct({ appPath: target, registerDraft: true })).draftPackage.id, "fixture-app");
    assert.deepEqual(seen.filter(event => event.type === "deconstruct:progress" && event.status === "running").map(event => event.layer),
      ["L1-SYSTEM", "L2-ELECTRON", "L3-UI-AX", "L4-BINARY"]);
    assert.ok(seen.some(event => event.type === "call:finished" && event.status === "completed"));
    assert.ok((await client.export({ packageId: "sample", outDir: join(root, "export"), target: "mcp" })).files.includes("src/mcp-server.mjs"));
    assert.equal(await client.remove("sample"), true);
    assert.equal(await client.getPackage("sample"), undefined);
    assert.equal((await mcp.client.listTools()).tools.some(tool => tool.name.startsWith("sample.")), false);
  } finally {
    await mcp?.close();
    const socket = daemon.unixSocketPath;
    await daemon.close();
    assert.equal(await client.health(), null);
    await client.close();
    if (daemon.url) await assert.rejects(fetch(daemon.url + "/api/health"));
    if (daemon.mcpEndpoint) await assert.rejects(fetch(daemon.mcpEndpoint));
    if (socket) await assert.rejects(access(socket), { code: "ENOENT" });
    await assert.rejects(access(join(stateDir, "daemon.json")), { code: "ENOENT" });
    await rm(root, { recursive: true, force: true });
  }
}, timeout);

test("registry reload, traversal and case collisions; safety deny and bounded latest-first audit", async () => {
  const stateDir = await mkdtemp(prefix);
  try {
    const registry = new PackageRegistry({ stateDir });
    await registry.register(sample());
    await assert.rejects(registry.register(sample("../sample")), { status: 400 });
    await assert.rejects(registry.register(sample("SAMPLE")), { status: 409 });
    const local = new PackageRegistry({ stateDir });
    const [pkg] = await local.loadAll();
    pkg.exposedProtocols.mcp = false;
    assert.equal(local.get("sample").exposedProtocols.mcp, true);
    const update = once(registry, "change");
    await local.setProtocolExposure("sample", { cli: false });
    await registry.loadAll();
    assert.equal((await update)[0].package.exposedProtocols.cli, false);
    const guard = new SafetyGuard({ destructivePolicy: "deny", auditCapacity: 1 });
    const req = { packageId: pkg.id, capability: pkg.capabilities[1], args: {}, protocol: "cli", approveOnce: true };
    assert.equal((await guard.execute(req, () => assert.fail("Denied calls must not dispatch"))).ok, false);
    assert.equal(guard.listAudit()[0].status, "blocked");
    assert.equal((await guard.execute({ ...req, dryRun: true }, async () => ({ ok: true, output: null, durationMs: 0, dryRun: true }))).ok, true);
    assert.deepEqual(guard.listAudit().map(entry => entry.status), ["completed"]);
    guard.close();
  } finally { await rm(stateDir, { recursive: true, force: true }); }
}, timeout);
