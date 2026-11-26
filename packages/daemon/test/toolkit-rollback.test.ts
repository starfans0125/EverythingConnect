import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, it, vi, type TestContext } from "vitest";
import { validateConnectPackage } from "@everything-connect/ir";
import { PackageRegistry } from "../dist/index.js";

async function registry(ctx: TestContext) {
  const parent = await mkdtemp(join(tmpdir(), "ec-rollback-"));
  ctx.onTestFinished(() => rm(parent, { recursive: true, force: true }));
  return new PackageRegistry({ stateDir: join(parent, "state") });
}
function pkg(id: string, version: string, dependency?: string) {
  const binding = dependency ? { type: "pipeline", steps: [{ id: "value", packageId: dependency, capabilityId: "read" }] } :
    { type: "exec", binary: process.execPath, argsTemplate: ["-p", JSON.stringify(version)] };
  return validateConnectPackage({ irVersion: "2.0", id, name: id, version, description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [{ id: "read", name: "Read", description: "", safetyLevel: "read-only",
      inputSchema: { type: "object" }, evidence: [], binding }] });
}
const oldKit = { source: { rootId: "report", toolkitRevision: "a".repeat(64) }, packages: [pkg("report", "1", "old"), pkg("old", "1")] };
const newKit = { source: { rootId: "report", toolkitRevision: "b".repeat(64) }, packages: [pkg("report", "2", "new"), pkg("new", "2")] };
async function upgrade(r: PackageRegistry) {
  const first = await r.registerBatch(oldKit.packages, { source: oldKit.source });
  const next = await r.upgradeBatch(first.installationId!, newKit.packages, newKit.source, { apply: true });
  return { previous: first.installationId!, current: next.installationId! };
}

it("restores the exact predecessor under a fresh receipt and leaves newer dependent workflows intact", async ctx => {
  const r = await registry(ctx), { current, previous } = await upgrade(r);
  await r.register(pkg("daily", "3", "new"));
  await expect(r.rollbackToolkit(current, undefined)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("original toolkit") });
  await expect(r.rollbackToolkit(current, { ...oldKit, source: newKit.source }, { apply: true })).rejects.toMatchObject({ status: 409 });
  await expect(r.rollbackToolkit(current, { ...oldKit, packages: [pkg("report", "forged")] }, { apply: true })).rejects.toMatchObject({ status: 409 });
  const plan = await r.rollbackToolkit(current, oldKit);
  expect(plan).toMatchObject({ applied: false, restoresInstallationId: previous, added: ["old"], updated: [{ id: "report", fromVersion: "2", toVersion: "1" }],
    removed: [], retained: [{ id: "new", reason: "dependency", requiredBy: "daily" }] });
  const changed: string[][] = [];
  r.on("catalogChanged", () => changed.push(r.list().map(p => p.id + "@" + p.version)));
  const opts = { apply: true, expectedPlanRevision: plan.planRevision };
  const back = await r.rollbackToolkit(current, oldKit, opts);
  expect(back.installationId).toBeTruthy(); expect([previous, current]).not.toContain(back.installationId);
  expect(changed).toEqual([["daily@3", "new@2", "old@1", "report@1"]]);
  const cold = new PackageRegistry({ stateDir: r.stateDir });
  expect(await cold.rollbackToolkit(current, undefined, opts)).toEqual({ ...back, alreadyApplied: true });
  expect((await cold.getToolkitInstallation(previous)).status).toBe("superseded");
  await cold.uninstallToolkit(back.installationId!, { apply: true });
  expect((await cold.rollbackToolkit(current, undefined)).alreadyApplied).toBe(true);
  expect((await cold.loadAll()).map(p => p.id)).toEqual(["daily", "new"]);
});

it("reuses verified live definitions for manifest-only revisions and coalesces competing rollbacks", async ctx => {
  const r = await registry(ctx);
  const original = (await r.registerBatch(oldKit.packages, { source: oldKit.source })).installationId!;
  const next = (await r.upgradeBatch(original, oldKit.packages, newKit.source, { apply: true })).installationId!;
  const preview = await r.rollbackToolkit(next, undefined);
  expect(preview).toMatchObject({ reused: ["old", "report"], updated: [], restoresInstallationId: original });
  const other = new PackageRegistry({ stateDir: r.stateDir }), opts = { apply: true, expectedPlanRevision: preview.planRevision };
  const outcomes = await Promise.all([r.rollbackToolkit(next, undefined, opts), other.rollbackToolkit(next, undefined, opts)]);
  expect(outcomes[0].installationId).toBe(outcomes[1].installationId);
  expect(outcomes.filter(item => item.alreadyApplied)).toHaveLength(1);
  expect(await r.listToolkitInstallations()).toMatchObject([{ id: outcomes[0].installationId }]);
});

