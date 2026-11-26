import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { expect, it, vi, type TestContext } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { exportStandalonePackage, readVerifiedToolkitCatalog } from "@everything-connect/codegen";
import { validateConnectPackage } from "@everything-connect/ir";
import { DaemonClient, EverythingConnectControlMcpServer, EverythingConnectDaemon, PackageRegistry, type BatchRegistration } from "../dist/index.js";

const pkg = (id: string, version = "1") => ({ irVersion: "2.0", id, name: id, version, description: "", sourceType: "custom", sessionStrategy: "stateless",
  exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [] });
const kit = (rootId: string, letter: string, packages: ReturnType<typeof pkg>[]) => ({ source: { rootId, toolkitRevision: letter.repeat(64) }, packages });
function installation(result: BatchRegistration | { installationId?: string }) {
  if (!result.installationId) throw new Error("Expected an installation receipt");
  return result.installationId;
}
async function fixture(ctx: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-original-members-")), registry = new PackageRegistry({ stateDir });
  ctx.onTestFinished(() => rm(stateDir, { recursive: true, force: true }));
  const open = () => {
    const db = new DatabaseSync(join(registry.packagesDir, ".ec-imports.sqlite"));
    ctx.onTestFinished(() => db.close());
    return db;
  };
  return { registry, open };
}
function loseMembers(db: DatabaseSync, id: string) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(id);
    db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=?").run(id);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
const members = (db: DatabaseSync, id: string) => db.prepare("SELECT * FROM toolkit_members WHERE installation_id=? ORDER BY package_id COLLATE BINARY").all(id);

it("restores missing membership from the exact original without reclaiming a subsequently replaced package", async ctx => {
  const { registry: r, open } = await fixture(ctx);
  const original = kit("root", "a", [pkg("root"), pkg("leaf")]), id = installation(await r.registerBatch(original.packages, { source: original.source }));
  const db = open(), initial = members(db, id);
  await r.remove("leaf"); await r.register(pkg("leaf", "local"));
  const file = join(r.packagesDir, "leaf.json"), untouched = await readFile(file);
  loseMembers(db, id);
  const local = await r.verifyToolkitInstallation(id);
  expect(local.status).toBe("unrecoverable");
  await expect(r.verifyToolkitInstallation(id, { original: { ...original, source: { ...original.source, toolkitRevision: "b".repeat(64) } }, repair: true }))
    .rejects.toMatchObject({ status: 409 });
  await expect(r.verifyToolkitInstallation(id, { original: { ...original, packages: [pkg("root", "other"), pkg("leaf")] }, repair: true }))
    .rejects.toMatchObject({ status: 409 });
  const plan = await r.verifyToolkitInstallation(id, { original });
  expect(plan).toMatchObject({ status: "repairable", originalToolkit: { matchedDefinitions: 2, usedForRepair: true },
    changes: [{ packageId: "leaf", action: "restore" }, { packageId: "root", action: "restore" }] });
  expect(plan.planRevision).not.toBe(local.planRevision);
  await expect(r.verifyToolkitInstallation(id, { repair: true, expectedPlanRevision: plan.planRevision })).rejects.toMatchObject({ status: 412 });
  expect(members(db, id)).toEqual([]);
  const cold = new PackageRegistry({ stateDir: r.stateDir });
  expect(await cold.verifyToolkitInstallation(id, { original, repair: true, expectedPlanRevision: plan.planRevision }))
    .toMatchObject({ status: "verified", repaired: true, originalToolkit: plan.originalToolkit });
  expect(members(db, id)).toEqual(initial);
  expect(db.prepare("SELECT count(*) AS n FROM toolkit_member_edits WHERE installation_id=?").get(id)?.n).toBe(0);
  expect(await readFile(file)).toEqual(untouched);
  expect((await cold.uninstallToolkit(id)).retained).toEqual([{ id: "leaf", reason: "changed" }]);
});

it("distinguishes originally created, shared and pre-existing definitions in a receipt with no surviving rows", async ctx => {
  const { registry: r, open } = await fixture(ctx), shared = pkg("shared"), local = pkg("local");
  await r.register(local);
  const seed = kit("shared", "1", [shared]);
  const peer = installation(await r.registerBatch(seed.packages, { source: seed.source }));
  const original = kit("root", "2", [shared, local, pkg("root")]);
  const id = installation(await r.registerBatch(original.packages, { source: original.source }));
  const db = open(), expected = members(db, id);
  loseMembers(db, id);
  expect((await r.verifyToolkitInstallation(id, { original, repair: true })).repaired).toBe(true);
  expect(members(db, id)).toEqual(expected);
  expect(expected.map(m => [m.package_id, m.added, m.origin_id])).toEqual([["local", 0, null], ["root", 1, id], ["shared", 0, peer]]);
});

