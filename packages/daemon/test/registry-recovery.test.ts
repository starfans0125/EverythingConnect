import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

it("previews without creating state and installs mutually referring packages in a single catalog change", async ctx => {
  const parent = await state(ctx), stateDir = join(parent, "isolated"), registry = new PackageRegistry({ stateDir });
  const pair = [pkg("left", "right"), pkg("right", "left")];
  const plan = await registry.registerBatch(pair, { preview: true });
  expect(plan).toMatchObject({ applied: false, added: ["left", "right"], reused: [] });
  expect(await readdir(parent)).toEqual([]);
  const snapshots: string[][] = [];
  registry.on("catalogChanged", () => snapshots.push(registry.list().map(item => item.id)));
  expect(await registry.registerBatch(pair, { expectedCatalogRevision: plan.beforeRevision })).toEqual({ ...plan, applied: true });
  expect(snapshots).toEqual([["left", "right"]]);
  const retry = await registry.registerBatch(pair, { expectedCatalogRevision: plan.beforeRevision });
  expect(retry).toMatchObject({ beforeRevision: plan.revision, revision: plan.revision, added: [], reused: ["left", "right"] });
  expect(snapshots).toHaveLength(1);
  const cold = new PackageRegistry({ stateDir });
  expect((await cold.loadAll()).map(item => item.id)).toEqual(["left", "right"]);
  await expect(cold.remove("left")).rejects.toMatchObject({ status: 409 });
  await cold.update("right", pkg("right"));
  await cold.remove("left");
  await cold.setProtocolExposure("right", { acp: true });
  expect(await registry.loadAll()).toMatchObject([{ id: "right", exposedProtocols: { acp: true } }]);
  expect(await readdir(registry.packagesDir)).toEqual([".ec-imports.sqlite"]);
});

it("reuses matching legacy definitions and preserves conflicting or quarantined files across a failed batch", async ctx => {
  const stateDir = await state(ctx), registry = new PackageRegistry({ stateDir });
  await registry.register(pkg("legacy"));
  const original = await readFile(join(registry.packagesDir, "legacy.json"), "utf8");
  const plan = await registry.registerBatch([pkg("new"), pkg("legacy")], { preview: true });
  await registry.register(pkg("other"));
  await expect(registry.registerBatch([pkg("new"), pkg("legacy")], { expectedCatalogRevision: plan.beforeRevision })).rejects.toMatchObject({ status: 412 });
  for (const conflict of [pkg("Legacy"), { ...pkg("legacy"), name: "different" }]) {
    await expect(registry.registerBatch([pkg("new"), conflict])).rejects.toMatchObject({ status: 409 });
  }
  await writeFile(join(registry.packagesDir, "damaged.json"), "original damaged bytes");
  await expect(registry.registerBatch([pkg("new"), pkg("damaged")])).rejects.toMatchObject({ status: 409 });
  expect(await readdir(registry.packagesDir)).not.toContain(".ec-imports.sqlite");
  expect(registry.get("new")).toBeUndefined();
  expect(await registry.registerBatch([pkg("new"), pkg("legacy")])).toMatchObject({ added: ["new"], reused: ["legacy"] });
  expect(await readFile(join(registry.packagesDir, "legacy.json"), "utf8")).toBe(original);
  expect(await readFile(join(registry.packagesDir, "damaged.json"), "utf8")).toBe("original damaged bytes");
});

it("commits import membership with the package rows and rediscovers the original installation after a lost response", async ctx => {
  const parent = await state(ctx), stateDir = join(parent, "state"), registry = new PackageRegistry({ stateDir });
  const source = { rootId: "new", toolkitRevision: "a".repeat(64) };
  const members = [pkg("new", "local"), pkg("local")];
  expect(await registry.listToolkitInstallations()).toEqual([]);
  expect(await readdir(parent)).toEqual([]);
  await registry.register(pkg("local"));
  const preview = await registry.registerBatch(members, { source, preview: true });
  expect(preview.installationId).toBeUndefined();
  expect(await registry.listToolkitInstallations()).toEqual([]);
  const first = await registry.registerBatch(members, { source, expectedCatalogRevision: preview.beforeRevision });
  const reopened = new PackageRegistry({ stateDir });
  const replay = await reopened.registerBatch(members, { source, expectedCatalogRevision: preview.beforeRevision });
  expect(replay).toMatchObject({ added: [], reused: ["local", "new"], installationId: first.installationId });
  expect((await reopened.registerBatch(members, { source, preview: true })).installationId).toBe(first.installationId);
  expect(await reopened.listToolkitInstallations()).toMatchObject([{ ...source, id: first.installationId, status: "active", addedCount: 1, packageCount: 2 }]);
  const newSource = { rootId: "new", toolkitRevision: "b".repeat(64) };
  const reusedPreview = await reopened.registerBatch(members, { source: newSource, preview: true });
  expect(reusedPreview).toMatchObject({ added: [], reused: ["local", "new"] });
  expect(reusedPreview.installationId).toBeUndefined();
  await expect(registry.registerBatch(members, { source: newSource, expectedCatalogRevision: preview.beforeRevision })).rejects.toMatchObject({ status: 412 });
  await reopened.remove("new");
  const repaired = await reopened.registerBatch(members, { source });
  expect(repaired.installationId).not.toBe(first.installationId);
  expect(await registry.listToolkitInstallations()).toMatchObject([{ id: repaired.installationId }]);
  expect((await registry.listToolkitInstallations(true)).map(i => [i.id, i.status])).toContainEqual([first.installationId, "superseded"]);
});

