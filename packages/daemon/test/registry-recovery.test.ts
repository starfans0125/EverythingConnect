import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { expect, it, type TestContext } from "vitest";
import { DaemonClient, EverythingConnectDaemon, PackageRegistry } from "../dist/index.js";

async function state(ctx: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-registry-"));
  ctx.onTestFinished(() => rm(stateDir, { recursive: true, force: true }));
  return stateDir;
}

function pkg(id: string, dependency?: string, target = "read") {
  const read = { id: "read", name: "Read", description: "Read", safetyLevel: "read-only",
    inputSchema: { type: "object" }, binding: { type: "exec", binary: process.execPath, argsTemplate: ["--version"] }, evidence: [] };
  const capabilities = dependency ? [read, { ...read, id: "flow", binding: {
    type: "pipeline", steps: [{ id: "step", packageId: dependency, capabilityId: target }],
  } }] : [read];
  return { irVersion: "2.0", id, name: id, version: "1.0.0", description: "Registry fixture",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities };
}

it("restores a valid federated catalog independently of filename order and validates it once", async ctx => {
  const stateDir = await state(ctx);
  const writer = new PackageRegistry({ stateDir });
  await writer.register(pkg("z-source"));
  await writer.register(pkg("m-transform", "z-source"));
  await writer.register(pkg("a-report", "m-transform", "flow"));
  let validations = 0;
  const registry = new PackageRegistry({ stateDir, validateSnapshot: () => { validations++; } });
  expect((await registry.loadAll()).map(p => p.id)).toEqual(["a-report", "m-transform", "z-source"]);
  expect(registry.listQuarantined()).toEqual([]);
  expect(validations).toBe(1);
});

it("admits repaired dependency groups in the same publication as the local write", async ctx => {
  const stateDir = await state(ctx), registry = new PackageRegistry({ stateDir });
  await mkdir(registry.packagesDir, { mode: 0o700 });
  await writeFile(join(registry.packagesDir, "flow.json"), JSON.stringify(pkg("flow", "target")));
  await registry.loadAll();
  expect(registry.listQuarantined().map(entry => entry.filename)).toEqual(["flow.json"]);
  const snapshots: string[][] = [], changes: string[] = [];
  registry.on("catalogChanged", () => snapshots.push(registry.list().map(p => p.id)));
  registry.on("change", event => changes.push(event.action + ":" + event.packageId));
  await registry.register(pkg("target", "flow"));
  expect(snapshots).toEqual([["flow", "target"]]);
  expect(changes.sort()).toEqual(["registered:flow", "registered:target"]);
  expect(registry.listQuarantined()).toEqual([]);
  await expect(registry.remove("target")).rejects.toMatchObject({ status: 409 });
  expect((await new PackageRegistry({ stateDir }).loadAll()).map(p => p.id)).toEqual(["flow", "target"]);
});

it("keeps mutually dependent packages with acyclic capabilities when isolating bad neighbors", async ctx => {
  const stateDir = await state(ctx);
  const dir = join(stateDir, "packages");
  await mkdir(dir);
  const files = [pkg("a", "b"), pkg("b", "a"), pkg("c", "d", "flow"), pkg("d", "c", "flow"), pkg("needs-missing", "absent"), pkg("z")];
  for (const file of files) await writeFile(join(dir, file.id + ".json"), JSON.stringify(file));
  await writeFile(join(dir, "bad.json"), "{");
  const registry = new PackageRegistry({ stateDir });
  expect((await registry.loadAll()).map(p => p.id)).toEqual(["a", "b", "z"]);
  expect(registry.listQuarantined().map(q => q.filename)).toEqual(["bad.json", "c.json", "d.json", "needs-missing.json"]);
  expect(await readFile(join(dir, "bad.json"), "utf8")).toBe("{");
  await writeFile(join(dir, "absent.json"), JSON.stringify(pkg("absent")));
  expect((await registry.loadAll()).map(p => p.id)).toEqual(["a", "absent", "b", "needs-missing", "z"]);
});

it("accepts exactly one create-only registration from separate writers", async ctx => {
  const stateDir = await state(ctx);
  const writers = [new PackageRegistry({ stateDir }), new PackageRegistry({ stateDir })];
  await Promise.all(writers.map(r => r.loadAll()));
  const attempts = await Promise.allSettled(writers.map((r, i) => r.register({ ...pkg("shared"), name: "writer-" + i }, { createOnly: true })));
  expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
  expect(attempts.find(a => a.status === "rejected")).toMatchObject({ reason: { status: 409 } });
  const winner = attempts.find(a => a.status === "fulfilled");
  expect((await writers[0].loadAll())[0].name).toBe(winner?.value.name);
});