it("uses a committed upgrade's added and updated allocation even after live definitions have changed", async ctx => {
  const { registry: r, open } = await fixture(ctx);
  const old = kit("app", "a", [pkg("app")]), original = kit("app", "b", [pkg("app", "2"), pkg("new")]);
  const first = installation(await r.registerBatch(old.packages, { source: old.source }));
  const id = installation(await r.upgradeBatch(first, original.packages, original.source, { apply: true }));
  const db = open(), expected = members(db, id);
  await r.update("app", pkg("app", "user")); await r.remove("new");
  loseMembers(db, id);
  expect((await r.verifyToolkitInstallation(id, { original, repair: true })).repaired).toBe(true);
  expect(members(db, id)).toEqual(expected);
  expect((await r.loadAll()).map(p => [p.id, p.version])).toEqual([["app", "user"]]);
});

it("recovers the unique archived origin of a reused package without reclaiming its edited live generation", async ctx => {
  const { registry: r, open } = await fixture(ctx), shared = pkg("shared");
  const owner = installation(await r.registerBatch([shared], { source: { rootId: "shared", toolkitRevision: "3".repeat(64) } }));
  const original = kit("root", "4", [pkg("root"), shared]);
  const id = installation(await r.registerBatch(original.packages, { source: original.source })), db = open(), expected = members(db, id);
  await r.uninstallToolkit(owner, { apply: true });
  await r.update("shared", pkg("shared", "user"));
  loseMembers(db, id);
  expect((await r.verifyToolkitInstallation(id, { original, repair: true })).repaired).toBe(true);
  expect(members(db, id)).toEqual(expected);
  expect((await r.uninstallToolkit(id)).retained).toEqual([{ id: "shared", reason: "changed" }]);
  expect((await r.loadAll()).find(p => p.id === "shared")?.version).toBe("user");
});

it("uses the direct predecessor to disambiguate identical historical definitions and refuses an unlinked choice", async ctx => {
  const { registry: r, open } = await fixture(ctx), shared = pkg("shared");
  const owner = async (letter: string) => installation(await r.registerBatch([shared], { source: { rootId: "shared", toolkitRevision: letter.repeat(64) } }));
  const oldest = await owner("1");
  await r.uninstallToolkit(oldest, { apply: true });
  const later = await owner("2");
  const v1 = kit("root", "3", [pkg("root"), shared]), v2 = kit("root", "4", [pkg("root", "2"), shared]);
  const first = installation(await r.registerBatch(v1.packages, { source: v1.source }));
  const current = installation(await r.upgradeBatch(first, v2.packages, v2.source, { apply: true })), db = open();
  const other = kit("unlinked", "5", [pkg("unlinked"), shared]);
  const unlinked = installation(await r.registerBatch(other.packages, { source: other.source }));
  await r.uninstallToolkit(later, { apply: true }); await r.update("shared", pkg("shared", "later edit"));
  for (const id of [current, unlinked]) {
    db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='shared'").run(id);
    db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=?").run(id);
  }
  const plan = await r.verifyToolkitInstallation(current, { original: v2 });
  expect(plan).toMatchObject({ status: "repairable", changes: [{ packageId: "shared", action: "restore" }] });
  await r.verifyToolkitInstallation(current, { original: v2, repair: true, expectedPlanRevision: plan.planRevision });
  expect(members(db, current).find(m => m.package_id === "shared")?.origin_id).toBe(later);
  expect((await r.verifyToolkitInstallation(unlinked, { original: other })).status).toBe("unrecoverable");
  await expect(r.verifyToolkitInstallation(unlinked, { original: other, repair: true })).rejects.toMatchObject({ status: 409 });
  expect(members(db, unlinked).some(m => m.package_id === "shared")).toBe(false);
});

