import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, it, type TestContext } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { EverythingConnectControlMcpServer, PackageRegistry } from "../dist/index.js";

const pkg = (id: string) => ({ irVersion: "2.0", id, name: id, version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
  exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [] });
async function fixture(ctx: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-repair-receipt-")), registry = new PackageRegistry({ stateDir });
  ctx.onTestFinished(() => rm(stateDir, { recursive: true, force: true }));
  const group = ["alpha", "beta", "gamma"].map(pkg);
  const first = await registry.registerBatch(group, { source: { rootId: "alpha", toolkitRevision: "a".repeat(64) } });
  const peer = await registry.registerBatch([pkg("beta")], { source: { rootId: "beta", toolkitRevision: "b".repeat(64) } });
  const db = new DatabaseSync(join(registry.packagesDir, ".ec-imports.sqlite"));
  ctx.onTestFinished(() => db.close());
  return { stateDir, registry, db, id: first.installationId!, peer: peer.installationId! };
}

it("repairs a mixed set of receipt edits atomically, preserving external files, package contents and live owners", { timeout: 20_000 }, async ctx => {
  const { id, peer, registry, stateDir, db } = await fixture(ctx);
  const rows = () => db.prepare("SELECT * FROM toolkit_members WHERE installation_id=? ORDER BY package_id").all(id);
  const packages = () => db.prepare("SELECT * FROM packages ORDER BY id").all();
  const owners = () => db.prepare("SELECT * FROM toolkit_origins ORDER BY package_id").all();
  const original = rows(), definitions = packages(), ownership = owners();
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='alpha'").run(id);
  db.prepare("UPDATE toolkit_members SET origin_id=NULL WHERE installation_id=? AND package_id='beta'").run(id);
  db.prepare("INSERT INTO toolkit_members VALUES (?,?,?,0,NULL)").run(id, "unexpected", "f".repeat(64));
  const damaged = rows(), review = await registry.verifyToolkitInstallation(id);
  expect(review).toMatchObject({ rootId: "alpha", status: "repairable", verification: "ownership-digest", observedCount: 3, expectedCount: 3, repaired: false,
    changes: [{ packageId: "alpha", action: "restore" }, { packageId: "beta", action: "correct" }, { packageId: "unexpected", action: "remove" }] });
  expect(rows()).toEqual(damaged);
  const shadow = join(registry.packagesDir, "alpha.json"), userBytes = JSON.stringify(pkg("alpha"));
  await writeFile(shadow, userBytes);
  const cold = new PackageRegistry({ stateDir });
  await expect(cold.loadAll()).rejects.toMatchObject({ status: 503 });
  const options = { repair: true, expectedPlanRevision: review.planRevision };
  const results = await Promise.all([cold.verifyToolkitInstallation(id, options), registry.verifyToolkitInstallation(id, options)]);
  expect(results.map(item => item.repaired).sort()).toEqual([false, true]);
  expect(results.find(item => item.repaired)).toMatchObject({ status: "verified", planRevision: review.planRevision, changes: review.changes });
  expect(rows()).toEqual(original); expect(packages()).toEqual(definitions); expect(owners()).toEqual(ownership);
  expect(await readFile(shadow, "utf8")).toBe(userBytes);
  expect((await cold.getToolkitInstallation(peer)).status).toBe("active");
  await unlink(shadow);
  expect((await cold.uninstallToolkit(id)).retained).toEqual([{ id: "beta", reason: "shared", requiredBy: peer }]);
});