it("preserves the old snapshot for an independent reader during an import and rolls back a killed writer", async ctx => {
  const stateDir = await state(ctx), registry = new PackageRegistry({ stateDir });
  await registry.registerBatch([pkg("prior")]);
  const pair = [pkg("left", "right"), pkg("right", "left")];
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { StatementSync } from 'node:sqlite';
    import { PackageRegistry } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const run = StatementSync.prototype.run;
    StatementSync.prototype.run = function (...args) {
      const result = run.apply(this, args);
      if (this.sourceSQL.startsWith("INSERT INTO packages")) {
        process.send("inserted");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
      }
      return result;
    };
    await new PackageRegistry({stateDir:process.argv[1]}).registerBatch(JSON.parse(process.argv[2]));
  `, stateDir, JSON.stringify(pair)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const ended = once(child, "exit");
  try {
    expect(await once(child, "message", { signal: AbortSignal.timeout(5000) })).toEqual(["inserted", undefined]);
    expect((await registry.loadAll()).map(item => item.id)).toEqual(["prior"]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await ended;
  }
  const cold = new PackageRegistry({ stateDir });
  expect((await cold.loadAll()).map(item => item.id)).toEqual(["prior"]);
  const results = await Promise.all([cold.registerBatch(pair), registry.registerBatch(pair)]);
  expect(results.map(result => result.added.length).sort()).toEqual([0, 2]);
  expect((await cold.loadAll()).map(item => item.id)).toEqual(["left", "prior", "right"]);
});

it("rolls back staged rows on cancellation or a concurrent edit to a legacy file", async ctx => {
  const stateDir = await state(ctx);
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { StatementSync } from 'node:sqlite';
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { PackageRegistry } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const registry=new PackageRegistry({stateDir:process.argv[1]}), base=JSON.parse(process.argv[2]);
    await registry.register(base);
    const run=StatementSync.prototype.run, controller=new AbortController();
    let mode='cancel';
    StatementSync.prototype.run=function(...args) {
      const result=run.apply(this,args);
      if(this.sourceSQL.startsWith('INSERT INTO packages') && args[2]==='first') {
        if(mode==='cancel') setImmediate(()=>controller.abort());
        else writeFileSync(join(registry.packagesDir,base.id+'.json'), JSON.stringify({...base,name:'hand edit'}));
      }
      return result;
    };
    const incoming=[{...base,id:'first'},{...base,id:'second'}];
    const cancelled=await registry.registerBatch(incoming,{signal:controller.signal}).then(()=>false,e=>e.name==='AbortError');
    mode='edit';
    const status=await registry.registerBatch(incoming).then(()=>0,e=>e.status);
    console.log(JSON.stringify({cancelled,status,packages:(await registry.loadAll()).map(p=>[p.id,p.name])}));
  `, stateDir, JSON.stringify(pkg("original"))]);
  expect(JSON.parse(stdout)).toEqual({ cancelled: true, status: 412, packages: [["original", "hand edit"]] });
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