it("uses the exact remaining addition count even when a missing member's live ID has since been reinstalled", async ctx => {
  const { registry: r, open } = await fixture(ctx), local = pkg("local"), replaced = pkg("replaced");
  await r.register(local);
  const original = kit("root", "6", [pkg("root"), local, replaced]);
  const id = installation(await r.registerBatch(original.packages, { source: original.source })), db = open(), expected = members(db, id);
  await r.remove("replaced");
  const newer = installation(await r.registerBatch([replaced], { source: { rootId: replaced.id, toolkitRevision: "7".repeat(64) } }));
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='replaced'").run(id);
  db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=?").run(id);
  expect((await r.verifyToolkitInstallation(id, { original, repair: true })).repaired).toBe(true);
  expect(members(db, id)).toEqual(expected);
  expect((await r.getToolkitInstallation(newer)).status).toBe("active");
  expect((await r.uninstallToolkit(id)).retained).toContainEqual({ id: "replaced", reason: "changed" });
});

it("leaves an unknown historical owner unassigned and limits legacy verification to its recorded evidence", async ctx => {
  const { registry: r, open } = await fixture(ctx), shared = pkg("shared");
  const seed = kit("shared", "a", [shared]), peer = installation(await r.registerBatch(seed.packages, { source: seed.source }));
  const original = kit("main", "b", [pkg("main"), shared]);
  const id = installation(await r.registerBatch(original.packages, { source: original.source })), db = open();
  await r.uninstallToolkit(peer, { apply: true });
  await r.update("shared", pkg("shared", "newer"));
  loseMembers(db, id);
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(peer);
  for (const legacy of [false, true]) {
    if (legacy) db.prepare("UPDATE toolkit_installations SET ownership_digest=NULL WHERE id=?").run(id);
    const plan = await r.verifyToolkitInstallation(id, { original });
    expect(plan).toMatchObject({ status: "unrecoverable", verification: legacy ? "legacy-membership" : "ownership-digest",
      originalToolkit: { matchedDefinitions: 2, usedForRepair: false } });
    await expect(r.verifyToolkitInstallation(id, { original, repair: true, expectedPlanRevision: plan.planRevision })).rejects.toMatchObject({ status: 409 });
    expect(members(db, id)).toEqual([]);
  }
});

it("lets read-only Control MCP check an original in its own working directory and restricts repair to a writable client", async ctx => {
  const { registry: r, open } = await fixture(ctx), dir = join(r.stateDir, "original");
  await exportStandalonePackage(validateConnectPackage(pkg("report")), { outDir: dir, target: "cli" });
  const saved = await readVerifiedToolkitCatalog(dir), id = installation(await r.registerBatch(saved.packages, {
    source: { rootId: "report", toolkitRevision: saved.toolkitRevision },
  }));
  const db = open(); loseMembers(db, id);
  for (const mode of ["preview", "repair", "receipt"]) {
    const server = new EverythingConnectControlMcpServer({ stateDir: r.stateDir, readOnly: mode !== "repair", driverContext: { cwd: r.stateDir } });
    const client = new Client({ name: "source-repair", version: "1" }), [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b); await client.connect(a);
      if (mode === "receipt") {
        const reply = await client.callTool({ name: "ec_get_installation_repair", arguments: { installationId: id } });
        expect(reply.isError).not.toBe(true);
        const text = Array.isArray(reply.content) && reply.content.find(item => item.type === "text")?.text;
        expect(JSON.parse(text)).toMatchObject({ sequence: 1, originalToolkit: { usedForRepair: true }, changes: [{ packageId: "report", action: "restore" }] });
        continue;
      }
      const call = async (args: Record<string, unknown>) => {
        const reply = await client.callTool({ name: "ec_verify_toolkit_installation", arguments: { installationId: id, sourceDir: "original", ...args } });
        const text = Array.isArray(reply.content) && reply.content.find(item => item.type === "text")?.text;
        if (reply.isError) throw new Error(text);
        return JSON.parse(text);
      };
      const plan = await call({});
      expect(plan).toMatchObject({ status: "repairable", originalToolkit: { usedForRepair: true } });
      const request = { repair: true, expectedPlanRevision: plan.planRevision };
      if (mode === "preview") {
        await expect(call(request)).rejects.toThrow(/read.only/i);
        expect(members(db, id)).toHaveLength(0);
      } else expect(await call(request)).toMatchObject({ repaired: true, status: "verified" });
    } finally { await client.close(); await server.close(); }
  }
});