it("invalidates a stale plan even when the affected IDs are identical and refuses incomplete evidence", async ctx => {
  const { id, registry, db } = await fixture(ctx);
  const edit = db.prepare("UPDATE toolkit_members SET digest=? WHERE installation_id=? AND package_id='beta'");
  edit.run("1".repeat(64), id);
  const first = await registry.verifyToolkitInstallation(id);
  edit.run("2".repeat(64), id);
  const second = await registry.verifyToolkitInstallation(id);
  expect(second.changes).toEqual(first.changes); expect(second.planRevision).not.toBe(first.planRevision);
  await expect(registry.verifyToolkitInstallation(id, { repair: true, expectedPlanRevision: first.planRevision })).rejects.toMatchObject({ status: 412 });
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='alpha'").run(id);
  db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=? AND package_id='alpha'").run(id);
  const damaged = db.prepare("SELECT * FROM toolkit_members WHERE installation_id=?").all(id);
  const insufficient = await registry.verifyToolkitInstallation(id);
  expect(insufficient).toMatchObject({ status: "unrecoverable", repaired: false });
  await expect(registry.verifyToolkitInstallation(id, { repair: true, expectedPlanRevision: insufficient.planRevision })).rejects.toMatchObject({ status: 409 });
  expect(db.prepare("SELECT * FROM toolkit_members WHERE installation_id=?").all(id)).toEqual(damaged);
});