it("cancels queued previews and writers while another connection still holds the catalog reservation", async ctx => {
  const stateDir = await state(ctx), registry = new PackageRegistry({ stateDir });
  const lock = new DatabaseSync(join(stateDir, "registry-lock.sqlite"));
  const active = new AbortController(), queued = new AbortController();
  lock.exec("BEGIN IMMEDIATE");
  try {
    const result = (operation: Promise<unknown>) => operation.then(() => "committed", error => error.message);
    const first = result(registry.registerBatch([pkg("first")], { signal: active.signal }));
    const later = Promise.all([false, true].map(preview => result(registry.registerBatch([pkg("later")], { preview, signal: queued.signal }))));
    await delay(30);
    queued.abort(new Error("left queue"));
    const deadline = AbortSignal.timeout(2000);
    const timeout = new Promise<void>((_, reject) => deadline.addEventListener("abort", () => reject(deadline.reason), { once: true }));
    expect(await Promise.race([later, timeout])).toEqual(["left queue", "left queue"]);
    active.abort(new Error("released writer"));
    expect(await Promise.race([first, timeout])).toBe("released writer");
    await expect(readdir(registry.packagesDir)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { lock.close(); }
  expect(await registry.loadAll()).toEqual([]);
  await registry.registerBatch([pkg("next")]);
  expect(registry.list().map(item => item.id)).toEqual(["next"]);
});

it("lets a live reader and a committing import finish when another SQLite connection releases its lock", async ctx => {
  const stateDir = await state(ctx), registry = new PackageRegistry({ stateDir });
  await registry.registerBatch([pkg("prior")]);
  await registry.loadAll();
  const db = new DatabaseSync(join(registry.packagesDir, ".ec-imports.sqlite"));
  const states: string[] = [];
  registry.on("observation", observation => states.push(observation.state));
  try {
    db.exec("BEGIN EXCLUSIVE");
    const reading = registry.loadAll();
    const [packages] = await Promise.all([reading, delay(60).then(() => db.exec("ROLLBACK"))]);
    expect(packages.map(item => item.id)).toEqual(["prior"]);
    db.exec("BEGIN; SELECT id FROM packages");
    const writing = registry.registerBatch([pkg("next")]);
    const [committed] = await Promise.all([writing, delay(60).then(() => db.exec("ROLLBACK"))]);
    expect(committed.added).toEqual(["next"]);
    expect(states).toEqual([]);
  } finally { db.close(); }
});

it("recovers spilled SQLite pages after an import writer dies before commit", async ctx => {
  const stateDir = await state(ctx), registry = new PackageRegistry({ stateDir });
  await registry.registerBatch([pkg("prior")]);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync, StatementSync } from 'node:sqlite';
    import { statSync } from 'node:fs'; import { join } from 'node:path';
    import { PackageRegistry } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const stateDir=process.argv[1], path=join(stateDir,'packages','.ec-imports.sqlite');
    const before=statSync(path).size;
    const exec=DatabaseSync.prototype.exec, run=StatementSync.prototype.run;
    DatabaseSync.prototype.exec=function(sql) {
      if(sql==='BEGIN IMMEDIATE') exec.call(this,'PRAGMA cache_size=3');
      return exec.call(this,sql);
    };
    StatementSync.prototype.run=function(...args) {
      const result=run.apply(this,args);
      if(this.sourceSQL.startsWith('INSERT INTO packages') && args[2]==='stage12') {
        process.send({mainFileGrew:statSync(path).size>before,journalBytes:statSync(path+'-journal').size});
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);
      }
      return result;
    };
    const base=JSON.parse(process.argv[2]);
    await new PackageRegistry({stateDir}).registerBatch(Array.from({length:20},(_,i)=>({...base,id:'stage'+i,description:'x'.repeat(32768)})));
  `, stateDir, JSON.stringify(pkg("base"))], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const ended = once(child, "exit");
  try {
    const [evidence] = await once(child, "message", { signal: AbortSignal.timeout(5000) });
    expect(evidence.mainFileGrew).toBe(true);
    expect(evidence.journalBytes).toBeGreaterThan(512);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await ended;
  }
  const cold = new PackageRegistry({ stateDir });
  expect((await cold.loadAll()).map(item => item.id)).toEqual(["prior"]);
  expect(await cold.registerBatch([pkg("recovered")])).toMatchObject({ added: ["recovered"] });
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

it("rechecks imported dependencies after reserving the data transaction", async ctx => {
  const stateDir = await state(ctx);
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite'; import { basename, join } from 'node:path';
    import { PackageRegistry, packageRevision } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const stateDir=process.argv[1], members=JSON.parse(process.argv[2]), changed=JSON.parse(process.argv[3]);
    const registry=new PackageRegistry({stateDir});
    await registry.registerBatch(members);
    const target=registry.get('target'), database=join(registry.packagesDir,'.ec-imports.sqlite');
    const exec=DatabaseSync.prototype.exec;
    let injected=false;
    DatabaseSync.prototype.exec=function(sql) {
      if(!injected && sql==='BEGIN IMMEDIATE' && basename(this.prepare('PRAGMA database_list').get().file)==='.ec-imports.sqlite') {
        injected=true;
        const other=new DatabaseSync(database);
        try { other.prepare('UPDATE packages SET definition=?,digest=? WHERE id=?').run(JSON.stringify(changed),packageRevision(changed),changed.id); }
        finally { other.close(); }
      }
      return exec.call(this,sql);
    };
    const status=await registry.remove(target.id,{expectedRevision:packageRevision(target)}).then(()=>200,e=>e.status);
    const fresh=new PackageRegistry({stateDir});
    const packages=(await fresh.loadAll()).map(pkg=>pkg.id);
    console.log(JSON.stringify({injected,status,packages,quarantined:fresh.quarantinedCount}));
  `, stateDir, JSON.stringify([pkg("target"), pkg("later")]), JSON.stringify(pkg("later", "target"))]);
  expect(JSON.parse(stdout)).toEqual({ injected: true, status: 412, packages: ["later", "target"], quarantined: 0 });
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
