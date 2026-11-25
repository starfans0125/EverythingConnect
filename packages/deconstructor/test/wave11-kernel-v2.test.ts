import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createPackage } from "@electron/asar";
import { DriverDispatcher, isValidAxSelector, resolveAxProbe } from "@everything-connect/drivers";
import { emptyInput, validateConnectPackage, type Capability } from "@everything-connect/ir";
import { expect, it, type TestContext } from "vitest";
import { WebSocketServer } from "ws";
import { DaemonClient, EverythingConnectDaemon } from "../../daemon/dist/index.js";
import { ingestCli, ingestOpenApi, listHubTemplates, materializeHubTemplate, parseCliHelp, parseFlagArguments } from "../../transpilers/dist/index.js";
import {
  deconstructTarget, fuseCapabilities, parseSdefDictionary, probeCdpRuntime, scanElectronJavaScript,
  scriptCommandCapability, sdefObjectModelCapabilities, synthesizeCapabilitiesFromHttpTraces,
  synthesizeCapabilityInput, synthesizeRegexSamples, verifyPackageContracts, verifyPackageHealth,
  type SystemData,
} from "../dist/index.js";

const run = promisify(execFile);
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const cli = join(workspace, "apps/cli/dist/index.js");

async function scratch({ onTestFinished }: TestContext) {
  const root = await mkdtemp(join(workspace, ".econnect-wave11-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

it("induces nested CLI command trees, -h fallbacks, enums, defaults, manpages, and --no-bool flags", async context => {
  const root = await scratch(context);
  const tool = join(root, "polytool");
  await writeFile(tool, `#!/bin/sh
if [ "$1" = "--help" ]; then
  exit 1
elif [ "$1" = "-h" ]; then
  cat <<'EOF'
Polytool manages local resources.

USAGE
  polytool <command> [options...]

CORE COMMANDS
  item:      Manage items
  status:    Show current status

ADDITIONAL COMMANDS
  config:    Configure settings
EOF
elif [ "$1" = "item" ] && [ "$2" = "--help" ]; then
  cat <<'EOF'
Usage: polytool item <subcommand>

Subcommands:
  list    List all items
  delete  Delete an item
EOF
elif [ "$1" = "item" ] && [ "$2" = "list" ] && [ "$3" = "--help" ]; then
  cat <<'EOF'
Usage: polytool item list [OPTIONS]

Options:
  -f, --format <json|yaml|text>  Output format [default: json]
  -n, --limit <COUNT>            Max items (default: 20)
      --[no-]color               Colorize output
      --rate <FLOAT>             Sampling ratio
      --endpoint <URL>           Target endpoint
EOF
elif [ "$1" = "item" ] && [ "$2" = "delete" ] && [ "$3" = "--help" ]; then
  cat <<'EOF'
Usage: polytool item delete <id>

Options:
  --force  Force removal
EOF
elif [ "$1" = "status" ] && [ "$2" = "--help" ]; then
  cat <<'EOF'
Usage: polytool status [--verbose|--short]
EOF
elif [ "$1" = "config" ] && [ "$2" = "--help" ]; then
  cat <<'EOF'
Usage: polytool config [options...] <key>
EOF
else
  printf '%s\\n' "$@"
fi
`, { mode: 0o700 });

  const pkg = await ingestCli(tool, { id: "polytool", inferSafety: true, maxDepth: 2 });
  const byId = new Map(pkg.capabilities.map(cap => [cap.id, cap]));
  expect(byId.get("item-list")).toMatchObject({
    safetyLevel: "read-only",
    binding: { argsTemplate: ["item", "list", "{{...flags}}", "{{...operands}}"] },
    inputSchema: {
      properties: {
        format: { type: "string", enum: ["json", "yaml", "text"], default: "json" },
        limit: { type: "integer", default: 20 },
        color: { type: "boolean" },
        rate: { type: "number" },
        endpoint: { type: "string", format: "uri" },
      },
    },
  });
  expect(byId.get("item-delete")?.safetyLevel).toBe("destructive");
  expect(byId.get("status")?.safetyLevel).toBe("read-only");
  expect(byId.get("status")?.inputSchema.properties).toHaveProperty("verbose");
  expect(byId.get("config")?.inputSchema["x-ec-operands"]).toEqual(["key"]);

  // Verify --no-<bool> and negative numeric flag values in parseFlagArguments.
  const parsed = parseFlagArguments(["--no-color", "--limit", "-5", "--rate", "-0.5"], byId.get("item-list")!.inputSchema);
  expect(parsed).toEqual({ color: false, limit: -5, rate: -0.5 });

  // Verify man-page backspace overstrike stripping does not fabricate shell keywords as subcommands.
  const manHelp = parseCliHelp("N\bNA\bAM\bME\bE\n  demo\n\nS\bSY\bYN\bNO\bOP\bPS\bSI\bIS\bS\n  demo [options...]\n\nD\bDE\bES\bSC\bCR\bRI\bIP\bPT\bTI\bIO\bON\bN\nexample block\n   if make; then\n   else\n   fi\n");
  expect(manHelp.commands).toEqual([]);
  expect(manHelp.usage).toContain("demo");

  expect((await verifyPackageContracts(pkg)).status).toBe("passed");
});

it("ingests Swagger 2.0 with apiKey/basic auth, formData, relative server resolution, and executes live HTTP", async () => {
  const seen: { url: string; method: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ url: req.url ?? "", method: req.method ?? "", headers: req.headers, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, received: body }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing HTTP port");
  const origin = `http://127.0.0.1:${addr.port}`;
  try {
    const swagger = {
      swagger: "2.0",
      info: { title: "Legacy API", version: "2.1.0" },
      basePath: "/v2",
      securityDefinitions: {
        headerKey: { type: "apiKey", name: "X-API-Key", in: "header" },
        basicAuth: { type: "basic" },
      },
      definitions: {
        Item: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      },
      paths: {
        "/items": {
          post: {
            operationId: "createItem",
            security: [{ headerKey: [] }],
            parameters: [{ name: "payload", in: "body", required: true, schema: { $ref: "#/definitions/Item" } }],
            responses: { 200: { description: "Created", schema: { type: "object", properties: { ok: { type: "boolean" } } } } },
          },
        },
        "/forms": {
          post: {
            operationId: "submitForm",
            security: [{ basicAuth: [] }],
            consumes: ["application/x-www-form-urlencoded"],
            parameters: [
              { name: "title", in: "formData", type: "string", required: true },
              { name: "count", in: "formData", type: "integer" },
            ],
            responses: { 200: { description: "OK" } },
          },
        },
      },
    };
    const pkg = ingestOpenApi(swagger, undefined, origin + "/swagger.json");
    expect(pkg.capabilities.map(c => c.id)).toEqual(["createItem", "submitForm"]);
    expect((await verifyPackageContracts(pkg)).status).toBe("passed");

    const dispatcher = new DriverDispatcher();
    try {
      const first = await dispatcher.executeCapability(pkg, "createItem", {
        "X-API-Key": "secret-key", body: { name: "widget" },
      });
      expect(first).toMatchObject({ ok: true, output: { ok: true } });
      expect(seen[0]).toMatchObject({ url: "/v2/items", method: "POST" });
      expect(seen[0].headers["x-api-key"]).toBe("secret-key");
      expect(JSON.parse(seen[0].body)).toEqual({ name: "widget" });

      const second = await dispatcher.executeCapability(pkg, "submitForm", {
        basicCredentials: "dXNlcjpwYXNz", body: { title: "hello", count: 3 },
      });
      expect(second).toMatchObject({ ok: true, output: { ok: true } });
      expect(seen[1]).toMatchObject({ url: "/v2/forms", method: "POST", body: "title=hello&count=3" });
      expect(seen[1].headers.authorization).toBe("Basic dXNlcjpwYXNz");
    } finally { await dispatcher.close(); }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

it("compiles full SDEF object models, file/enum commands, and verifies sdef-class drift", async context => {
  const root = await scratch(context);
  const sdefXml = `<?xml version="1.0" encoding="UTF-8"?>
<dictionary>
  <suite name="Demo Suite" code="demo">
    <enumeration name="saveable format" code="sfmt">
      <enumerator name="plain text" code="ptxt" description="Plain text"/>
      <enumerator name="markdown" code="mkdn" description="Markdown"/>
    </enumeration>
    <command name="export doc" code="expd" description="Export a document">
      <direct-parameter type="file"/>
      <parameter name="as" code="asfm" type="saveable format" optional="yes"/>
    </command>
    <class-extension extends="application">
      <element type="note"/>
      <element type="window"/>
    </class-extension>
    <class name="note" code="note" plural="notes">
      <property name="id" code="ID  " type="text" access="r"/>
      <property name="name" code="pnam" type="text"/>
      <property name="body" code="body" type="text"/>
    </class>
    <class name="window" code="cwin" plural="windows">
      <property name="name" code="pnam" type="text"/>
      <element type="tab"/>
    </class>
    <class name="tab" code="ctab" plural="tabs">
      <property name="URL" code="pURL" type="text"/>
      <property name="name" code="pnam" type="text"/>
    </class>
  </suite>
</dictionary>`;
  const sdefPath = join(root, "Demo.sdef");
  await writeFile(sdefPath, sdefXml);
  const dict = parseSdefDictionary(sdefXml);
  expect(dict.enumerations).toHaveLength(1);
  expect(dict.classes).toHaveLength(4);
  const enums = new Map(dict.enumerations.map(e => [e.name, e]));
  const cmdCap = scriptCommandCapability(dict.commands[0], sdefPath, enums)!;
  expect(cmdCap).toMatchObject({
    id: "script-export-doc",
    inputSchema: {
      properties: { direct: { type: "string" }, as: { type: "string", enum: ["plain text", "markdown"] } },
      required: ["direct"],
    },
  });
  const modelCaps = sdefObjectModelCapabilities(dict, sdefPath, "org.example.demo");
  const modelIds = modelCaps.map(c => c.id);
  expect(modelIds).toEqual(expect.arrayContaining([
    "sdef-list-notes", "sdef-count-notes", "sdef-search-notes", "sdef-list-windows-tabs",
  ]));
  const pkg = validateConnectPackage({
    irVersion: "1.0", id: "demo-sdef", name: "Demo SDEF", version: "1.0.0", description: "SDEF test",
    sourceType: "deconstructed-app", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities: [cmdCap, ...modelCaps],
  });
  expect((await verifyPackageContracts(pkg)).status).toBe("passed");
  expect((await verifyPackageHealth(pkg)).status).toBe("healthy");

  // Mutate SDEF to remove class `tab` and confirm doctor detects drift.
  await writeFile(sdefPath, sdefXml.replace(/<class name="tab"[\s\S]*?<\/class>/, ""));
  expect((await verifyPackageHealth(pkg)).status).toBe("degraded");
});

it("resolves Electron AST constants, aliased imports, variable/nested bridges, destructured params, zero-arg methods, and live CDP introspection", async context => {
  const root = await scratch(context);
  const preload = `
    import * as el from "electron";
    const { invoke, sendSync } = el.ipcRenderer;
    const PREFIX = "workspace";
    const CH = { LIST: PREFIX + ":list", CREATE: PREFIX + ":create", PING: \`\${PREFIX}:ping\` };
    const filesNs = {
      read: ({ path, encoding = "utf8" }) => invoke("files:read", { path, encoding }),
    };
    const baseApi = {
      list: () => invoke(CH.LIST),
      ping: () => sendSync(CH.PING),
    };
    const api = Object.freeze({
      ...baseApi,
      create: (payload) => invoke(CH.CREATE, payload),
      files: filesNs,
    });
    el.contextBridge.exposeInMainWorld("studioApi", api);
  `;
  const main = `
    const e = require("electron");
    const mainIpc = e.ipcMain;
    const PREFIX = "workspace";
    const CREATE = PREFIX + ":create";
    mainIpc.handleOnce(CREATE, async (_ev, { title, count = 3 }) => ({ title, count }));
    mainIpc.handle(PREFIX + ":list", async () => []);
  `;
  const findings = [...scanElectronJavaScript(preload, "preload.js"), ...scanElectronJavaScript(main, "main.js")];
  expect(findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "ipc-handle", name: "workspace:create", params: ["payload"] }),
    expect.objectContaining({ kind: "ipc-handle", name: "workspace:list", params: [] }),
    expect.objectContaining({
      kind: "bridge", name: "studioApi",
      methods: expect.arrayContaining([
        expect.objectContaining({ name: "list", params: [], ipcChannel: "workspace:list", ipcMode: "invoke" }),
        expect.objectContaining({ name: "ping", params: [], ipcChannel: "workspace:ping", ipcMode: "sendSync" }),
        expect.objectContaining({ name: "files.read", path: ["files", "read"], ipcChannel: "files:read" }),
      ]),
    }),
  ]));

  await Promise.all([writeFile(join(root, "preload.js"), preload), writeFile(join(root, "main.js"), main)]);
  const { draftPackage } = await deconstructTarget({ appPath: root, includeZeroArgBridgeMethods: true });
  const ids = draftPackage.capabilities.map(c => c.id);
  expect(ids).toEqual(expect.arrayContaining([
    "inspect-studioApi", "bridge-studioapi-list", "bridge-studioapi-ping", "bridge-studioapi-create", "bridge-studioapi-files.read",
  ]));
  const filesRead = draftPackage.capabilities.find(c => c.id === "bridge-studioapi-files.read")!;
  expect(filesRead.inputSchema.properties).toMatchObject({
    payload: { type: "object", properties: { path: {}, encoding: { type: "string", default: "utf8" } }, required: ["path"] },
  });
  expect((await verifyPackageContracts(draftPackage)).status).toBe("passed");

  // Exercise live CDP multi-page selection + runtime bridge introspection.
  let port = 0;
  const http = createServer((req, res) => {
    res.end(JSON.stringify([
      { id: "p1", type: "page", title: "Home", url: "http://127.0.0.1/home", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/p1` },
      { id: "p2", type: "page", title: "Editor", url: "http://127.0.0.1/editor", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/p2` },
    ]));
  });
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", (socket, req) => socket.on("message", raw => {
    const cmd = JSON.parse(raw.toString());
    const value = cmd.params?.expression?.includes("liveBridges")
      ? { globals: ["liveApi"], liveBridges: req.url?.endsWith("/p2") ? [{ name: "liveApi", methods: [{ name: "save", arity: 1 }] }] : [] }
      : { page: req.url };
    socket.send(JSON.stringify({ id: cmd.id, result: { result: { value } } }));
  }));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  port = (http.address() as { port: number }).port;
  try {
    const targets = await probeCdpRuntime(port);
    expect(targets.find(t => t.id === "p2")?.liveBridges).toEqual([{ name: "liveApi", methods: [{ name: "save", arity: 1 }] }]);
    const dispatcher = new DriverDispatcher();
    try {
      const cdpPkg = validateConnectPackage({
        irVersion: "1.0", id: "cdp-multi", name: "CDP Multi", version: "1.0.0", description: "CDP filter",
        sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false },
        capabilities: [{
          id: "eval-editor", name: "Eval Editor", description: "", safetyLevel: "read-only", inputSchema: emptyInput, evidence: [],
          binding: { type: "cdp", targetPort: port, targetUrlPattern: "/editor", expressionTemplate: "1+1" },
        }],
      });
      expect(await dispatcher.executeCapability(cdpPkg, "eval-editor")).toMatchObject({ ok: true, output: { page: "/devtools/page/p2" } });
    } finally { await dispatcher.close(); }
  } finally {
    for (const c of ws.clients) c.terminate();
    await new Promise<void>(r => ws.close(() => r()));
    await new Promise<void>(r => http.close(() => r()));
  }
});