it("creates no state when inspecting a missing installation and never rewrites historical membership", async ctx => {
  const { id, registry, stateDir, db } = await fixture(ctx);
  const empty = new PackageRegistry({ stateDir: join(stateDir, "missing") });
  for (const repair of [false, true]) await expect(empty.verifyToolkitInstallation(randomUUID(), { repair })).rejects.toMatchObject({ status: 404 });
  await expect(readdir(empty.stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  await registry.uninstallToolkit(id, { apply: true });
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='alpha'").run(id);
  expect(await registry.verifyToolkitInstallation(id)).toMatchObject({ installationStatus: "removed", status: "unrecoverable" });
  await expect(registry.verifyToolkitInstallation(id, { repair: true })).rejects.toMatchObject({ status: 409 });
  expect((await registry.uninstallToolkit(id, { apply: true })).alreadyRemoved).toBe(true);
});

it("repairs scoped legacy evidence while refusing to infer ownership across an unobserved gap", async ctx => {
  const { registry, id, db } = await fixture(ctx);
  db.exec("ALTER TABLE toolkit_installations DROP COLUMN ownership_digest");
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='gamma'").run(id);
  expect(await registry.verifyToolkitInstallation(id)).toMatchObject({ status: "repairable", verification: "legacy-membership" });
  db.prepare("INSERT INTO toolkit_member_edits VALUES (?,'',NULL,NULL,NULL)").run(id);
  const gap = await registry.verifyToolkitInstallation(id);
  expect(gap).toMatchObject({ status: "unrecoverable", verification: "legacy-membership" });
  await expect(registry.verifyToolkitInstallation(id, { repair: true, expectedPlanRevision: gap.planRevision })).rejects.toMatchObject({ status: 409 });
  expect(db.prepare("SELECT 1 FROM toolkit_members WHERE installation_id=? AND package_id='gamma'").get(id)).toBeUndefined();
});

it("refuses to infer legacy origins when the observation schema is incomplete", async ctx => {
  const { registry, db, id } = await fixture(ctx);
  db.exec("ALTER TABLE toolkit_installations DROP COLUMN ownership_digest");
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='gamma'").run(id);
  const reviewed = await registry.verifyToolkitInstallation(id);
  expect(reviewed.status).toBe("repairable");
  db.exec("DROP TRIGGER toolkit_capture_update_destination");
  expect((await registry.verifyToolkitInstallation(id)).status).toBe("unrecoverable");
  await expect(registry.verifyToolkitInstallation(id, { repair: true, expectedPlanRevision: reviewed.planRevision })).rejects.toMatchObject({ status: 412 });
  await expect(registry.verifyToolkitInstallation(id, { repair: true })).rejects.toMatchObject({ status: 409 });
  expect(db.prepare("SELECT 1 FROM toolkit_members WHERE installation_id=? AND package_id='gamma'").get(id)).toBeUndefined();
});

it("preserves all pending corrections if the repairing process dies after its first restored row", async ctx => {
  const { id, registry, stateDir, db } = await fixture(ctx);
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id IN ('alpha','gamma')").run(id);
  const preview = await registry.verifyToolkitInstallation(id);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { StatementSync } from 'node:sqlite';
    import { PackageRegistry } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const [stateDir,id,expectedPlanRevision]=process.argv.slice(1),run=StatementSync.prototype.run;
    StatementSync.prototype.run=function(...args){const result=run.apply(this,args);
      if(this.sourceSQL.startsWith('INSERT INTO toolkit_members')){process.send('restored one');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);}
      return result;};
    await new PackageRegistry({stateDir}).verifyToolkitInstallation(id,{repair:true,expectedPlanRevision});
  `, stateDir, id, preview.planRevision], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const ended = once(child, "exit");
  try {
    expect((await once(child, "message", { signal: AbortSignal.timeout(5000) }))[0]).toBe("restored one");
    expect(await registry.verifyToolkitInstallation(id)).toEqual(preview);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await ended; }
  const cold = new PackageRegistry({ stateDir });
  expect(await cold.verifyToolkitInstallation(id)).toEqual(preview);
  expect(await cold.verifyToolkitInstallation(id, { repair: true, expectedPlanRevision: preview.planRevision })).toMatchObject({ status: "verified", repaired: true });
});

it("keeps the JSON plan encoding and binary package ID order and binds the observed generation", async ctx => {
  const { id, db, registry } = await fixture(ctx);
  db.prepare("UPDATE toolkit_members SET package_id='BETA' WHERE installation_id=? AND package_id='beta'").run(id);
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='gamma'").run(id);
  const header = db.prepare("SELECT * FROM toolkit_installations WHERE id=?").get(id)!;
  const tuples = (table: "toolkit_members" | "toolkit_member_edits") => db.prepare(`SELECT package_id,digest,added,origin_id FROM ${table} WHERE installation_id=? ORDER BY package_id COLLATE BINARY`)
    .all(id).map(row => [row.package_id, row.digest, row.added, row.origin_id]);
  const expected = createHash("sha256").update(JSON.stringify(["membership-repair/1", id, header.root_id, header.status, header.revision,
    header.definitions, header.ownership_digest, header.added_count, header.package_count, tuples("toolkit_members"), tuples("toolkit_member_edits"),
    [["generation", header.membership_generation]]])).digest("hex");
  const plan = await registry.verifyToolkitInstallation(id);
  expect(plan).toMatchObject({ status: "repairable", planRevision: expected, changes: [{ packageId: "beta", action: "correct" }, { packageId: "gamma", action: "restore" }] });
  expect((await registry.verifyToolkitInstallation(id, { repair: true, expectedPlanRevision: expected })).repaired).toBe(true);
  expect(tuples("toolkit_members").map(tuple => tuple[0])).toEqual(["alpha", "beta", "gamma"]);
});

it("expires a repair plan after an identical recurrence while keeping it valid across unrelated receipt changes", async ctx => {
  const { registry, db, id, peer } = await fixture(ctx);
  const lose = (installationId: string, name: string) => db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id=?").run(installationId, name);
  lose(id, "alpha");
  const first = await registry.verifyToolkitInstallation(id), repair = { repair: true, expectedPlanRevision: first.planRevision };
  lose(peer, "beta");
  expect((await registry.verifyToolkitInstallation(id)).planRevision).toBe(first.planRevision);
  expect((await registry.verifyToolkitInstallation(id, repair)).repaired).toBe(true);
  lose(id, "alpha");
  const again = await registry.verifyToolkitInstallation(id);
  expect(again.changes).toEqual(first.changes);
  expect(again.planRevision).not.toBe(first.planRevision);
  await expect(registry.verifyToolkitInstallation(id, repair)).rejects.toMatchObject({ status: 412 });
  const apply = { repair: true, expectedPlanRevision: again.planRevision };
  expect((await registry.verifyToolkitInstallation(id, apply)).repaired).toBe(true);
  expect((await registry.verifyToolkitInstallation(id, apply)).repaired).toBe(false);
});

it("returns a committed repair after a lost response while keeping subsequent damage and historical outcomes distinct", async ctx => {
  const { registry, db, id, stateDir } = await fixture(ctx);
  await expect(registry.getInstallationRepair(id)).rejects.toMatchObject({ status: 404 });
  expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='toolkit_membership_repairs'").get()).toBeUndefined();
  const lose = () => db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='alpha'").run(id);
  lose();
  const first = await registry.verifyToolkitInstallation(id), options = { repair: true, expectedPlanRevision: first.planRevision };
  const saved = await registry.verifyToolkitInstallation(id, options);
  expect(saved).toMatchObject({ repaired: true, repairReceipt: { sequence: 1, planRevision: first.planRevision } });
  const cold = new PackageRegistry({ stateDir });
  const receipt = await cold.getInstallationRepair(id);
  expect(receipt).toMatchObject({ ...saved.repairReceipt, installationId: id, rootId: "alpha", beforeCount: 2, afterCount: 3, changes: first.changes });
  expect(await cold.verifyToolkitInstallation(id, options)).toMatchObject({ status: "verified", repaired: false, alreadyRepaired: true, repairReceipt: saved.repairReceipt });
  lose();
  await expect(cold.verifyToolkitInstallation(id, options)).rejects.toMatchObject({ status: 412, affectedInstallationId: id });
  expect(await cold.getInstallationRepair(id, first.planRevision)).toEqual(receipt);
  const next = await cold.verifyToolkitInstallation(id, { repair: true });
  expect(next.repairReceipt).toMatchObject({ sequence: 2 });
  expect(await cold.getInstallationRepair(id)).toMatchObject({ sequence: 2, previousPlanRevision: first.planRevision });
  expect(db.prepare("SELECT count(*) AS n FROM toolkit_membership_repairs WHERE installation_id=?").get(id)?.n).toBe(2);
  await cold.uninstallToolkit(id, { apply: true });
  expect(await cold.getInstallationRepair(id, first.planRevision)).toEqual(receipt);
});

it("reads only the requested repair body and rejects a broken header link or missing anchor", async ctx => {
  const { registry: r, db, id } = await fixture(ctx);
  const plans: string[] = [];
  for (const name of ["alpha", "beta", "gamma"]) {
    db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id=?").run(id, name);
    plans.push((await r.verifyToolkitInstallation(id, { repair: true })).planRevision);
  }
  const first = await r.getInstallationRepair(id, plans[0]);
  db.prepare("UPDATE toolkit_membership_repairs SET body='invalid' WHERE installation_id=? AND sequence=2").run(id);
  await expect(r.getInstallationRepair(id, plans[1])).rejects.toMatchObject({ status: 503 });
  expect(await r.getInstallationRepair(id, plans[0])).toEqual(first);
  expect((await r.getInstallationRepair(id)).sequence).toBe(3);
  await expect(r.getInstallationRepair(id, "0".repeat(64))).rejects.toMatchObject({ status: 404 });
  db.prepare("DELETE FROM toolkit_membership_repairs WHERE installation_id=? AND sequence=2").run(id);
  await expect(r.getInstallationRepair(id, plans[0])).rejects.toMatchObject({ status: 503 });
  await expect(r.getInstallationRepair(id, plans[1])).rejects.toMatchObject({ status: 503 });
  await expect(r.getInstallationRepair(id, "0".repeat(64))).rejects.toMatchObject({ status: 503 });
  db.prepare("UPDATE toolkit_installations SET last_membership_repair=NULL WHERE id=?").run(id);
  await expect(r.getInstallationRepair(id)).rejects.toMatchObject({ status: 503 });
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='gamma'").run(id);
  await expect(r.verifyToolkitInstallation(id, { repair: true })).rejects.toMatchObject({ status: 503 });
  expect(db.prepare("SELECT count(*) AS n FROM toolkit_members WHERE installation_id=?").get(id)?.n).toBe(2);
});

it("reports orphaned history as unavailable and still distinguishes a genuinely absent installation", async ctx => {
  const { registry: r, id, db } = await fixture(ctx);
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='alpha'").run(id);
  const done = await r.verifyToolkitInstallation(id, { repair: true });
  db.prepare("DELETE FROM toolkit_installations WHERE id=?").run(id);
  await expect(r.getInstallationRepair(id, done.planRevision)).rejects.toMatchObject({ status: 503 });
  await expect(r.getInstallationRepair(randomUUID())).rejects.toMatchObject({ status: 404 });
});

it("recovers the original repair result if the writer dies just after commit", async ctx => {
  const { stateDir, id, db, registry: r } = await fixture(ctx);
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='beta'").run(id);
  const plan = await r.verifyToolkitInstallation(id);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite';import { PackageRegistry } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const [stateDir,id,expectedPlanRevision]=process.argv.slice(1),exec=DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec=function(sql){const result=exec.call(this,sql);if(sql==='COMMIT'){process.send('committed');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);}return result;};
    await new PackageRegistry({stateDir}).verifyToolkitInstallation(id,{repair:true,expectedPlanRevision});
  `, stateDir, id, plan.planRevision], { stdio: ["ignore","ignore","inherit","ipc"] });
  const ended = once(child, "exit");
  try {
    expect((await once(child, "message", { signal: AbortSignal.timeout(5000) }))[0]).toBe("committed");
    expect(await r.getInstallationRepair(id, plan.planRevision)).toMatchObject({ sequence: 1, changes: plan.changes });
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await ended; }
  const fresh = new PackageRegistry({ stateDir });
  expect(await fresh.verifyToolkitInstallation(id, { repair: true, expectedPlanRevision: plan.planRevision })).toMatchObject({ alreadyRepaired: true, repaired: false });
  expect((await fresh.getInstallationRepair(id)).sequence).toBe(1);
});

