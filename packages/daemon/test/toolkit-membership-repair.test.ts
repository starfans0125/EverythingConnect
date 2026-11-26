import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

it("repairs a mixed set of receipt edits atomically, preserving external files, package contents and live owners", async ctx => {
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