it("rejects retired branches, corrupt historical membership and ambiguous lineage without changing the catalog", async ctx => {
  const r = await registry(ctx);
  await expect(r.rollbackToolkit(randomUUID(), undefined, { apply: true })).rejects.toMatchObject({ status: 404 });
  await expect(readdir(r.stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  const { current, previous } = await upgrade(r);
  await expect(r.rollbackToolkit(previous, undefined)).rejects.toMatchObject({ status: 404 });
  const latest = await r.upgradeBatch(current, [pkg("report", "3")], { rootId: "report", toolkitRevision: "c".repeat(64) }, { apply: true });
  await expect(r.rollbackToolkit(current, oldKit, { apply: true })).rejects.toMatchObject({ status: 409 });
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  try {
    const extra = randomUUID();
    db.prepare("INSERT INTO toolkit_upgrades SELECT ?,successor_id,outcome FROM toolkit_upgrades WHERE previous_id=?").run(extra, current);
    await expect(r.rollbackToolkit(latest.installationId!, newKit, { apply: true })).rejects.toMatchObject({ status: 503, message: expect.stringContaining("ambiguous") });
    db.prepare("DELETE FROM toolkit_upgrades WHERE previous_id=?").run(extra);
    db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='new'").run(current);
    await expect(r.rollbackToolkit(latest.installationId!, newKit, { apply: true })).rejects.toMatchObject({ status: 503, message: expect.stringContaining("membership") });
  } finally { db.close(); }
  expect((await r.getToolkitInstallation(latest.installationId!)).status).toBe("active");
  expect((await r.loadAll()).map(p => [p.id, p.version])).toEqual([["report", "3"]]);
});

it("binds retention to the reviewed plan and can reverse the rollback when requested", async ctx => {
  const r = await registry(ctx), first = (await r.registerBatch(oldKit.packages, { source: oldKit.source })).installationId!;
  const plan = await r.upgradeBatch(first, newKit.packages, newKit.source, { keepPrevious: true });
  expect(plan.rollbackPoint).toMatchObject({ previousInstallationId: first, packageCount: 2 });
  const plain = await r.upgradeBatch(first, newKit.packages, newKit.source);
  expect(plain.planRevision).not.toBe(plan.planRevision);
  await expect(r.upgradeBatch(first, newKit.packages, newKit.source, { apply: true, expectedPlanRevision: plan.planRevision })).rejects.toMatchObject({ status: 412 });
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"), { readOnly: true });
  try {
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='toolkit_rollback_points'").get()).toBeUndefined();
    const next = await r.upgradeBatch(first, newKit.packages, newKit.source, { apply: true, keepPrevious: true, expectedPlanRevision: plan.planRevision });
    const cold = new PackageRegistry({ stateDir: r.stateDir });
    const back = await cold.rollbackToolkit(next.installationId!, undefined, { keepPrevious: true, apply: true });
    expect((await cold.loadAll()).map(p => [p.id, p.version])).toEqual([["old", "1"], ["report", "1"]]);
    expect(db.prepare("SELECT installation_id FROM toolkit_rollback_points").all().map(row => row.installation_id)).toEqual([back.installationId]);
    const redo = await cold.rollbackToolkit(back.installationId!, undefined, { apply: true });
    expect(redo.restoresInstallationId).toBe(next.installationId);
    expect((await r.loadAll()).map(p => [p.id, p.version])).toEqual([["new", "2"], ["report", "2"]]);
    expect(db.prepare("SELECT count(*) AS n FROM toolkit_rollback_blobs").get()?.n).toBe(0);
  } finally { db.close(); }
});

it("deduplicates shared definition bytes and releases them only after the last point closes", async ctx => {
  const r = await registry(ctx), common = pkg("common", "1"), ids = [];
  for (const [name, before, after] of [["alpha", "1", "2"], ["beta", "3", "4"]]) {
    const id = (await r.registerBatch([pkg(name, "1", "common"), common], { source: { rootId: name, toolkitRevision: before.repeat(64) } })).installationId!;
    const next = await r.upgradeBatch(id, [pkg(name, "2", "common"), common], { rootId: name, toolkitRevision: after.repeat(64) }, { apply: true, keepPrevious: true });
    ids.push(next.installationId!);
  }
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"), { readOnly: true });
  const counts = () => db.prepare("SELECT (SELECT count(*) FROM toolkit_rollback_points) AS points,(SELECT count(*) FROM toolkit_rollback_refs) AS refs,(SELECT count(*) FROM toolkit_rollback_blobs) AS blobs").get();
  try {
    expect(counts()).toMatchObject({ points: 2, refs: 4, blobs: 3 });
    await r.uninstallToolkit(ids[0], { apply: true });
    expect(counts()).toMatchObject({ points: 1, refs: 2, blobs: 2 });
    expect((await r.rollbackToolkit(ids[1])).updated).toMatchObject([{ id: "beta" }]);
    await r.uninstallToolkit(ids[1], { apply: true });
    expect(counts()).toMatchObject({ points: 0, refs: 0, blobs: 0 });
  } finally { db.close(); }
});

it("refuses an incomplete capture or damaged saved bytes without modifying the live installation", async ctx => {
  const r = await registry(ctx), first = (await r.registerBatch(oldKit.packages, { source: oldKit.source })).installationId!;
  await r.update("old", pkg("old", "edited"));
  await expect(r.upgradeBatch(first, newKit.packages, newKit.source, { keepPrevious: true, apply: true })).rejects.toMatchObject({ status: 409 });
  expect((await r.getToolkitInstallation(first)).status).toBe("active");
  await r.update("old", oldKit.packages[1]);
  const next = (await r.upgradeBatch(first, newKit.packages, newKit.source, { keepPrevious: true, apply: true })).installationId!;
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  try { db.prepare("UPDATE toolkit_rollback_blobs SET definition='damaged' WHERE digest=(SELECT digest FROM toolkit_members WHERE installation_id=? AND package_id='report')").run(first); }
  finally { db.close(); }
  await expect(r.rollbackToolkit(next, undefined, { apply: true })).rejects.toMatchObject({ status: 503, message: expect.stringContaining("report") });
  expect((await r.getToolkitInstallation(next)).status).toBe("active");
  expect((await r.rollbackToolkit(next, oldKit, { apply: true })).restoresInstallationId).toBe(first);
});

it("rolls back the entire upgrade if the writer exits while attaching checkpoint data", async ctx => {
  const r = await registry(ctx), first = (await r.registerBatch(oldKit.packages, { source: oldKit.source })).installationId!;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { StatementSync } from 'node:sqlite'; import { PackageRegistry } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const run=StatementSync.prototype.run;StatementSync.prototype.run=function(...args){const value=run.apply(this,args);
      if(this.sourceSQL.includes('INSERT INTO toolkit_rollback_refs')){process.send('attached');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);}return value;};
    const [stateDir,id,data]=process.argv.slice(1),kit=JSON.parse(data);await new PackageRegistry({stateDir}).upgradeBatch(id,kit.packages,kit.source,{apply:true,keepPrevious:true});
  `, r.stateDir, first, JSON.stringify(newKit)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const ended = once(child, "exit");
  try {
    expect((await once(child, "message", { signal: AbortSignal.timeout(5000) }))[0]).toBe("attached");
    expect((await r.getToolkitInstallation(first)).status).toBe("active");
    expect((await r.loadAll()).map(p => p.id)).toEqual(["old", "report"]);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await ended; }
  const cold = new PackageRegistry({ stateDir: r.stateDir });
  expect(await cold.findToolkitUpgrade(first)).toBeUndefined();
  const next = await cold.upgradeBatch(first, newKit.packages, newKit.source, { keepPrevious: true, apply: true });
  expect((await cold.rollbackToolkit(next.installationId!)).restoresInstallationId).toBe(first);
});

it("releases saved definitions independently of catalog health while preserving the installation and its audit receipt", async ctx => {
  const r = await registry(ctx), first = (await r.registerBatch(oldKit.packages, { source: oldKit.source })).installationId!;
  const next = (await r.upgradeBatch(first, newKit.packages, newKit.source, { keepPrevious: true, apply: true })).installationId!;
  const shadow = join(r.packagesDir, "report.json");
  await writeFile(shadow, JSON.stringify(pkg("report", "external")));
  await expect(r.loadAll()).rejects.toMatchObject({ status: 503 });
  const point = await r.getRollbackPoint(next);
  expect(point).toMatchObject({ previousInstallationId: first, packageCount: 2, retained: true, status: "active" });
  expect(point.definitionBytes).toBe(oldKit.packages.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0));
  const other = new PackageRegistry({ stateDir: r.stateDir });
  const results = await Promise.all([r.discardRollbackPoint(next), other.discardRollbackPoint(next)]);
  expect(results.map(item => item.discarded).sort()).toEqual([false, true]);
  expect(await other.getRollbackPoint(next)).toMatchObject({ retained: false, definitionBytes: 0, status: "active" });
  expect((await other.findToolkitUpgrade(first))?.rollbackPoint?.previousInstallationId).toBe(first);
  await unlink(shadow);
  await expect(r.rollbackToolkit(next)).rejects.toMatchObject({ status: 409 });
  expect((await r.rollbackToolkit(next, oldKit, { apply: true })).restoresInstallationId).toBe(first);
});

it("rechecks a saved point under the data reservation before using its previously read bytes", async ctx => {
  const r = await registry(ctx), first = (await r.registerBatch(oldKit.packages, { source: oldKit.source })).installationId!;
  const id = (await r.upgradeBatch(first, newKit.packages, newKit.source, { keepPrevious: true, apply: true })).installationId!;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite'; import { basename, join } from 'node:path';
    import { PackageRegistry } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const [stateDir,id]=process.argv.slice(1),r=new PackageRegistry({stateDir}),exec=DatabaseSync.prototype.exec;
    let released=false;
    DatabaseSync.prototype.exec=function(sql){
      if(!released && sql==='BEGIN IMMEDIATE' && basename(this.prepare('PRAGMA database_list').get().file)==='registry-lock.sqlite'){
        const db=new DatabaseSync(join(stateDir,'packages','.ec-imports.sqlite'));
        try{released=db.prepare('DELETE FROM toolkit_rollback_points WHERE installation_id=?').run(id).changes===1;}finally{db.close();}
      }
      return exec.call(this,sql);
    };
    const status=await r.rollbackToolkit(id,undefined,{apply:true}).then(()=>200,e=>e.status);
    console.log(JSON.stringify({status,released,live:(await r.getToolkitInstallation(id)).status}));
  `, r.stateDir, id]);
  expect(JSON.parse(stdout)).toEqual({ status: 412, released: true, live: "active" });
});