it.for([false, true])("preserves the first actual row across ignored, replacing and upserting statements (recursive triggers %s)", async (recursive, ctx) => {
  const { registry, db, id } = await fixture(ctx);
  db.exec("PRAGMA recursive_triggers=" + (recursive ? "ON" : "OFF"));
  const get = () => db.prepare("SELECT digest,added,origin_id FROM toolkit_members WHERE installation_id=? AND package_id='alpha'").get(id)!;
  const original = get();
  const replace = db.prepare("INSERT OR REPLACE INTO toolkit_members VALUES (?,'alpha',?,?,?)");
  replace.run(id, original.digest, original.added, original.origin_id);
  expect((await registry.verifyToolkitInstallation(id)).status).toBe("verified");
  db.prepare("INSERT OR IGNORE INTO toolkit_members VALUES (?,'alpha',?,0,NULL)").run(id, "f".repeat(64));
  expect(get()).toEqual(original);
  expect((await registry.verifyToolkitInstallation(id)).status).toBe("verified");
  expect((await registry.uninstallToolkit(id)).removed).toContain("alpha");
  replace.run(id, "a".repeat(64), 0, null);
  replace.run(id, "b".repeat(64), 1, id);
  db.prepare("INSERT INTO toolkit_members VALUES (?,'alpha',?,1,?) ON CONFLICT(installation_id,package_id) DO UPDATE SET digest=excluded.digest")
    .run(id, "c".repeat(64), id);
  const plan = await registry.verifyToolkitInstallation(id);
  expect(plan).toMatchObject({ status: "repairable", changes: [{ packageId: "alpha", action: "correct" }] });
  expect((await registry.verifyToolkitInstallation(id, { repair: true, expectedPlanRevision: plan.planRevision })).repaired).toBe(true);
  expect(get()).toEqual(original);
});