it("avoids loading an upgrade body when the original and current generation independently prove the only missing row", async ctx => {
  const { registry: r, open } = await fixture(ctx), rootId = "entry-0";
  const group = (v: string) => Array.from({ length: 200 }, (_, i) => pkg("entry-" + i, v));
  const old = kit(rootId, "a", group("1")), original = kit(rootId, "b", group("2"));
  const first = installation(await r.registerBatch(old.packages, { source: old.source }));
  const id = installation(await r.upgradeBatch(first, original.packages, original.source, { apply: true })), db = open();
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id='entry-1'").run(id);
  db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=?").run(id);
  let receipts = 0, liveRows = 0;
  const get = StatementSync.prototype.get;
  const lookups = vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...args) {
    const row = get.apply(this, args);
    if (row?.outcome) receipts++;
    if (this.sourceSQL.includes("SELECT o.installation_id AS origin FROM packages p")) liveRows++;
    return row;
  });
  try {
    const plan = await r.verifyToolkitInstallation(id, { original });
    expect(plan).toMatchObject({ status: "repairable", changes: [{ packageId: "entry-1", action: "restore" }] });
    expect(receipts).toBe(0); expect(liveRows).toBe(1);
    db.prepare("UPDATE toolkit_upgrades SET outcome='damaged secondary receipt' WHERE previous_id=?").run(first);
    expect((await r.verifyToolkitInstallation(id, { original, repair: true, expectedPlanRevision: plan.planRevision })).repaired).toBe(true);
  } finally { lookups.mockRestore(); }
  await expect(r.findToolkitUpgrade(first)).rejects.toMatchObject({ status: 503 });
});

it("can cancel while validating the supplied definitions, before reading the rest of a large source", async ctx => {
  const { registry: r } = await fixture(ctx), group = Array.from({ length: 600 }, (_, i) => pkg("p" + i));
  const original = kit("p0", "f", group), id = installation(await r.registerBatch(group, { source: original.source }));
  const controller = new AbortController(), inputs = [...group]; let inspected = 0;
  for (let i = 0; i < inputs.length; i++) Object.defineProperty(inputs, i, { get() {
    if (++inspected === 1) setImmediate(() => controller.abort());
    return group[i];
  } });
  await expect(r.verifyToolkitInstallation(id, { original: { ...original, packages: inputs }, repair: true, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(inspected).toBeGreaterThan(0); expect(inspected).toBeLessThanOrEqual(128);
  expect((await r.verifyToolkitInstallation(id)).observedCount).toBe(group.length);
});

it("returns the other writer's committed result when the artifact moves after the first HTTP receipt lookup", async ctx => {
  const { registry: r, open } = await fixture(ctx), dir = join(r.stateDir, "kit");
  await exportStandalonePackage(validateConnectPackage(pkg("portable")), { outDir: dir, target: "cli" });
  const snapshot = await readVerifiedToolkitCatalog(dir), original = { source: { rootId: "portable", toolkitRevision: snapshot.toolkitRevision }, packages: snapshot.packages };
  const id = installation(await r.registerBatch(original.packages, { source: original.source }));
  loseMembers(open(), id);
  const daemon = new EverythingConnectDaemon({ stateDir: r.stateDir, port: 0 }), client = new DaemonClient({ stateDir: r.stateDir, fallback: false });
  try {
    await daemon.start();
    const plan = await client.verifyToolkitInstallation({ installationId: id, sourceDir: dir });
    const lookup = daemon.registry.replayInstallationRepair.bind(daemon.registry);
    const gate = vi.spyOn(daemon.registry, "replayInstallationRepair").mockImplementationOnce(async (...args) => {
      const before = await lookup(...args);
      expect(before).toBeUndefined();
      await r.verifyToolkitInstallation(id, { original, repair: true, expectedPlanRevision: plan.planRevision });
      await rename(dir, join(r.stateDir, "relocated"));
      return before;
    });
    try {
      const outcome = await client.verifyToolkitInstallation({ installationId: id, sourceDir: dir, repair: true, expectedPlanRevision: plan.planRevision });
      expect(outcome).toMatchObject({ repaired: false, alreadyRepaired: true, repairReceipt: { sequence: 1, planRevision: plan.planRevision } });
      expect(gate).toHaveBeenCalledTimes(2);
      expect((await client.getInstallationRepair(id)).sequence).toBe(1);
    } finally { gate.mockRestore(); }
  } finally { await client.close(); await daemon.close(); }
});