it("cancels a large checkpoint read before all definitions are decoded", async ctx => {
  const r = await registry(ctx), packages = Array.from({ length: 160 }, (_, i) => pkg("p" + i, "1"));
  const first = (await r.registerBatch(packages, { source: { rootId: "p0", toolkitRevision: "a".repeat(64) } })).installationId!;
  const id = (await r.upgradeBatch(first, [pkg("p0", "2")], { rootId: "p0", toolkitRevision: "b".repeat(64) }, { keepPrevious: true, apply: true })).installationId!;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { StatementSync } from 'node:sqlite'; import { PackageRegistry } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const [stateDir,id]=process.argv.slice(1),r=new PackageRegistry({stateDir}),controller=new AbortController(),get=StatementSync.prototype.get;
    let reads=0;StatementSync.prototype.get=function(...args){if(this.sourceSQL.includes('JOIN toolkit_rollback_blobs') && ++reads===1)setImmediate(()=>controller.abort());
      return get.apply(this,args);};
    const error=await r.rollbackToolkit(id,undefined,{apply:true,signal:controller.signal}).then(()=>'',e=>e.name);
    console.log(JSON.stringify({reads,error,active:(await r.getToolkitInstallation(id)).status}));
  `, r.stateDir, id]);
  const evidence = JSON.parse(stdout);
  expect(evidence).toMatchObject({ error: "AbortError", active: "active" });
  expect(evidence.reads).toBeGreaterThan(0); expect(evidence.reads).toBeLessThan(packages.length);
});

it("reads checkpoint metadata without loading the receipt body or membership and authenticates a terminal rollback independently", async ctx => {
  const r = await registry(ctx), first = (await r.registerBatch(oldKit.packages, { source: oldKit.source })).installationId!;
  const current = (await r.upgradeBatch(first, newKit.packages, newKit.source, { apply: true, keepPrevious: true })).installationId!;
  const get = StatementSync.prototype.get, all = StatementSync.prototype.all;
  let bodies = 0, members = 0;
  const lookups = vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...args) {
    const result = get.apply(this, args);
    if (result?.outcome || result?.definition) bodies++;
    return result;
  });
  const scans = vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...args) {
    const rows = all.apply(this, args);
    if (this.sourceSQL.includes("FROM toolkit_members")) members += rows.length;
    return rows;
  });
  try {
    expect((await r.getRollbackPoint(current)).retained).toBe(true);
    expect([bodies, members]).toEqual([0, 0]);
  } finally { lookups.mockRestore(); scans.mockRestore(); }
  const result = await r.rollbackToolkit(current, undefined, { apply: true });
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  try { db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(first); }
  finally { db.close(); }
  await writeFile(join(r.packagesDir, "report.json"), JSON.stringify(pkg("report", "ambiguous")));
  const cold = new PackageRegistry({ stateDir: r.stateDir });
  await expect(cold.loadAll()).rejects.toMatchObject({ status: 503 });
  expect(await cold.rollbackToolkit(current, undefined, { apply: true, expectedPlanRevision: result.planRevision })).toEqual({ ...result, alreadyApplied: true });
  expect(await cold.findToolkitUpgrade(current)).toMatchObject({ restoresInstallationId: first, alreadyApplied: true });
});