it("reconstructs both original rows after an UPDATE OR REPLACE key collision", async ctx => {
  const { registry, db, id } = await fixture(ctx);
  const read = () => db.prepare("SELECT * FROM toolkit_members WHERE installation_id=? ORDER BY package_id COLLATE BINARY").all(id);
  const before = read();
  db.exec("PRAGMA recursive_triggers=OFF");
  db.prepare("UPDATE OR REPLACE toolkit_members SET package_id='beta' WHERE installation_id=? AND package_id='alpha'").run(id);
  expect(read().length).toBe(before.length - 1);
  const plan = await registry.verifyToolkitInstallation(id);
  expect(plan.changes).toEqual([{ packageId: "alpha", action: "restore" }, { packageId: "beta", action: "correct" }]);
  await registry.verifyToolkitInstallation(id, { repair: true, expectedPlanRevision: plan.planRevision });
  expect(read()).toEqual(before);
});

it("clears an obsolete replacement marker only when the sealed membership independently matches", async ctx => {
  const { registry, db, id } = await fixture(ctx);
  const rows = () => db.prepare("SELECT * FROM toolkit_members WHERE installation_id=? ORDER BY package_id").all(id);
  const original = rows(), digest = db.prepare("SELECT ownership_digest FROM toolkit_installations WHERE id=?").get(id)!.ownership_digest;
  db.prepare("INSERT INTO toolkit_member_edits VALUES (?,'alpha',NULL,NULL,NULL)").run(id);
  const sealed = await registry.verifyToolkitInstallation(id);
  expect(sealed).toMatchObject({ status: "repairable", changes: [{ action: "clear", packageId: "alpha" }] });
  db.prepare("UPDATE toolkit_installations SET ownership_digest=NULL WHERE id=?").run(id);
  const legacy = await registry.verifyToolkitInstallation(id);
  expect(legacy.status).toBe("unrecoverable");
  await expect(registry.verifyToolkitInstallation(id, { repair: true, expectedPlanRevision: legacy.planRevision })).rejects.toMatchObject({ status: 409 });
  db.prepare("UPDATE toolkit_installations SET ownership_digest=? WHERE id=?").run(digest, id);
  expect(await registry.verifyToolkitInstallation(id, { repair: true, expectedPlanRevision: sealed.planRevision })).toMatchObject({ repaired: true, changes: sealed.changes });
  expect(rows()).toEqual(original);
  expect(db.prepare("SELECT count(*) AS n FROM toolkit_member_edits WHERE installation_id=?").get(id)?.n).toBe(0);
});

