import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { validateConnectPackage } from "@everything-connect/ir";
import { DriverDispatcher } from "@everything-connect/drivers";
import {
  applyHostProjectLinks, ingestAsyncProtocol, ingestGraphql, ingestMcpConfig,
  ingestProjectDirectory, ingestProtobuf, McpGatewayServer, planHostProjectLinks,
} from "../dist/index.js";
import { EverythingConnectControlMcpServer } from "../../daemon/dist/index.js";

describe("Universal protocol compilers, Host Linker 8-target matrix, and Smart Hybrid Router", () => {
  it("compiles GraphQL SDL and executes live operations with /data and /errors projections", async () => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" });
        if (body.variables?.id === "missing") {
          res.end(JSON.stringify({ data: null, errors: [{ message: "User missing" }] }));
        } else {
          res.end(JSON.stringify({
            data: { user: { id: body.variables?.id ?? "u1", name: "Grace", role: "ADMIN" } },
          }));
        }
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;

    try {
      const sdl = `
        enum Role { USER ADMIN }
        input UserFilter { role: Role }
        type User { id: ID! name: String! role: Role! }
        type Query {
          user(id: ID!, filter: UserFilter): User
        }
        type Mutation {
          deleteUser(id: ID!): Boolean
        }
      `;
      const pkg = ingestGraphql(sdl, { endpoint: `http://127.0.0.1:${port}/graphql`, id: "gql-users" });
      expect(pkg.irVersion).toBe("2.0");
      expect(pkg.sourceType).toBe("graphql");
      expect(pkg.capabilities.find(c => c.id === "query-user")?.safetyLevel).toBe("read-only");
      expect(pkg.capabilities.find(c => c.id === "mutation-deleteuser")?.safetyLevel).toBe("destructive");

      const dispatcher = new DriverDispatcher();
      try {
        const hit = await dispatcher.executeCapability(pkg, "query-user", { id: "u-100", filter: { role: "ADMIN" } });
        expect(hit).toMatchObject({ ok: true, output: { id: "u-100", name: "Grace", role: "ADMIN" } });

        const miss = await dispatcher.executeCapability(pkg, "query-user", { id: "missing" });
        expect(miss.ok).toBe(false);
        expect(miss.error).toContain("User missing");
      } finally {
        await dispatcher.close();
      }
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
  });

  it("compiles Protobuf (.proto) services with 64-bit string safety and executes Connect-RPC over HTTP", async () => {
    let capturedHeaders: Record<string, unknown> = {};
    let capturedUrl = "";
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        capturedHeaders = req.headers;
        capturedUrl = req.url ?? "";
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: payload.ledgerId, accepted: true }));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;

    try {
      const proto = `
        syntax = "proto3";
        package billing.v1;
        enum Currency { USD = 0; CNY = 1; }
        message GetLedgerRequest {
          int64 ledgerId = 1;
          Currency currency = 2;
          map<string, string> labels = 3;
          repeated string tags = 4;
        }
        message GetLedgerResponse {
          string id = 1;
          bool accepted = 2;
        }
        service LedgerService {
          rpc GetLedger (GetLedgerRequest) returns (GetLedgerResponse);
        }
      `;
      const pkg = ingestProtobuf(proto, { baseUrl: `http://127.0.0.1:${port}`, id: "ledger-rpc" });
      expect(pkg.sourceType).toBe("protobuf");
      const cap = pkg.capabilities[0];
      expect(cap.safetyLevel).toBe("read-only");
      expect((cap.inputSchema.properties as Record<string, { type: string }>).ledgerId.type).toBe("string");

      const dispatcher = new DriverDispatcher();
      try {
        const res = await dispatcher.executeCapability(pkg, cap.id, {
          ledgerId: "9007199254740999",
          currency: "CNY",
          tags: ["vip"],
        });
        expect(res).toMatchObject({ ok: true, output: { id: "9007199254740999", accepted: true } });
        expect(capturedUrl).toBe("/billing.v1.LedgerService/GetLedger");
        expect(capturedHeaders["connect-protocol-version"]).toBe("1");
      } finally {
        await dispatcher.close();
      }
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
  });

  it("compiles OpenRPC (HTTP JSON-RPC 2.0) and AsyncAPI specs and executes live JSON-RPC round-trips", async () => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sum: (msg.params.a ?? 0) + (msg.params.b ?? 0) } }));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;

    try {
      const openRpcPkg = ingestAsyncProtocol({
        openrpc: "1.2.6",
        info: { title: "Math RPC", version: "1.0.0" },
        servers: [{ url: `http://127.0.0.1:${port}/rpc` }],
        methods: [{
          name: "getSum",
          params: [
            { name: "a", required: true, schema: { type: "integer" } },
            { name: "b", required: true, schema: { type: "integer" } },
          ],
        }],
      });

      const asyncApiPkg = ingestAsyncProtocol({
        asyncapi: "2.6.0",
        info: { title: "Chat Stream", version: "1.0.0" },
        servers: { prod: { url: "ws://127.0.0.1:9001" } },
        channels: {
          chat: {
            publish: {
              message: {
                payload: {
                  type: "object",
                  properties: { text: { type: "string" } },
                  required: ["text"],
                },
              },
            },
          },
        },
      });
      expect(asyncApiPkg.sourceType).toBe("asyncapi");
      expect(asyncApiPkg.capabilities[0].binding.type).toBe("ws");

      const dispatcher = new DriverDispatcher();
      try {
        const rpcRes = await dispatcher.executeCapability(openRpcPkg, "getsum", { a: 19, b: 23 });
        expect(rpcRes).toMatchObject({ ok: true, output: { sum: 42 } });
      } finally {
        await dispatcher.close();
      }
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
  });

  it("imports .mcp.json configs, compiles source project directories, and applies all 8 Host Linker targets safely", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ec-proj-host-"));
    const upstreamPkg = validateConnectPackage({
      irVersion: "2.0",
      id: "upstream-demo",
      name: "Upstream Demo",
      version: "1.0.0",
      description: "Upstream MCP",
      sourceType: "custom",
      sessionStrategy: "stateless",
      exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
      capabilities: [{
        id: "hello",
        name: "Hello",
        description: "Echo hello",
        safetyLevel: "read-only",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        binding: { type: "exec", binary: "/bin/echo", argsTemplate: ["hi"] },
        evidence: [],
      }],
    });

    const gateway = new McpGatewayServer([upstreamPkg]);
    const listener = await gateway.listen({ port: 0 });
    try {
      const importedMcp = await ingestMcpConfig({
        mcpServers: { demoServer: { url: listener.url } },
      }, { id: "imported-mcp-bundle" });
      expect(importedMcp.capabilities.map(c => c.id)).toContain("hello");

      const projDir = join(dir, "sample-project");
      await mkdir(projDir, { recursive: true });
      await writeFile(join(projDir, "package.json"), JSON.stringify({
        name: "@acme/sample-project",
        scripts: { test: "echo ok", lint: "echo lint" },
      }));
      await writeFile(join(projDir, "Makefile"), "build:\n\t@echo building\n");
      await writeFile(join(projDir, "schema.graphql"), "type Query { status: String }\n");

      const projPkg = await ingestProjectDirectory(projDir);
      expect(projPkg.sourceType).toBe("project");
      const projIds = projPkg.capabilities.map(c => c.id);
      expect(projIds).toEqual(expect.arrayContaining(["npm-test", "make-build", "query-status"]));

      const hostDir = join(dir, "host-workspace");
      await mkdir(join(hostDir, ".codex"), { recursive: true });
      await writeFile(join(hostDir, ".codex", "config.toml"), 'model = "gpt-5"\n\n[mcp_servers."existing-user"]\ncommand = "npx"\n');

      const plan = planHostProjectLinks([projPkg], {
        targetDir: hostDir,
        stateDir: join(dir, "state"),
        cliCommand: "ec",
        targets: ["mcp-json", "cursor", "zed", "skills", "antigravity", "claude-desktop", "codex", "tool-schemas"],
      });
      const applied = applyHostProjectLinks(plan, { overwrite: true });
      expect(applied.written.length).toBeGreaterThanOrEqual(10);

      const codexToml = await readFile(join(hostDir, ".codex", "config.toml"), "utf8");
      expect(codexToml).toContain('[mcp_servers."existing-user"]');
      expect(codexToml).toContain(`[mcp_servers."${projPkg.id}"]`);
      expect(await readFile(join(hostDir, ".agent", "mcp_config.json"), "utf8")).toContain(projPkg.id);
      expect(await readFile(join(hostDir, "schemas", `${projPkg.id}.TOOLS.md`), "utf8")).toContain("TOOLS.md");
      expect(await readFile(join(hostDir, "schemas", `${projPkg.id}.gemini.tools.json`), "utf8")).toContain("functionDeclarations");
    } finally {
      await gateway.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("activates Smart Hybrid Router above maxFlatTools, keeps pinned packages flat, searches CN/EN capabilities, and records Task Receipts", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "ec-hybrid-router-"));
    const control = new EverythingConnectControlMcpServer({
      stateDir,
      toolMode: "hybrid",
      maxFlatTools: 10,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await control.connect(serverTransport);
    const client = new Client({ name: "router-test-agent", version: "1.0.0" });
    await client.connect(clientTransport);

    try {
      await control.registry.register({
        irVersion: "2.0",
        id: "core-pinned",
        name: "Core Pinned",
        version: "1.0.0",
        description: "Always flattened package",
        sourceType: "custom",
        sessionStrategy: "stateless",
        pinned: true,
        exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
        capabilities: Array.from({ length: 3 }, (_, i) => ({
          id: `pin-${i + 1}`,
          name: `Pinned Tool ${i + 1}`,
          description: "Pinned capability",
          safetyLevel: "read-only" as const,
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          binding: { type: "exec" as const, binary: process.execPath, argsTemplate: ["-e", "console.log(process.argv[1])", "--", `pin-${i + 1}`] },
          evidence: [],
        })),
      });

      await control.registry.register({
        irVersion: "2.0",
        id: "bulk-unpinned",
        name: "Bulk Unpinned Suite",
        version: "1.0.0",
        description: "Collapsed behind smart router",
        sourceType: "custom",
        sessionStrategy: "stateless",
        exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
        capabilities: Array.from({ length: 15 }, (_, i) => ({
          id: i === 14 ? "window-read-special" : `bulk-${i + 1}`,
          name: i === 14 ? "读取归档窗口内容" : `Bulk Op ${i + 1}`,
          description: i === 14 ? "Read special archived window text" : "Bulk operation",
          safetyLevel: "read-only" as const,
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          binding: { type: "exec" as const, binary: process.execPath, argsTemplate: ["-e", "process.stdout.write('special-ok')"] },
          evidence: [],
        })),
      });

      const listed = (await client.listTools()).tools.map(t => t.name);
      expect(listed).toContain("core-pinned.pin-1");
      expect(listed).not.toContain("bulk-unpinned.bulk-1");
      expect(listed).toContain("ec_recover_toolkit");
      expect(listed).toContain("ec_import_toolkit");
      expect(listed).toContain("ec_list_toolkit_installations");
      expect(listed).toContain("ec_uninstall_toolkit");
      expect(listed).toContain("ec_upgrade_toolkit");
      expect(listed).toContain("ec_rollback_toolkit");
      expect(listed).toContain("ec_toolkit_rollback_point");
      expect(listed).toContain("ec_verify_toolkit_installation");
      expect(listed).toContain("ec_get_installation_repair");
      expect(listed).toContain("ec_backup_toolkit_installation");
      expect(listed).toContain("ec_recover_task_receipt");
      expect(listed).toContain("ec_get_call_audit");
      expect(listed).toContain("ec_observe_job");
      expect(listed).toContain("ec_list_jobs");
      expect(listed.filter(name => name.startsWith("ec_"))).toHaveLength(35);
      expect(listed.filter(name => !name.startsWith("ec_"))).toHaveLength(3);

      const searchRaw = await client.callTool({
        name: "ec_search_capabilities",
        arguments: { query: "读取 窗口" },
      });
      const searchData = JSON.parse((searchRaw.content as [{ text: string }])[0].text);
      expect(searchData.routerActive).toBe(true);
      expect(searchData.collapsedToolCount).toBe(15);
      expect(searchData.matches[0].capabilityId).toBe("window-read-special");

      const callRaw = await client.callTool({
        name: "ec_call_capability",
        arguments: { packageId: "bulk-unpinned", capabilityId: "window-read-special", args: {} },
      });
      const callData = JSON.parse((callRaw.content as [{ text: string }])[0].text);
      expect(callData).toMatchObject({ ok: true, output: "special-ok" });
      expect(callData.receiptId).toBeTypeOf("string");

      const receiptRaw = await client.callTool({
        name: "ec_get_receipt",
        arguments: { receiptId: callData.receiptId },
      });
      const receipt = JSON.parse((receiptRaw.content as [{ text: string }])[0].text);
      expect(receipt).toMatchObject({
        id: callData.receiptId,
        packageId: "bulk-unpinned",
        capabilityId: "window-read-special",
        state: "completed",
      });
    } finally {
      await client.close();
      await control.close();
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});
