import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DaemonClient, EverythingConnectDaemon } from "@everything-connect/daemon";
import type { ConnectPackage } from "@everything-connect/ir";
import type { HubTemplate } from "@everything-connect/transpilers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it } from "vitest";
import { WebSocketServer } from "ws";

const exec = promisify(execFile);
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const cli = join(workspace, "apps", "cli", "dist", "index.js");

async function withStudio(run: (fixture: {
  root: string; daemon: EverythingConnectDaemon; client: DaemonClient;
  request: (path: string, body?: unknown) => Promise<Response>;
  ec: (...args: string[]) => Promise<unknown>;
}) => Promise<void>) {
  const root = await mkdtemp(join(workspace, ".econnect-phase2-"));
  const stateDir = join(root, "state");
  const daemon = new EverythingConnectDaemon({ port: 0, stateDir, workspaceDir: workspace, mcp: { port: 0 }, driverContext: { cwd: root } });
  const client = new DaemonClient({ stateDir, fallback: false });
  try {
    await daemon.start();
    const launch = daemon.createStudioLaunchUrl();
    if (!launch) throw new Error("Build Studio before running Phase 2 E2E");
    const exchange = await fetch(launch, { redirect: "manual", signal: AbortSignal.timeout(4000) });
    expect(exchange.status).toBe(303);
    const cookie = exchange.headers.get("set-cookie")!.split(";", 1)[0];
    const request = (path: string, body?: unknown) => fetch(new URL(path, daemon.url!), {
      headers: { Cookie: cookie, Origin: daemon.url!, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const ec = async (...args: string[]) => JSON.parse((await exec(process.execPath, [cli, ...args, "--json"], {
      cwd: root, env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 6000,
    })).stdout) as unknown;
    await run({ root, daemon, client, request, ec });
  } finally {
    try { await Promise.all([client.close(), daemon.close()]); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

it("installs a real SQLite package from the Studio and CLI and publishes opt-in MCP resources and prompts", async () => {
  await withStudio(async ({ root, daemon, client, request, ec }) => {
    const anonymous = await fetch(daemon.url + "/api/hub/templates", { signal: AbortSignal.timeout(4000) });
    expect(anonymous.status).toBe(401);
    await anonymous.json();
    const response = await request("/api/hub/templates");
    expect(response.status).toBe(200);
    const catalog = await response.json() as HubTemplate[];
    expect(catalog.map(template => template.id)).toEqual([
      "macos-notes", "macos-finder", "macos-clipboard-notify", "macos-safari-tabs", "git-essentials", "sqlite-explorer",
      "obsidian-vault", "blender-headless", "libreoffice-headless", "chrome-tabs",
    ]);
    expect(await client.listHubTemplates()).toEqual(catalog);
    expect(await ec("hub", "list")).toEqual(catalog);

    const db = new DatabaseSync(join(root, "local.sqlite"));
    try {
      db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL); INSERT INTO items VALUES (1, 'First'), (2, 'Second');");
    } finally { db.close(); }

    const mcp = new Client({ name: "studio-phase2", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(daemon.mcpEndpoint!));
    try {
      await mcp.connect(transport, { timeout: 4000 });
      expect((await mcp.listResources()).resources).toEqual([]);
      const body = { templateId: "sqlite-explorer", dbPath: "local.sqlite", exposeProtocols: { mcp: true } };
      const installed = await request("/api/hub/install", body);
      expect(installed.status).toBe(201);
      const pkg = await installed.json() as ConnectPackage;
      expect(pkg).toMatchObject({ id: "sqlite-explorer", exposedProtocols: { cli: true, mcp: true, acp: false } });

      const duplicate = await request("/api/hub/install", { ...body, name: "Must not replace the package" });
      expect(duplicate.status).toBe(409);
      await duplicate.json();
      expect(await client.getPackage(pkg.id)).toEqual(pkg);
      const unknown = await request("/api/hub/install", { templateId: "not-a-template" });
      expect(unknown.status).toBe(404);
      await unknown.json();
      await expect(client.installHubTemplate({ templateId: "sqlite-explorer" })).rejects.toMatchObject({ status: 422 });

      const call = async (capabilityId: string, args: object = {}) => {
        const result = await request("/api/call", { packageId: pkg.id, capabilityId, args });
        expect(result.status).toBe(200);
        return result.json();
      };
      expect(await call("list_tables")).toMatchObject({ ok: true, output: [{ name: "items" }] });
      expect(await call("list_items", { limit: 1, offset: 1 })).toMatchObject({ ok: true, output: [{ id: 2, label: "Second" }] });

      expect(await ec("hub", "install", "sqlite-explorer", "--id", "sqlite-cli", "--name", "CLI SQLite", "--db-path", "local.sqlite"))
        .toMatchObject({ id: "sqlite-cli", name: "CLI SQLite", exposedProtocols: { cli: true, mcp: false, acp: false } });
      const base = `econnect://packages/${pkg.id}`;
      expect((await mcp.listResources()).resources.map(resource => resource.uri).sort()).toEqual([base + "/evidence", base + "/ir", base + "/skill"]);
      expect((await mcp.readResource({ uri: base + "/skill" })).contents).toMatchObject([
        { uri: base + "/skill", mimeType: "text/markdown", text: expect.stringContaining("list_tables") },
      ]);
      const evidence = (await mcp.readResource({ uri: base + "/evidence" })).contents[0];
      if (!evidence || !("text" in evidence)) throw new Error("Expected a text evidence resource");
      expect(JSON.parse(evidence.text)).toMatchObject({ packageId: pkg.id, capabilities: expect.arrayContaining([
        { capabilityId: "list_items", evidence: [expect.objectContaining({ layer: "L1-SYSTEM", locator: expect.stringContaining("items") })] },
      ]) });
      expect((await mcp.listPrompts()).prompts).toMatchObject([{ name: `use-${pkg.id}` }]);
      const prompt = (await mcp.getPrompt({ name: `use-${pkg.id}` })).messages[0];
      expect(prompt.content).toMatchObject({ type: "text", text: expect.stringContaining(base + "/evidence") });
    } finally { await mcp.close(); }

    await mkdir(join(root, "fixture"));
    const report = await ec("deconstruct", "fixture", "--sqlite", "local.sqlite");
    expect(report).toMatchObject({ report: { probes: expect.arrayContaining([expect.objectContaining({ layer: "L1-SYSTEM",
      data: expect.objectContaining({ sqliteDatabases: [expect.objectContaining({ tables: [expect.objectContaining({ name: "items" })] })] }),
    })]) } });
    const invalid = await request("/api/deconstruct", { appPath: "fixture", sqlitePaths: ["\0"] });
    expect(invalid.status).toBe(400);
    await invalid.json();
  });
}, 20_000);

it.skipIf(process.platform !== "darwin")("reports public Mach-O exports from a locally compiled fixture without executing it", async () => {
  await withStudio(async ({ root, request }) => {
    const source = join(root, "fixture.c"), binary = join(root, "fixture");
    await writeFile(source, "int wave_five_add(int a, int b) { return a + b; }\nint main(void) { return wave_five_add(2, 3); }\n");
    await exec("/usr/bin/clang", ["-o", binary, source], { timeout: 10_000, env: { ...process.env, TMPDIR: root } });
    const response = await request("/api/deconstruct", { appPath: binary });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ report: { probes: expect.arrayContaining([
      expect.objectContaining({ layer: "L4-BINARY", data: expect.objectContaining({ exportedSymbols: expect.arrayContaining(["_wave_five_add"]) }) }),
    ]) } });
  });
}, 20_000);

it("previews loopback CDP routes without exporting credentials, reading bodies, or registering anything", async () => {
  await withStudio(async ({ client, request, ec }) => {
    const commands: { method: string; params?: object }[] = [];
    let port: number;
    const server = createServer((req, res) => {
      if (req.url !== "/json") { res.writeHead(404).end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify([{
        id: "fixture", type: "page", url: `http://127.0.0.1:${port}/`, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/fixture`,
      }]));
    });
    const ws = new WebSocketServer({ server, path: "/devtools/page/fixture" });
    ws.on("connection", socket => socket.on("message", raw => {
      const command = JSON.parse(raw.toString());
      commands.push({ method: command.method, params: command.params });
      socket.send(JSON.stringify({ id: command.id, result: {} }));
      if (command.method !== "Network.enable") return;
      for (const [requestId, url] of [["ignored", "http://outside.invalid/items/99"],
        ["7", `http://127.0.0.1:${port}/items/7?token=fixture-token`], ["9", `http://127.0.0.1:${port}/items/9?email=fixture-value`]]) {
        const emit = (method: string, params: object) => socket.send(JSON.stringify({ method, params: { requestId, ...params } }));
        emit("Network.requestWillBeSent", { type: "Fetch", request: { method: "GET", url,
          headers: { Authorization: "Bearer fixture-token", "Content-Type": "application/json" }, postData: '{"secret":"fixture-value"}' } });
        emit("Network.responseReceived", { response: { url, mimeType: "application/json", status: 200 } });
        emit("Network.loadingFinished", { encodedDataLength: 32 });
      }
    }));
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const found = server.address();
      if (!found || typeof found === "string") throw new Error("Missing CDP fixture port");
      port = found.port;
      const input = { port, durationMs: 500, maxRequests: 2 };
      const rejected = await request("/api/cdp/synthesize", { ...input, registerDraft: true });
      expect(rejected.status).toBe(400);
      await rejected.json();
      expect(commands).toEqual([]);
      const response = await request("/api/cdp/synthesize", input);
      expect(response.status).toBe(200);
      const captured = await response.text();
      const expected = { traceCount: 2, operations: [{ method: "GET", pathTemplate: "/items/{{id}}", count: 2 }] };
      expect(JSON.parse(captured)).toEqual(expected);
      expect(captured).not.toMatch(/fixture-token|fixture-value|Authorization|outside\.invalid/);
      expect(await ec("cdp-capture", "--port", String(port), "--duration", "500", "--max-requests", "2")).toEqual(expected);
      expect(await client.listPackages()).toEqual([]);
      expect(commands.map(command => command.method)).toEqual(["Network.enable", "Network.disable", "Network.enable", "Network.disable"]);
      expect(commands[0].params).toMatchObject({ maxPostDataSize: 0 });
    } finally {
      for (const socket of ws.clients) socket.terminate();
      await Promise.all([new Promise<void>(resolve => ws.close(() => resolve())), new Promise<void>(resolve => server.close(() => resolve()))]);
    }
  });
}, 15_000);