it("clusters parametric routes, ObjectIds/ULIDs/prefixed IDs, GraphQL operations, and JSON-RPC 2.0 without leaking values", () => {
  const origin = "http://127.0.0.1:8080";
  const pkg = synthesizeCapabilitiesFromHttpTraces([
    { method: "GET", url: origin + "/docs/507f1f77bcf86cd799439011" },
    { method: "GET", url: origin + "/users/usr_secret123456" },
    { method: "GET", url: origin + "/repos/alpha/issues" },
    { method: "GET", url: origin + "/repos/beta/issues" },
    { method: "GET", url: origin + "/repos/gamma/issues" },
    { method: "POST", url: origin + "/graphql", requestBody: {
      operationName: "ListProjects", query: "query ListProjects($limit: Int) { projects(limit: $limit) { id } }",
      variables: { limit: 10, token: "never-leak-token" },
    } },
    { method: "POST", url: origin + "/graphql", requestBody: {
      operationName: "CreateProject", query: "mutation CreateProject($name: String!) { createProject(name: $name) { id } }",
      variables: { name: "private-proj-name" },
    } },
    { method: "POST", url: origin + "/rpc", requestBody: {
      jsonrpc: "2.0", id: 1, method: "workspace.search", params: { query: "private-search-value", limit: 5 },
    } },
  ]);
  const serialized = JSON.stringify(pkg);
  expect(serialized).not.toMatch(/507f1f77bcf86cd799439011|usr_secret123456|alpha|beta|gamma|never-leak-token|private-proj-name|private-search-value/);
  const names = pkg.capabilities.map(c => c.name);
  expect(names).toEqual(expect.arrayContaining([
    "GET /docs/{{id}}", "GET /users/{{id}}", "GET /repos/{{id}}/issues",
    "GraphQL ListProjects", "GraphQL CreateProject", "JSON-RPC workspace.search",
  ]));
  expect(pkg.capabilities.find(c => c.name === "GraphQL ListProjects")?.safetyLevel).toBe("read-only");
  expect(pkg.capabilities.find(c => c.name === "GraphQL CreateProject")?.safetyLevel).toBe("mutating");
});

