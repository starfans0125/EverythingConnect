import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { catalogRevision, DaemonClient, EverythingConnectControlMcpServer, EverythingConnectDaemon, PackageRegistry } from "../dist/index.js";

const pkg = (id: string, name = id) => ({ irVersion: "2.0", id, name, description: "", version: "1", sourceType: "custom",
  sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [] });

it("reconstructs exact net changes across HTTP, CLI and MCP and recognizes the same content after reopening", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-delta-")), daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
  const http = new DaemonClient({ stateDir: dir, fallback: false });
  const control = new EverythingConnectControlMcpServer({ registry: daemon.registry }), agent = new Client({ name: "delta", version: "1" });
  const cli = fileURLToPath(new URL("../../../apps/cli/dist/index.js", import.meta.url));
  const list = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath, [cli, "list", ...args],
    { env: { ...process.env, ECONNECT_HOME: dir } })).stdout);
  try {
    await daemon.start();
    for (const id of ["b", "a", "c"]) await http.register(pkg(id));
    const first = await http.syncCatalog();
    if (first.mode !== "full") throw new Error("Missing initial catalog");
    expect(first.revision).toBe(catalogRevision([...first.packages].reverse()));
    expect(await list("--sync")).toEqual(first);
    const [a, b] = InMemoryTransport.createLinkedPair(); await control.connect(b); await agent.connect(a);
    await http.updatePackage("a", pkg("a", "first")); await http.updatePackage("a", pkg("a", "final"));
    await http.remove("b"); await http.register(pkg("d")); await http.register(pkg("transient")); await http.remove("transient");
    await http.updatePackage("c", pkg("c", "temporary")); await http.updatePackage("c", pkg("c"));
    const delta = await http.syncCatalog(first.revision);
    if (delta.mode !== "delta") throw new Error("Missing catalog delta");
    expect(delta.baseRevision).toBe(first.revision);
    expect(delta.packages.map(p => [p.id, p.name])).toEqual([["a", "final"], ["d", "d"]]); expect(delta.removed).toEqual(["b"]);
    const response = await agent.callTool({ name: "ec_list_packages", arguments: { since: first.revision } });
    const block = Array.isArray(response.content) && response.content.find(item => item.type === "text");
    expect(JSON.parse(block.text)).toEqual(delta);
    expect(await list("--since", delta.revision)).toEqual({ mode: "unchanged", revision: delta.revision });
    const local = new PackageRegistry({ stateDir: dir });
    expect(await local.syncCatalog(delta.revision)).toEqual({ mode: "unchanged", revision: delta.revision });
    expect(await local.syncCatalog(first.revision)).toEqual(await http.syncCatalog());
    await expect(http.syncCatalog("wrong")).rejects.toMatchObject({ status: 400 });
  } finally { await agent.close(); await control.close(); await http.close(); await daemon.close(); await rm(dir, { recursive: true, force: true }); }
}, 12_000);

it("falls back to a full snapshot after a revision ages out", { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-old-revision-")), registry = new PackageRegistry({ stateDir: dir });
  try {
    await registry.register(pkg("a"));
    const first = await registry.syncCatalog();
    for (let i = 0; i < 66; i++) await registry.update("a", pkg("a", String(i)));
    const recent = (await registry.syncCatalog()).revision;
    await registry.update("a", pkg("a", "66"));
    expect(await registry.syncCatalog(first.revision)).toMatchObject({ mode: "full", packages: [{ id: "a", name: "66" }] });
    expect(await registry.syncCatalog(recent)).toMatchObject({ mode: "delta", packages: [{ id: "a", name: "66" }], removed: [] });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("reports notification failures without losing a committed registration or corrupting later deliveries", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-publish-observers-")), registry = new PackageRegistry({ stateDir: dir });
  ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const received: string[] = [];
  registry.once("catalogChanged", () => { throw new Error("consumer unavailable"); });
  registry.once("change", async change => { if (change.package) change.package.name = "edited by subscriber"; throw new Error("listener rejected"); });
  registry.on("change", change => { if (change.package) received.push(change.package.name); });
  expect((await registry.register(pkg("notes", "First"))).name).toBe("First");
  await expect.poll(() => registry.observation.notificationIssue).toMatchObject({ event: "change", count: 2 });
  expect((await registry.update("notes", pkg("notes", "Second"))).name).toBe("Second");
  expect(received).toEqual(["First", "Second"]);
  const cold = new PackageRegistry({ stateDir: dir });
  await cold.refresh(); expect(cold.get("notes")?.name).toBe("Second");
});
