import { writeFileSync } from "node:fs";
import { access, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi, type TestContext } from "vitest";
import { EverythingConnectControlMcpServer, PackageRegistry } from "../dist/index.js";

function document(id: string, capability = "read") {
  return JSON.stringify({ irVersion: "2.0", id, name: id, version: "1", description: "Catalog fixture",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: false },
    capabilities: [{ id: capability, name: "Reader", description: "Read", safetyLevel: "read-only",
      inputSchema: { type: "object" }, binding: { type: "exec", binary: process.execPath, argsTemplate: ["--version"] }, evidence: [] }] });
}

async function fixture(ctx: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-mcp-catalog-"));
  let validations = 0;
  const registry = new PackageRegistry({ stateDir, validateSnapshot: () => { validations++; } });
  const server = new EverythingConnectControlMcpServer({ registry, readOnly: true });
  const client = new Client({ name: "catalog-observer", version: "1" });
  ctx.onTestFinished(async () => { await client.close(); await server.close(); await rm(stateDir, { recursive: true, force: true }); });
  await mkdir(registry.packagesDir);
  return { registry, server, client, validations: () => validations,
    path: (id: string) => join(registry.packagesDir, id + ".json"),
    async start() {
      const [a, b] = InMemoryTransport.createLinkedPair();
      const protocol = await server.connect(b);
      await client.connect(a);
      return protocol;
    },
    async tools() { return (await client.listTools()).tools.map(t => t.name); },
  };
}

it("observes a package added while the previous catalog was being published", async ctx => {
  const f = await fixture(ctx);
  await f.registry.loadAll();
  f.registry.once("change", () => writeFileSync(f.path("late"), document("late")));
  await writeFile(f.path("first"), document("first"));
  await f.start();
  expect(await f.tools()).toContain("late.read");
});

it("publishes one tool and resource update per snapshot while preserving individual package events", async ctx => {
  const f = await fixture(ctx);
  const protocol = await f.start();
  const toolsChanged = vi.spyOn(protocol, "sendToolListChanged");
  const resourcesChanged = vi.spyOn(protocol, "sendResourceListChanged");
  const changed: string[] = [];
  f.registry.on("change", change => changed.push(change.packageId));
  for (const id of ["a", "b", "c"]) await writeFile(f.path(id), document(id));
  expect(await f.tools()).toEqual(expect.arrayContaining(["a.read", "b.read", "c.read"]));
  expect(changed.sort()).toEqual(["a", "b", "c"]);
  expect(toolsChanged).toHaveBeenCalledTimes(1);
  expect(resourcesChanged).toHaveBeenCalledTimes(1);
  await f.tools();
  expect(toolsChanged).toHaveBeenCalledTimes(1);
});

