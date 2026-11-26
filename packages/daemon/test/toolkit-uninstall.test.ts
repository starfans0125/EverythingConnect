import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, it, vi, type TestContext } from "vitest";
import { DaemonClient, EverythingConnectDaemon, PackageRegistry } from "../dist/index.js";

async function registry(ctx: TestContext) {
  const parent = await mkdtemp(join(tmpdir(), "ec-uninstall-"));
  ctx.onTestFinished(() => rm(parent, { recursive: true, force: true }));
  return new PackageRegistry({ stateDir: join(parent, "state") });
}
function pkg(id: string, dependencies: string[] = []) {
  const read = { id: "read", name: "Read", description: "", safetyLevel: "read-only", evidence: [], inputSchema: { type: "object" },
    binding: { type: "exec", binary: process.execPath, argsTemplate: ["--version"] } };
  const capabilities = dependencies.length ? [read, { ...read, id: "flow", binding: { type: "pipeline",
    steps: dependencies.map((packageId, i) => ({ id: "step" + i, packageId, capabilityId: "read" })) } }] : [read];
  return { irVersion: "2.0", id, name: id, description: "", version: "1", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities };
}
async function install(r: PackageRegistry, packages: ReturnType<typeof pkg>[], version = "a") {
  const result = await r.registerBatch(packages, { source: { rootId: packages[0].id, toolkitRevision: version.repeat(64) } });
  if (!result.installationId) throw new Error("Missing installation receipt");
  return result.installationId;
}

it("withdraws both sides of a package dependency cycle together and replays only the matching installation", async ctx => {
  const r = await registry(ctx);
  await r.register(pkg("local"));
  const localFile = join(r.packagesDir, "local.json"), original = await readFile(localFile);
  const group = [pkg("left", ["right", "local"]), pkg("right", ["left"]), pkg("local")];
  const id = await install(r, group);
  const cold = new PackageRegistry({ stateDir: r.stateDir });
  const plan = await cold.uninstallToolkit(id);
  expect(plan).toMatchObject({ applied: false, removed: ["left", "right"], retained: [{ id: "local", reason: "preexisting" }], missing: [] });
  await expect(cold.remove("right")).rejects.toMatchObject({ status: 409 });
  const seen: string[][] = [];
  cold.on("catalogChanged", () => seen.push(cold.list().map(p => p.id)));
  const options = { apply: true, expectedPlanRevision: plan.planRevision };
  expect(await cold.uninstallToolkit(id, options)).toEqual({ ...plan, applied: true });
  expect(seen).toEqual([["local"]]);
  expect(await readFile(localFile)).toEqual(original);
  const fresh = await install(r, group);
  expect(fresh).not.toBe(id);
  expect(await cold.uninstallToolkit(id, options)).toEqual({ ...plan, applied: true, alreadyRemoved: true });
  expect((await cold.loadAll()).map(p => p.id)).toEqual(["left", "local", "right"]);
  expect(await r.listToolkitInstallations()).toMatchObject([{ id: fresh }]);
});

it("invalidates a preview when another installation claims the same definitions without changing the public catalog", async ctx => {
  const r = await registry(ctx);
  const first = await install(r, [pkg("root", ["shared"]), pkg("shared")]);
  const before = await r.uninstallToolkit(first);
  const other = new PackageRegistry({ stateDir: r.stateDir });
  const second = await install(other, [pkg("shared")], "b");
  const after = await r.uninstallToolkit(first);
  expect(after.beforeRevision).toBe(before.beforeRevision);
  expect(after.planRevision).not.toBe(before.planRevision);
  expect(after.retained).toEqual([{ id: "shared", reason: "shared", requiredBy: second }]);
  await expect(r.uninstallToolkit(first, { apply: true, expectedPlanRevision: before.planRevision })).rejects.toMatchObject({ status: 412 });
  expect((await other.loadAll()).map(p => p.id)).toEqual(["root", "shared"]);
  expect((await r.uninstallToolkit(first, { apply: true, expectedPlanRevision: after.planRevision })).removed).toEqual(["root"]);
  expect((await other.uninstallToolkit(second, { apply: true })).removed).toEqual(["shared"]);
  expect(await r.loadAll()).toEqual([]);
});

