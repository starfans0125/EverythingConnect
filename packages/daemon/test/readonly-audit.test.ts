import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { EverythingConnectControlMcpServer } from "../dist/index.js";
import { AuditStore } from "../src/audit-store.js";

it("looks up operational metadata by receipt on read-only MCP without materializing the audit", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-lookup-audit-")), path = join(dir, "audit.sqlite"), writer = new AuditStore(path, 5);
  const sql = new DatabaseSync(path), server = new EverythingConnectControlMcpServer({ stateDir: dir, readOnly: true });
  const client = new Client({ name: "audit-reader", version: "1" }), [a, b] = InMemoryTransport.createLinkedPair();
  ctx.onTestFinished(async () => { await client.close(); await server.close(); sql.close(); await rm(dir, { recursive: true, force: true }); });
  sql.exec("CREATE TRIGGER hold BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END");
  try {
    writer.append({ id: "one", receiptId: "task-one", timestamp: new Date().toISOString(), packageId: "notes", capabilityId: "save", protocol: "studio",
      safetyLevel: "mutating", dryRun: false, args: { note: "private fixture input" }, status: "failed", resultSummary: "private fixture error",
      evidenceUsed: [{ layer: "L1-SYSTEM", source: "fixture", locator: "private fixture locator", confidence: 1 }], durationMs: 2 });
  } finally { writer.close(); }
  sql.exec("DROP TRIGGER hold");
  await server.connect(b); await client.connect(a);
  const name = "ec_get_call_audit";
  expect((await client.listTools()).tools.find(t => t.name === name)?.annotations?.readOnlyHint).toBe(true);
  expect((await client.callTool({ name, arguments: {} })).isError).toBe(true);
  const result = await client.callTool({ name, arguments: { receiptId: "task-one" } });
  const text = Array.isArray(result.content) && result.content.find(block => block.type === "text")?.text;
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(text).entries).toMatchObject([{ id: "one", receiptId: "task-one", auditSource: "writer-checkpoint", evidenceCount: 1 }]);
  expect(text).not.toContain("private fixture");
  expect(sql.prepare("SELECT count(*) AS n FROM audit_entries").get()?.n).toBe(0);
});