it("synthesizes regex-constrained witnesses for all Hub templates and deduplicates/ranks capabilities in fusion", async () => {
  for (const [pattern, min] of [
    ["^(?!-)[^\\u0000-\\u001f\\u007f]+\\.[bB][lL][eE][nN][dD]$", 1],
    ["^https?://[^/@?#\\s\\\\]+(?:[/?#][^\\s\\\\]*)?$", 8],
    ["^[0-9a-fA-F]{24}$", 24],
    ["^notes://[^\\u0000-\\u001f\\u007f]+$", 9],
  ] as const) {
    const samples = synthesizeRegexSamples(pattern, min, 512);
    expect(samples.length, pattern).toBeGreaterThan(0);
    expect(new RegExp(pattern).test(samples[0]), pattern).toBe(true);
  }
  const complex = synthesizeCapabilityInput({
    type: "object",
    properties: {
      blend: { type: "string", pattern: "^(?!-)[^\\u0000-\\u001f\\u007f]+\\.blend$" },
      url: { type: "string", format: "uri", pattern: "^https?://[^/@?#\\s\\\\]+$" },
      oid: { type: "string", pattern: "^[0-9a-fA-F]{24}$" },
    },
    required: ["blend", "url", "oid"],
    additionalProperties: false,
  });
  expect(complex.ok).toBe(true);

  for (const template of listHubTemplates()) {
    if (template.parameters.includes("dbPath")) continue;
    const pkg = materializeHubTemplate(template.id,
      template.parameters.includes("cwd") ? { cwd: "." } : template.parameters.includes("vaultDir") ? { vaultDir: "." } : {});
    expect(await verifyPackageContracts(pkg), template.id).toMatchObject({ status: "passed", summary: { skipped: 0, failed: 0 } });
  }

  const dupA: Capability = {
    id: "dup-a", name: "Dup A", description: "Short", safetyLevel: "read-only", inputSchema: emptyInput,
    binding: { type: "exec", binary: "/usr/bin/true", argsTemplate: [] },
    evidence: [{ layer: "L1-SYSTEM", source: "/a", locator: "a", confidence: 0.9 }],
  };
  const dupB: Capability = {
    ...dupA, id: "dup-b", description: "Longer descriptive summary",
    evidence: [{ layer: "L0-PROTOCOL", source: "/a", locator: "b", confidence: 1 }],
  };
  const axCap: Capability = {
    id: "ui-btn", name: "Button", description: "UI button", safetyLevel: "destructive", inputSchema: emptyInput,
    binding: { type: "os-ax", bundleId: "org.example", selectorPath: "AXApplication/AXButton[@desc='Send']", action: "AXPress" },
    evidence: [{ layer: "L3-UI-AX", source: "org.example", locator: "AXApplication/AXButton[@desc='Send']", confidence: 0.75 }],
  };
  expect(isValidAxSelector("AXApplication/AXButton[@desc='Send']")).toBe(true);
  const fused = fuseCapabilities([axCap, dupA, dupB]);
  expect(fused.summary.deduplicatedCount).toBe(1);
  expect(fused.capabilities).toHaveLength(2);
  expect(fused.capabilities[0].id).toBe("dup-b");
  expect(fused.capabilities[0].evidence).toHaveLength(2);
  expect(fused.summary.readinessScore).toBeGreaterThan(70);
});