it("resolves the same live owner on legacy and indexed stores without migrating during preview", async ctx => {
  const r = await registry(ctx), member = [pkg("common")];
  const owner = await install(r, member, "1");
  const peers: string[] = [];
  for (const version of ["2", "3", "4", "5"]) peers.push(await install(r, member, version));
  peers.sort();
  await r.uninstallToolkit(peers[0], { apply: true });
  await r.uninstallToolkit(peers[2], { apply: true });
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  try {
    db.exec("DROP INDEX toolkit_active_ids");
    const expected = [{ id: "common", reason: "shared", requiredBy: peers[1] }];
    expect((await r.uninstallToolkit(owner)).retained).toEqual(expected);
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='toolkit_active_ids'").get()).toBeUndefined();
    await install(r, [pkg("unrelated")], "6");
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='toolkit_active_ids'").get()).toBeDefined();
    let lookup = "";
    const prepare = DatabaseSync.prototype.prepare;
    const capture = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
      if (sql.includes(" AS sharedWith")) lookup = sql;
      return prepare.call(this, sql);
    });
    try { expect((await r.uninstallToolkit(owner)).retained).toEqual(expected); }
    finally { capture.mockRestore(); }
    expect(lookup).not.toBe("");
    const steps = db.prepare("EXPLAIN QUERY PLAN " + lookup).all(owner).map(row => String(row.detail));
    expect(steps).toEqual(expect.arrayContaining([
      expect.stringMatching(/toolkit_active_ids .*id>\? AND id<\?/),
      expect.stringMatching(/toolkit_member_owners .*installation_id>\?/),
      expect.stringMatching(/toolkit_member_owners .*installation_id=\?/),
    ]));
    await r.uninstallToolkit(peers[1], { apply: true });
    expect((await r.uninstallToolkit(owner)).retained[0].requiredBy).toBe(peers[3]);
    await r.uninstallToolkit(peers[3], { apply: true });
    expect((await r.uninstallToolkit(owner)).removed).toEqual(["common"]);
  } finally { db.close(); }
});

it("finds an eligible peer beyond an interleaved run of archived claims and unrelated live installations", async ctx => {
  const r = await registry(ctx), owner = await install(r, [pkg("common")]), unrelated = await install(r, [pkg("other")], "b");
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  try {
    const copy = db.prepare(`INSERT INTO toolkit_installations (id,root_id,revision,definitions,installed_at,status,package_count,added_count)
      SELECT ?,root_id,?,definitions,installed_at,'active',1,0 FROM toolkit_installations WHERE id=?`);
    const member = db.prepare(`INSERT INTO toolkit_members (installation_id,package_id,digest,added,origin_id)
      SELECT ?,package_id,digest,0,origin_id FROM toolkit_members WHERE installation_id=?`);
    const close = db.prepare("UPDATE toolkit_installations SET status='superseded' WHERE id=?");
    let last = "";
    db.exec("BEGIN IMMEDIATE");
    for (let i = 1; i <= 65; i++) {
      last = "00000000-0000-4000-8000-" + String(i).padStart(12, "0");
      const shared = i % 2 === 1, seed = shared ? owner : unrelated;
      copy.run(last, i.toString(16).padStart(64, "0"), seed); member.run(last, seed);
      if (shared && i < 65) close.run(last);
    }
    db.exec("COMMIT");
    expect((await r.uninstallToolkit(owner)).retained).toEqual([{ id: "common", reason: "shared", requiredBy: last }]);
    close.run(last);
    expect((await r.uninstallToolkit(owner)).removed).toEqual(["common"]);
  } finally { db.close(); }
});

it("preserves later workflows, readable quarantined dependencies, edited definitions and replacement registrations", async ctx => {
  const r = await registry(ctx);
  const id = await install(r, [pkg("root", ["middle", "edit", "replace", "qleaf", "absent"]), pkg("middle", ["leaf"]), pkg("leaf"),
    pkg("edit"), pkg("replace"), pkg("qleaf"), pkg("absent")]);
  await r.register(pkg("outside", ["middle"]));
  await r.setProtocolExposure("edit", { mcp: true }); await r.setProtocolExposure("edit", { mcp: false });
  // Detach the root's dependencies so the public single-package API can remove and re-create a member.
  await r.update("root", pkg("root"));
  await r.remove("replace"); await r.registerBatch([pkg("replace")]);
  await r.remove("absent");
  await writeFile(join(r.packagesDir, "repair.json"), JSON.stringify(pkg("repair", ["missing", "qleaf"])));
  const result = await r.uninstallToolkit(id, { apply: true });
  expect(result).toMatchObject({ removed: [], missing: ["absent"], retained: [
    { id: "edit", reason: "changed" }, { id: "leaf", reason: "dependency", requiredBy: "middle" },
    { id: "middle", reason: "dependency", requiredBy: "outside" }, { id: "qleaf", reason: "dependency", requiredBy: "repair" },
    { id: "replace", reason: "changed" }, { id: "root", reason: "changed" },
  ] });
  expect(r.listQuarantined().map(item => item.filename)).toEqual(["repair.json"]);
});