it("honors cancellation inside a receipt scan without materializing the entire group", async ctx => {
  const { registry, stateDir } = await fixture(ctx);
  const group = Array.from({ length: 600 }, (_, i) => pkg("entry-" + i));
  const id = (await registry.registerBatch(group, { source: { rootId: group[0].id, toolkitRevision: "3".repeat(64) } })).installationId!;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { StatementSync } from 'node:sqlite';import { PackageRegistry } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const [stateDir,id]=process.argv.slice(1),r=new PackageRegistry({stateDir}),controller=new AbortController();
    const iterate=StatementSync.prototype.iterate,all=StatementSync.prototype.all;
    const membership=sql=>sql.includes('FROM toolkit_members') && !sql.includes('toolkit_member_edits') && sql.includes('ORDER BY');
    let read=0,materialized=0;
    StatementSync.prototype.iterate=function(...args){
      const rows=iterate.apply(this,args);if(!membership(this.sourceSQL))return rows;
      return(function*(){for(const row of rows){if(++read===1)setImmediate(()=>controller.abort());yield row;}})();
    };
    StatementSync.prototype.all=function(...args){const out=all.apply(this,args);if(membership(this.sourceSQL))materialized+=out.length;return out;};
    const error=await r.verifyToolkitInstallation(id,{signal:controller.signal}).then(()=>'completed',e=>e.name);
    console.log(JSON.stringify({read,materialized,error}));
  `, stateDir, id]);
  const result = JSON.parse(stdout);
  expect(result).toMatchObject({ error: "AbortError", materialized: 0 });
  expect(result.read).toBeGreaterThan(0); expect(result.read).toBeLessThanOrEqual(128);
  expect((await registry.verifyToolkitInstallation(id)).observedCount).toBe(600);
});

it("exposes read-only MCP verification and reserves the repair transaction for writable Control MCP", async ctx => {
  const { id, db, stateDir } = await fixture(ctx);
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='alpha'").run(id);
  for (const readOnly of [true, false]) {
    const server = new EverythingConnectControlMcpServer({ stateDir, readOnly }), client = new Client({ name: "membership-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b); await client.connect(a);
      const call = async (args: Record<string, unknown>) => {
        const reply = await client.callTool({ name: "ec_verify_toolkit_installation", arguments: { installationId: id, ...args } });
        const text = Array.isArray(reply.content) && reply.content.find(item => item.type === "text")?.text;
        if (reply.isError) throw new Error(text);
        return JSON.parse(text);
      };
      const plan = await call({});
      expect(plan).toMatchObject({ status: "repairable", repaired: false });
      const failure = await client.callTool({ name: "ec_uninstall_toolkit", arguments: { installationId: id } });
      expect(failure).toMatchObject({ isError: true, structuredContent: { affectedInstallationId: id } });
      const request = { repair: true, expectedPlanRevision: plan.planRevision };
      if (readOnly) {
        await expect(call(request)).rejects.toThrow(/read.only/i);
        expect(await call({})).toEqual(plan);
      } else expect(await call(request)).toMatchObject({ repaired: true, status: "verified", changes: plan.changes });
    } finally { await client.close(); await server.close(); }
  }
});

it("finishes a single read snapshot when another process commits an edit between verification batches", async ctx => {
  const { registry, stateDir, db } = await fixture(ctx);
  const group = Array.from({ length: 300 }, (_, i) => pkg("snapshot-" + i));
  const id = (await registry.registerBatch(group, { source: { rootId: group[0].id, toolkitRevision: "4".repeat(64) } })).installationId!;
  expect(db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode).toBe("wal");
  const before = await registry.verifyToolkitInstallation(id);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import timers from 'node:timers/promises'; import { syncBuiltinESMExports } from 'node:module';
    import { once } from 'node:events'; import { DatabaseSync } from 'node:sqlite';
    const prepare=DatabaseSync.prototype.prepare, immediate=timers.setImmediate;
    let scanning=false, paused=false;
    DatabaseSync.prototype.prepare=function(sql){if(sql.includes('FROM toolkit_members') && sql.includes('ORDER BY'))scanning=true;return prepare.call(this,sql);};
    timers.setImmediate=async function(...args){
      if(scanning&&!paused){paused=true;const release=once(process,'message');process.send('reading');await release;}
      return immediate(...args);
    };
    syncBuiltinESMExports();const { PackageRegistry }=await import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});
    const [stateDir,id]=process.argv.slice(1);
    const report=await new PackageRegistry({stateDir}).verifyToolkitInstallation(id);
    process.send({revision:report.planRevision,status:report.status,count:report.observedCount});process.disconnect();
  `, stateDir, id], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const ended = once(child, "exit");
  try {
    expect((await once(child, "message", { signal: AbortSignal.timeout(5000) }))[0]).toBe("reading");
    db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id=?").run(id, group[0].id);
    const finished = once(child, "message", { signal: AbortSignal.timeout(5000) });
    child.send("continue");
    expect((await finished)[0]).toEqual({ revision: before.planRevision, status: "verified", count: 300 });
    expect(await registry.verifyToolkitInstallation(id)).toMatchObject({ status: "repairable", observedCount: 299, changes: [{ packageId: group[0].id, action: "restore" }] });
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); await ended; }
});
