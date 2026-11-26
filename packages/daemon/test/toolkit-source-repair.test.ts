import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, type TestContext } from "vitest";
import { PackageRegistry, type BatchRegistration } from "../dist/index.js";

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