it("refuses incomplete membership and leaves a nonexistent registry untouched", async ctx => {
  const r = await registry(ctx);
  for (const apply of [true, false]) await expect(r.uninstallToolkit(randomUUID(), { apply })).rejects.toMatchObject({ status: 404 });
  await expect(readdir(r.stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  const id = await install(r, [pkg("root", ["leaf"]), pkg("leaf")]);
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  try { db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='leaf'").run(id); } finally { db.close(); }
  await expect(r.uninstallToolkit(id, { apply: true })).rejects.toMatchObject({ status: 503 });
  expect((await r.loadAll()).map(p => p.id)).toEqual(["leaf", "root"]);
  expect(await r.listToolkitInstallations()).toMatchObject([{ id, status: "active" }]);
});

it("keeps a shared dependency when another active receipt loses its claim, and accepts an exact repair", async ctx => {
  const r = await registry(ctx);
  const owner = await install(r, [pkg("owner", ["shared"]), pkg("shared")]);
  const peer = await install(r, [pkg("shared")], "b");
  const independent = await install(r, [pkg("other")], "c");
  const reviewed = await r.uninstallToolkit(owner);
  expect(reviewed.retained).toEqual([{ id: "shared", reason: "shared", requiredBy: peer }]);
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  try {
    const original = db.prepare("SELECT digest,added,origin_id FROM toolkit_members WHERE installation_id=?").get(peer)!;
    db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(peer);
    const cold = new PackageRegistry({ stateDir: r.stateDir });
    await expect(cold.uninstallToolkit(owner, { apply: true })).rejects.toMatchObject({ status: 503, message: expect.stringContaining("shared") });
    await expect(cold.upgradeBatch(owner, [pkg("owner")], { rootId: "owner", toolkitRevision: "d".repeat(64) }, { apply: true }))
      .rejects.toMatchObject({ status: 503 });
    expect((await cold.uninstallToolkit(independent, { apply: true })).removed).toEqual(["other"]);
    expect((await cold.loadAll()).map(p => p.id)).toEqual(["owner", "shared"]);
    db.prepare("INSERT INTO toolkit_members VALUES (?,?,?,?,?)").run(peer, "shared", original.digest, original.added, original.origin_id);
    const repaired = await cold.uninstallToolkit(owner);
    expect(repaired.retained).toEqual(reviewed.retained);
    expect((await cold.uninstallToolkit(owner, { apply: true, expectedPlanRevision: repaired.planRevision })).removed).toEqual(["owner"]);
    expect((await cold.uninstallToolkit(peer, { apply: true })).removed).toEqual(["shared"]);
  } finally { db.close(); }
});

it.for(["missing", "ineffective"])("rechecks active peers when the membership delete trigger is %s", async (mode, ctx) => {
  const r = await registry(ctx), owner = await install(r, [pkg("root", ["shared"]), pkg("shared")]), peer = await install(r, [pkg("shared")], "b");
  await r.register(pkg("local"));
  const flatOnly = await install(r, [pkg("local")], "c");
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  try {
    const ddl = () => db.prepare("SELECT sql FROM sqlite_schema WHERE name='toolkit_observe_member_delete'").get()?.sql;
    const initial = ddl();
    const row = db.prepare("SELECT * FROM toolkit_members WHERE installation_id=? AND package_id='shared'").get(peer)!;
    db.exec("DROP TRIGGER toolkit_observe_member_delete");
    if (mode === "ineffective") db.exec("CREATE TRIGGER toolkit_observe_member_delete AFTER DELETE ON toolkit_members BEGIN SELECT 1; END");
    const partial = ddl();
    db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(peer);
    const cold = new PackageRegistry({ stateDir: r.stateDir });
    for (const apply of [false, true]) await expect(cold.uninstallToolkit(owner, { apply })).rejects.toMatchObject({ status: 503, affectedInstallationId: peer });
    expect(ddl()).toBe(partial);
    expect((await cold.loadAll()).map(p => p.id)).toEqual(["local", "root", "shared"]);
    expect(await cold.uninstallToolkit(flatOnly, { apply: true })).toMatchObject({ removed: [], retained: [{ id: "local", reason: "preexisting" }] });
    expect(ddl()).toBe(initial);
    await expect(cold.uninstallToolkit(owner)).rejects.toMatchObject({ status: 503, affectedInstallationId: peer });
    db.prepare("INSERT INTO toolkit_members VALUES (?,?,?,?,?)").run(peer, row.package_id, row.digest, row.added, row.origin_id);
    expect((await cold.uninstallToolkit(owner, { apply: true })).retained).toEqual([{ id: "shared", reason: "shared", requiredBy: peer }]);
  } finally { db.close(); }
});

it("tracks both names of a moved claim and clears its evidence after it is moved back", async ctx => {
  const r = await registry(ctx);
  const owner = await install(r, [pkg("root", ["shared"]), pkg("shared")]);
  const peer = await install(r, [pkg("shared")], "b");
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  try {
    const move = db.prepare("UPDATE toolkit_members SET package_id=? WHERE installation_id=?");
    move.run("elsewhere", peer);
    await expect(r.uninstallToolkit(owner, { apply: true })).rejects.toMatchObject({ status: 503 });
    move.run("shared", peer);
    expect(db.prepare("SELECT count(*) AS n FROM toolkit_member_edits").get()?.n).toBe(0);
    expect((await r.uninstallToolkit(owner)).retained).toEqual([{ id: "shared", reason: "shared", requiredBy: peer }]);
  } finally { db.close(); }
});

it("checks a pre-existing gap before migrating an older receipt store and keeps it visible until repaired", async ctx => {
  const r = await registry(ctx);
  const owner = await install(r, [pkg("main", ["shared"]), pkg("shared")]), peer = await install(r, [pkg("shared")], "b");
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  try {
    db.exec(`DROP TRIGGER toolkit_observe_install; DROP TRIGGER toolkit_forget_closed_edits;
      DROP TRIGGER toolkit_capture_insert_destination; DROP TRIGGER toolkit_capture_update_destination;
      DROP TRIGGER toolkit_observe_member_insert; DROP TRIGGER toolkit_observe_member_update; DROP TRIGGER toolkit_observe_member_delete;
      DROP TABLE toolkit_member_edits;`);
    const row = db.prepare("SELECT digest,added,origin_id FROM toolkit_members WHERE installation_id=?").get(peer)!;
    db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(peer);
    const cold = new PackageRegistry({ stateDir: r.stateDir });
    await expect(cold.uninstallToolkit(owner)).rejects.toMatchObject({ status: 503 });
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='toolkit_member_edits'").get()).toBeUndefined();
    await install(cold, [pkg("local")], "c");
    expect(db.prepare("SELECT installation_id,package_id FROM toolkit_member_edits").all()).toEqual([{ installation_id: peer, package_id: "" }]);
    await expect(cold.uninstallToolkit(owner, { apply: true })).rejects.toMatchObject({ status: 503 });
    db.prepare("INSERT INTO toolkit_members VALUES (?,?,?,?,?)").run(peer, "shared", row.digest, row.added, row.origin_id);
    expect((await cold.uninstallToolkit(owner, { apply: true })).retained[0]).toEqual({ id: "shared", reason: "shared", requiredBy: peer });
    expect(db.prepare("SELECT count(*) AS n FROM toolkit_member_edits").get()?.n).toBe(0);
  } finally { db.close(); }
});

it("checks the stored bytes of surviving managed packages before removing dependencies", async ctx => {
  const r = await registry(ctx), id = await install(r, [pkg("mine")]);
  await r.registerBatch([pkg("other")]);
  const plan = await r.uninstallToolkit(id);
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  // Simulate a damaged data record whose saved digest still matches the warm decoder cache.
  try { db.prepare("UPDATE packages SET definition=? WHERE id='other'").run(JSON.stringify(pkg("other", ["mine"]))); }
  finally { db.close(); }
  await expect(r.uninstallToolkit(id, { apply: true, expectedPlanRevision: plan.planRevision })).rejects.toMatchObject({ status: 503 });
  expect((await r.getToolkitInstallation(id)).status).toBe("active");
  const records = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"), { readOnly: true });
  try { expect(records.prepare("SELECT id FROM packages ORDER BY id").all().map(row => row.id)).toEqual(["mine", "other"]); }
  finally { records.close(); }
});

it("replays only the committed receipt when the live catalog is unavailable and the writer is reserved", async ctx => {
  const r = await registry(ctx), id = await install(r, [pkg("past")]);
  const first = await r.uninstallToolkit(id, { apply: true });
  await r.registerBatch([pkg("duplicate")]);
  await writeFile(join(r.packagesDir, "duplicate.json"), JSON.stringify(pkg("duplicate")));
  const cold = new PackageRegistry({ stateDir: r.stateDir });
  await expect(cold.loadAll()).rejects.toMatchObject({ status: 503 });
  const reservation = new DatabaseSync(join(r.stateDir, "registry-lock.sqlite"));
  try {
    reservation.exec("BEGIN IMMEDIATE");
    const result = await cold.uninstallToolkit(id, { apply: true, expectedPlanRevision: first.planRevision, signal: AbortSignal.timeout(1000) });
    expect(result).toEqual({ ...first, alreadyRemoved: true });
    await expect(cold.uninstallToolkit(id, { apply: true, expectedPlanRevision: "0".repeat(64) })).rejects.toMatchObject({ status: 412 });
    expect(cold.observation.state).toBe("unavailable");
  } finally { reservation.close(); }
});

it("pages tied timestamps without skipping older receipts when the boundary installation is withdrawn", async ctx => {
  const r = await registry(ctx);
  expect(await r.pageToolkitInstallations({ limit: 2 })).toEqual({ items: [] });
  const ids: string[] = [];
  for (const version of ["a", "b", "c", "d", "e", "f"]) ids.push(await install(r, [pkg("shared")], version));
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  try { db.exec("UPDATE toolkit_installations SET installed_at='2026-01-01T00:00:00.000Z'"); } finally { db.close(); }
  const order = [...ids].sort().reverse();
  const first = await r.pageToolkitInstallations({ limit: 2 });
  expect(first.items.map(item => item.id)).toEqual(order.slice(0, 2));
  await r.uninstallToolkit(order[1], { apply: true });
  const newest = await install(r, [pkg("shared")], "1");
  expect((await r.getToolkitInstallation(order[1])).status).toBe("removed");
  const second = await r.pageToolkitInstallations({ limit: 2, cursor: first.nextCursor });
  expect(second.items.map(item => item.id)).toEqual(order.slice(2, 4));
  const last = await r.pageToolkitInstallations({ limit: 2, cursor: second.nextCursor });
  expect(last.items.map(item => item.id)).toEqual(order.slice(4));
  expect(last.nextCursor).toBeUndefined();
  expect((await r.pageToolkitInstallations({ history: true, limit: 1 })).items[0].id).toBe(newest);
  await expect(r.pageToolkitInstallations({ history: true, cursor: first.nextCursor })).rejects.toMatchObject({ status: 400 });
  await expect(r.pageToolkitInstallations({ limit: 101 })).rejects.toMatchObject({ status: 400 });
  await expect(r.pageToolkitInstallations({ cursor: "active." + randomUUID() })).rejects.toMatchObject({ status: 409 });
});

it.for(["before", "during"])("retains a newly referenced package after a same-size flat edit %s withdrawal with coarse timestamps", async (when, ctx) => {
  const r = await registry(ctx);
  await r.register(pkg("peer"));
  const id = await install(r, [pkg("mine")]);
  await r.register(pkg("flow", ["peer"]));
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import fs from 'node:fs/promises'; import { readFileSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module'; import { join } from 'node:path'; import { StatementSync } from 'node:sqlite';
    const [stateDir,id,when]=process.argv.slice(1), file=join(stateDir,'packages','flow.json'), stat=fs.lstat, open=fs.open;
    const round=info=>{if(typeof info.ctimeNs==='bigint'){info.ctimeNs=1000000000n;info.mtimeNs=1000000000n;}return info};
    fs.lstat=async(p,...a)=>{const info=await stat(p,...a);return p===file?round(info):info};
    fs.open=async(p,...a)=>{const f=await open(p,...a);if(p===file){const check=f.stat.bind(f);f.stat=async(...args)=>round(await check(...args));}return f};
    syncBuiltinESMExports();const {PackageRegistry}=await import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});
    const reg=new PackageRegistry({stateDir}), plan=await reg.uninstallToolkit(id);
    const edit=()=>{const prior=readFileSync(file,'utf8');writeFileSync(file,prior.replace('"packageId":"peer"','"packageId":"mine"'));};
    if(when==='before') edit();
    else{
      const run=StatementSync.prototype.run;StatementSync.prototype.run=function(...a){
        const value=run.apply(this,a); if(this.sourceSQL==='DELETE FROM packages WHERE id = ?') edit();return value;
      };
    }
    const status=await reg.uninstallToolkit(id,{apply:true,expectedPlanRevision:plan.planRevision}).then(()=>200,e=>e.status);
    const current=await reg.uninstallToolkit(id);
    console.log(JSON.stringify({status,removed:current.removed,retained:current.retained,quarantined:reg.quarantinedCount}));
  `, r.stateDir, id, when]);
  expect(JSON.parse(stdout)).toEqual({ status: 412, removed: [], retained: [{ id: "mine", reason: "dependency", requiredBy: "flow" }], quarantined: 0 });
});

it("rolls back the whole removal if its process stops after the first row", async ctx => {
  const r = await registry(ctx), id = await install(r, [pkg("root", ["leaf"]), pkg("leaf")]);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { StatementSync } from 'node:sqlite';
    import { PackageRegistry } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const run=StatementSync.prototype.run;
    StatementSync.prototype.run=function(...args) {
      const result=run.apply(this,args);
      if(this.sourceSQL.startsWith('DELETE FROM packages')) {
        process.send('one deleted'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);
      }
      return result;
    };
    await new PackageRegistry({stateDir:process.argv[1]}).uninstallToolkit(process.argv[2],{apply:true});
  `, r.stateDir, id], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const ended = once(child, "exit");
  try {
    expect((await once(child, "message", { signal: AbortSignal.timeout(5000) }))[0]).toBe("one deleted");
    expect((await r.loadAll()).map(p => p.id)).toEqual(["leaf", "root"]);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await ended; }
  const cold = new PackageRegistry({ stateDir: r.stateDir });
  expect(await cold.listToolkitInstallations()).toMatchObject([{ id, status: "active" }]);
  expect((await cold.uninstallToolkit(id, { apply: true })).removed).toEqual(["leaf", "root"]);
  expect(await r.loadAll()).toEqual([]);
});

it("rechecks approvals once per publication and retires a withdrawn package's pending request", async ctx => {
  const { stateDir } = await registry(ctx);
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0, interactive: true });
  const client = new DaemonClient({ stateDir, fallback: false });
  try {
    await daemon.start();
    const scans = vi.spyOn(daemon.safetyGuard, "invalidateStaleApprovals");
    await daemon.registry.registerBatch(Array.from({ length: 64 }, (_, i) => pkg("unrelated" + i)));
    expect(scans).toHaveBeenCalledTimes(1);
    const gated = (id: string) => {
      const item = pkg(id);
      item.capabilities[0].safetyLevel = "destructive";
      return item;
    };
    const owner = await install(daemon.registry, [gated("withdrawn")]);
    await daemon.registry.register(gated("survivor"));
    async function waiting(id: string) {
      const pending = once(daemon.safetyGuard, "approval:pending", { signal: AbortSignal.timeout(4000) });
      const result = client.call({ packageId: id, capabilityId: "read" });
      void result.catch(() => undefined);
      const [approval] = await pending;
      return { id: approval.id as string, result };
    }
    const stay = await waiting("survivor"), stop = await waiting("withdrawn");
    await daemon.registry.uninstallToolkit(owner, { apply: true });
    expect(daemon.safetyGuard.listPendingApprovals().map(item => item.id)).toEqual([stay.id]);
    expect(await stop.result).toMatchObject({ ok: false, error: expect.stringMatching(/changed while the call was pending/) });
    expect(daemon.safetyGuard.resolveApproval(stop.id, true)).toBe(false);
    daemon.safetyGuard.resolveApproval(stay.id, false);
    expect((await stay.result).ok).toBe(false);
    scans.mockRestore();
  } finally { await client.close(); await daemon.close(); }
});