it("releases shared registry listeners and keeps a closed server from reopening storage", async ctx => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-mcp-close-"));
  ctx.onTestFinished(() => rm(stateDir, { recursive: true, force: true }));
  const registry = new PackageRegistry({ stateDir });
  const external = vi.fn();
  registry.on("change", external);
  const server = new EverythingConnectControlMcpServer({ registry });
  await server.close();
  const [, transport] = InMemoryTransport.createLinkedPair();
  await expect(server.connect(transport)).rejects.toThrow(/closed/);
  await expect(access(join(stateDir, "receipts.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(registry.eventNames().reduce((n, event) => n + registry.listenerCount(event), 0)).toBe(1);
  await registry.register(JSON.parse(document("after-close")));
  expect(external).toHaveBeenCalledTimes(1);
});

it("detects in-place edits retaining the same file size and modification time", async ctx => {
  const f = await fixture(ctx);
  const timestamp = new Date("2025-01-01T00:00:00Z");
  const path = f.path("same");
  await writeFile(path, document("same", "old"));
  await utimes(path, timestamp, timestamp);
  await f.start();
  expect(await f.tools()).toContain("same.old");
  await writeFile(path, document("same", "new"));
  await utimes(path, timestamp, timestamp);
  const tools = await f.tools();
  expect(tools).toContain("same.new");
  expect(tools).not.toContain("same.old");
});

it("reuses the validated catalog across searches and inspections while files are unchanged", async ctx => {
  const f = await fixture(ctx);
  await writeFile(f.path("source"), document("source"));
  await f.start();
  const baseline = f.validations();
  for (const name of ["ec_search_capabilities", "ec_list_packages", "ec_search_capabilities"]) {
    const res = await f.client.callTool({ name, arguments: {} });
    expect(res.isError).toBeFalsy();
  }
  expect(f.validations()).toBe(baseline);
  const forced = await f.client.callTool({ name: "ec_list_packages", arguments: { refresh: true } });
  expect(forced.isError).toBeFalsy();
  expect(f.validations()).toBe(baseline + 1);
  await f.tools();
  expect(f.validations()).toBe(baseline + 1);
});

it("lists resource descriptors without materializing the overview or copying full definitions", async ctx => {
  const f = await fixture(ctx);
  await writeFile(f.path("notes"), document("notes"));
  await f.start(); await f.tools();
  const full = vi.spyOn(f.registry, "list"), summaries = vi.spyOn(f.registry, "listPackageSummaries");
  const uri = "econnect://control/overview";
  expect((await f.client.listResources()).resources.some(row => row.uri === uri)).toBe(true);
  expect(summaries).not.toHaveBeenCalled();
  const overview = await f.client.readResource({ uri });
  const content = overview.contents[0];
  if (!("text" in content)) throw new Error("Expected the JSON overview as text");
  expect(JSON.parse(content.text)).toMatchObject({ packageCount: 1, packages: [{ id: "notes", capabilities: 1 }] });
  expect(summaries).toHaveBeenCalledTimes(1);
  expect(full).not.toHaveBeenCalled();
  f.registry.listPackageSummaries()[0].exposedProtocols.mcp = false;
  expect(f.registry.get("notes")?.exposedProtocols.mcp).toBe(true);
});

it("ranks the full catalog before rendering matches and refreshes search on edits", async ctx => {
  const f = await fixture(ctx);
  const first = JSON.parse(document("a"));
  const pinned = { ...JSON.parse(document("z")), pinned: true, exposedProtocols: { cli: true, mcp: false, acp: false } };
  pinned.capabilities[0].inputSchema = { type: "object", properties: { label: { const: "verified" } }, required: ["label"] };
  await writeFile(f.path("a"), JSON.stringify(first)); await writeFile(f.path("z"), JSON.stringify(pinned));
  await f.start();
  const list = vi.spyOn(f.registry, "list");
  const search = async () => {
    const reply = await f.client.callTool({ name: "ec_search_capabilities", arguments: { query: "读取", limit: 1 } });
    const item = reply.content;
    if (!Array.isArray(item) || item[0]?.type !== "text" || reply.isError) throw new Error("Expected search results");
    return JSON.parse(item[0].text);
  };
  expect(await search()).toMatchObject({ matchCount: 1, matches: [{ mcpToolName: "z.read", callExample: { args: { label: "verified" } } }] });
  expect(await search()).toMatchObject({ matches: [{ packageId: "z" }] });
  expect(list).not.toHaveBeenCalled();
  await rm(f.path("z"));
  expect(await search()).toMatchObject({ matches: [{ packageId: "a" }] });
});

it("reads control package documents from the active catalog generation", async ctx => {
  const f = await fixture(ctx);
  const source = JSON.parse(document("notes", "before"));
  await writeFile(f.path("notes"), JSON.stringify(source));
  await f.start();
  const base = "econnect://packages/notes/";
  const read = async (key: string) => {
    const value = (await f.client.readResource({ uri: base + key })).contents[0];
    if (!("text" in value)) throw new Error("Expected text");
    return value.text;
  };
  expect((await f.client.listResources()).resources.filter(r => r.uri.startsWith(base)).map(r => r.uri))
    .toEqual(["ir", "skill", "tools"].map(k => base + k));
  expect(JSON.parse(await read("ir")).capabilities[0].id).toBe("before");
  expect(await read("skill")).toContain("before");
  expect(await read("tools")).toContain("before");
  source.capabilities[0].id = "after";
  await writeFile(f.path("notes"), JSON.stringify(source));
  const updated = await read("tools");
  expect(updated).toContain("after");
  expect(updated).not.toContain("notes.before");
  await rm(f.path("notes"));
  await expect(read("tools")).rejects.toThrow(/Unknown resource/);
});

it("quarantines ambiguous on-disk JSON until field names are unique", async ctx => {
  const f = await fixture(ctx);
  const valid = document("records");
  const ambiguous = valid.replace('"name":"records"', '"name":"records","\\u006eame":"another"');
  await writeFile(f.path("records"), ambiguous);
  await f.start();
  expect(await f.tools()).not.toContain("records.read");
  expect(f.registry.listQuarantined()).toMatchObject([{ filename: "records.json", reason: expect.stringMatching(/duplicate/i) }]);
  await writeFile(f.path("records"), valid);
  expect(await f.tools()).toContain("records.read");
  expect(f.registry.listQuarantined()).toEqual([]);
});