it("lets a waiting writer continue after the process holding the catalog reservation exits", async ctx => {
  const stateDir = await state(ctx);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.on('message', () => process.exit(0));
    process.send('locked');
  `, join(stateDir, "registry-lock.sqlite")], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const ended = once(child, "exit");
  try {
    await once(child, "message", { signal: AbortSignal.timeout(4000) });
    const registry = new PackageRegistry({ stateDir });
    let settled = false;
    const saving = registry.register(pkg("after-exit"), { createOnly: true }).finally(() => { settled = true; });
    void saving.catch(() => {});
    await delay(75);
    expect(settled).toBe(false);
    child.send("exit");
    await ended;
    expect((await saving).id).toBe("after-exit");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await ended;
  }
});

it("preserves another process's changes to metadata and dependencies during a stale writer's mutation", async ctx => {
  const stateDir = await state(ctx);
  const first = new PackageRegistry({ stateDir });
  await first.register(pkg("source"));
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { PackageRegistry } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const registry = new PackageRegistry({stateDir:process.argv[1]});
    await registry.update("source", JSON.parse(process.argv[2]));
    await registry.register(JSON.parse(process.argv[3]));
  `, stateDir, JSON.stringify({ ...pkg("source"), description: "new metadata" }), JSON.stringify(pkg("dependent", "source"))]);
  expect(await first.setProtocolExposure("source", { mcp: true })).toMatchObject({ description: "new metadata", exposedProtocols: { mcp: true } });
  await expect(first.remove("source")).rejects.toMatchObject({ status: 409 });
  expect((await first.loadAll()).map(p => p.id)).toEqual(["dependent", "source"]);
});

it("preserves a repaired file on quarantine cleanup and requires explicit replacement of a damaged file", async ctx => {
  const stateDir = await state(ctx);
  const registry = new PackageRegistry({ stateDir });
  await mkdir(registry.packagesDir);
  const file = join(registry.packagesDir, "repair.json");
  await writeFile(file, "broken");
  await registry.loadAll();
  await expect(registry.register(pkg("repair"), { createOnly: true })).rejects.toMatchObject({ status: 409 });
  expect(await readFile(file, "utf8")).toBe("broken");
  await writeFile(file, JSON.stringify(pkg("repair")));
  expect(await registry.removeQuarantined("repair.json")).toBe(false);
  expect(registry.get("repair")).toMatchObject({ id: "repair" });
  await writeFile(file, "broken again");
  await registry.register(pkg("repair"), { replace: true });
  expect((await registry.loadAll()).map(p => p.id)).toEqual(["repair"]);
});

it("does not initialize storage for empty receipt lookups or missing package edits", async ctx => {
  const parent = await state(ctx);
  const stateDir = join(parent, "unused");
  const client = new DaemonClient({ stateDir });
  const registry = new PackageRegistry({ stateDir });
  try {
    expect(await client.listReceipts()).toEqual([]);
    expect(await client.getReceipt("absent")).toBeUndefined();
    expect(await readdir(parent)).toEqual([]);
    expect(await registry.remove("absent")).toBe(false);
    expect(await registry.removeQuarantined("absent.json")).toBe(false);
    expect(await registry.setProtocolExposure("absent", { mcp: true })).toBeUndefined();
    await expect(registry.update("absent", pkg("absent"))).rejects.toMatchObject({ status: 404 });
    expect(await readdir(parent)).toEqual([]);
    await mkdir(registry.packagesDir, { recursive: true });
    await expect(registry.update("absent", pkg("absent"), { expectedRevision: "0".repeat(64) })).rejects.toMatchObject({ status: 412 });
    expect(await readdir(stateDir)).toEqual(["packages"]);
  } finally { await client.close(); }
});

it("publishes external registrations after a cold start and follows a replaced package directory", async ctx => {
  const stateDir = await state(ctx);
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 });
  const client = new DaemonClient({ stateDir, fallback: false });
  const outside = new PackageRegistry({ stateDir });
  const visible = () => expect.poll(async () => (await client.listPackages()).map(p => p.id), { timeout: 3000 });
  try {
    await daemon.start();
    expect(await client.listPackages()).toEqual([]);
    await outside.register(pkg("first"));
    await visible().toEqual(["first"]);
    await rename(outside.packagesDir, join(stateDir, "previous"));
    await visible().toEqual([]);
    await mkdir(outside.packagesDir);
    await writeFile(join(outside.packagesDir, "second.json"), JSON.stringify(pkg("second")));
    await visible().toEqual(["second"]);
    await writeFile(join(outside.packagesDir, "second.json"), JSON.stringify({ ...pkg("second"), name: "Updated" }));
    await expect.poll(async () => (await client.getPackage("second"))?.name, { timeout: 3000 }).toBe("Updated");
  } finally { await client.close(); await daemon.close(); }
}, 15_000);