it.skipIf(process.platform !== "darwin")("runs the Universal Auto-Converter across SQLite, Plist, synthetic .app with embedded CLI, and real macOS Notes/CLIs", async context => {
  const root = await scratch(context);
  const stateDir = join(root, "state");

  // 1. SQLite target
  const dbPath = join(root, "catalog.sqlite");
  const db = new DatabaseSync(dbPath);
  try { db.exec("CREATE TABLE products(id INTEGER PRIMARY KEY, title TEXT); INSERT INTO products VALUES (1, 'Synth');"); }
  finally { db.close(); }

  // 2. Binary Plist target
  const plistPath = join(root, "prefs.plist");
  await writeFile(plistPath, JSON.stringify({ theme: "dark", count: 7 }));
  await run("/usr/bin/plutil", ["-convert", "binary1", "--", plistPath], { timeout: 5000 });

  // 3. Synthetic .app bundle combining URL scheme, Document types, Electron ASAR, and Embedded CLI
  const appPath = join(root, "PolyApp.app");
  const contents = join(appPath, "Contents");
  const embeddedBin = join(contents, "Resources", "app", "bin", "polyctl");
  await mkdir(dirname(embeddedBin), { recursive: true });
  await writeFile(embeddedBin, `#!/bin/sh
if [ "$1" = "--help" ]; then
  printf '%s\\n' 'Usage: polyctl <command>' '' 'Commands:' '  status  Read app status'
elif [ "$1" = "status" ] && [ "$2" = "--help" ]; then
  printf '%s\\n' 'Usage: polyctl status' '' 'Read current status.'
else
  printf '{"status":"ok"}\\n'
fi
`, { mode: 0o700 });
  await writeFile(join(contents, "Info.plist"), [
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>',
    "<key>CFBundleIdentifier</key><string>org.example.polyapp</string>",
    "<key>CFBundleName</key><string>PolyApp</string>",
    "<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>polyapp</string></array></dict></array>",
    "<key>CFBundleDocumentTypes</key><array><dict><key>CFBundleTypeExtensions</key><array><string>poly</string></array></dict></array>",
    "</dict></plist>",
  ].join("\n"));
  const asarSrc = join(root, "asar-src");
  await mkdir(asarSrc);
  await writeFile(join(asarSrc, "preload.js"), "const { contextBridge, ipcRenderer } = require('electron');\nconst api = { getState: () => ipcRenderer.invoke('state:get') };\ncontextBridge.exposeInMainWorld('polyApi', api);\n");
  await createPackage(asarSrc, join(contents, "Resources", "app.asar"));

  const daemon = await new EverythingConnectDaemon({ stateDir, port: 0, workspaceDir: workspace, driverContext: { cwd: root } }).start();
  const client = new DaemonClient({ stateDir, fallback: false });
  try {
    const sqliteConv = await client.convert({ target: dbPath, register: true });
    expect(sqliteConv).toMatchObject({ detectedKind: "sqlite", verification: { status: "passed" } });
    expect(await client.call({ packageId: sqliteConv.package.id, capabilityId: "get_products", args: { key: 1 } }))
      .toMatchObject({ ok: true, output: [{ id: 1, title: "Synth" }] });

    const plistConv = await client.convert({ target: plistPath });
    expect(plistConv).toMatchObject({ detectedKind: "plist", verification: { status: "passed" } });

    const appConv = await client.convert({ target: appPath, exposeProtocols: { cli: true, mcp: true, acp: true, openapi: true }, register: true });
    expect(appConv.detectedKind).toBe("macos-app");
    expect(appConv.strategies).toEqual(expect.arrayContaining(["deconstruct-l1-l4", "embedded-cli:polyctl", "generic-ax-controls"]));
    expect(appConv.verification?.status).toBe("passed");
    expect(appConv.package.capabilities.map(c => c.id)).toEqual(expect.arrayContaining([
      "polyctl-status", "open-polyapp-url", "open-document", "bridge-polyapi-getstate", "ax-snapshot-ui", "ax-find-ui",
    ]));
    expect(await client.call({ packageId: appConv.package.id, capabilityId: "polyctl-status" }))
      .toMatchObject({ ok: true, output: { status: "ok" } });

    // Real macOS Notes.app via name resolution + AppIntents + SDEF object-model synthesis
    const notesConv = await client.convert({ target: "Notes" });
    expect(notesConv.detectedKind).toBe("macos-app");
    expect(notesConv.verification?.status).toBe("passed");
    const l1Data = notesConv.deconstructReport?.probes.find(p => p.layer === "L1-SYSTEM")?.data as SystemData;
    expect(l1Data.appIntents?.totalActions).toBeGreaterThan(0);
    expect(notesConv.package.capabilities.map(c => c.id)).toEqual(expect.arrayContaining([
      "sdef-list-notes", "sdef-search-notes", "open-notes-url",
    ]));

    // Real CLI via `ec convert`
    const env = { ...process.env, ECONNECT_HOME: stateDir };
    const swOut = JSON.parse((await run(process.execPath, [cli, "convert", "sw_vers", "--json"], { cwd: root, env, timeout: 10_000 })).stdout);
    expect(swOut).toMatchObject({ detectedKind: "cli", verification: { status: "passed" } });
    const help = (await run(resolveAxProbe(), ["help"], { timeout: 5000 })).stdout;
    expect(help).toContain("AXSnapshot");
    expect(help).toContain("AXFind");
  } finally {
    await Promise.all([client.close(), daemon.close()]);
  }
}, 40_000);
