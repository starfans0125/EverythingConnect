import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, type TestContext } from "vitest";
import { PackageRegistry } from "../dist/index.js";

const pkg = (id: string, version = "1") => ({ irVersion: "2.0", id, name: id, description: "private fixture description", version,
  sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [] });
const source = (rootId: string, letter: string) => ({ rootId, toolkitRevision: letter.repeat(64) });
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function fixture(ctx: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ec-membership-backup-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const r = new PackageRegistry({ stateDir: join(root, "state") });
  const open = () => {
    const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
    ctx.onTestFinished(() => db.close()); return db;
  };
  return { root, r, open };
}
function lose(db: DatabaseSync, id: string) {
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(id);
  db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=?").run(id);
}

it("restores the exact shared owner when equal historical definitions and the original toolkit cannot identify it", async ctx => {
  const { r, open } = await fixture(ctx), shared = pkg("shared");
  const first = (await r.registerBatch([shared], { source: source("shared", "1") })).installationId!;
  await r.uninstallToolkit(first, { apply: true });
  const owner = (await r.registerBatch([shared], { source: source("shared", "2") })).installationId!;
  const original = { source: source("report", "3"), packages: [pkg("report"), shared] };
  const id = (await r.registerBatch(original.packages, { source: original.source })).installationId!;
  const backup = await r.exportInstallationMembership(id), db = open();
  expect(backup.members.map(m => [m.id, m.added, m.origin])).toEqual([["report", 1, id], ["shared", 0, owner]]);
  expect(JSON.stringify(backup)).not.toContain("private fixture description");
  const stored = () => db.prepare("SELECT * FROM toolkit_members WHERE installation_id=? ORDER BY package_id COLLATE BINARY").all(id);
  const before = stored();
  await r.uninstallToolkit(owner, { apply: true }); await r.update("shared", pkg("shared", "later edit"));
  expect(await r.exportInstallationMembership(id)).toEqual(backup);
  lose(db, id);
  await expect(r.exportInstallationMembership(id)).rejects.toMatchObject({ status: 503, affectedInstallationId: id });
  const cold = new PackageRegistry({ stateDir: r.stateDir }), without = await cold.verifyToolkitInstallation(id, { original });
  expect(without.status).toBe("unrecoverable");
  const plan = await cold.verifyToolkitInstallation(id, { original, backup });
  expect(plan).toMatchObject({ status: "repairable", changes: [{ packageId: "report", action: "restore" }, { packageId: "shared", action: "restore" }],
    originalToolkit: { usedForRepair: false }, membershipBackup: { matchedMembers: 2, backupRevision: backup.backupRevision, usedForRepair: true } });
  expect(stored()).toEqual([]);
  const opts = { original, backup, repair: true, expectedPlanRevision: plan.planRevision };
  expect(await cold.verifyToolkitInstallation(id, opts)).toMatchObject({ repaired: true, membershipBackup: plan.membershipBackup });
  expect(stored()).toEqual(before);
  expect((await cold.getInstallationRepair(id)).membershipBackup).toEqual(plan.membershipBackup);
  expect((await cold.uninstallToolkit(id, { apply: true })).retained).toEqual([{ id: "shared", reason: "changed" }]);
  expect((await cold.loadAll()).map(p => [p.id, p.version])).toEqual([["shared", "later edit"]]);
  expect(await cold.exportInstallationMembership(id)).toEqual(backup);
});

it("rejects malformed, foreign, and internally consistent but differently owned backups without changing membership", async ctx => {
  const { r, open } = await fixture(ctx);
  const id = (await r.registerBatch([pkg("Alpha"), pkg("zulu")], { source: source("Alpha", "a") })).installationId!;
  const original = await r.exportInstallationMembership(id), db = open();
  lose(db, id);
  for (const corrupt of [
    { ...original, members: original.members.slice(1) },
    { ...original, members: [...original.members].reverse() },
    { ...original, members: [original.members[0], original.members[0]] },
    { ...original, members: [{ ...original.members[0], definition: "unexpected" }, original.members[1]] },
    { ...original, backupRevision: "0".repeat(64) },
  ]) await expect(r.verifyToolkitInstallation(id, { backup: corrupt, repair: true })).rejects.toMatchObject({ status: 422 });
  const foreign = structuredClone(original); foreign.header.installationId = randomUUID();
  await expect(r.verifyToolkitInstallation(id, { backup: foreign, repair: true })).rejects.toMatchObject({ status: 409 });
  const edited = structuredClone(original), h = edited.header;
  edited.members[0].added = 0; edited.members[0].origin = null; h.addedCount--;
  h.ownershipDigest = hash([h.installationId, h.rootId, h.toolkitRevision, h.definitionsRevision, edited.members.map(m => [m.id, m.added, m.origin])]);
  edited.backupRevision = hash([h.format, h.installationId, h.rootId, h.toolkitRevision, h.definitionsRevision, h.ownershipDigest, h.packageCount, h.addedCount]);
  await expect(r.verifyToolkitInstallation(id, { backup: edited, repair: true })).rejects.toMatchObject({ status: 409 });
  expect(db.prepare("SELECT count(*) AS n FROM toolkit_members WHERE installation_id=?").get(id)?.n).toBe(0);
});

it("reads only the receipt database, leaves absent registrations untouched and refuses unsealed legacy ownership", async ctx => {
  const { r, open } = await fixture(ctx);
  await expect(r.exportInstallationMembership(randomUUID())).rejects.toMatchObject({ status: 404 });
  await expect(readdir(r.stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  const id = (await r.registerBatch([pkg("local")], { source: source("local", "a") })).installationId!, db = open();
  const original = await r.exportInstallationMembership(id);
  await writeFile(join(r.packagesDir, "local.json"), JSON.stringify(pkg("local", "flat")));
  const cold = new PackageRegistry({ stateDir: r.stateDir });
  await expect(cold.loadAll()).rejects.toMatchObject({ status: 503 });
  expect(await cold.exportInstallationMembership(id)).toEqual(original);
  db.prepare("UPDATE toolkit_installations SET ownership_digest=NULL WHERE id=?").run(id);
  await expect(cold.exportInstallationMembership(id)).rejects.toMatchObject({ status: 409 });
  await expect(cold.verifyToolkitInstallation(id, { backup: original, repair: true })).rejects.toMatchObject({ status: 409 });
  expect((await cold.verifyToolkitInstallation(id)).verification).toBe("legacy-membership");
});

it("aligns mixed-case rows across binary sort boundaries and follows SQLite case matching for damaged names", async ctx => {
  const { r, open } = await fixture(ctx);
  const members = ["Anchor", "Beta", "k", "tango", "zed"].map(id => pkg(id));
  const id = (await r.registerBatch(members, { source: source("Anchor", "b") })).installationId!;
  const backup = await r.exportInstallationMembership(id), db = open();
  const rename = db.prepare("UPDATE toolkit_members SET package_id=? WHERE installation_id=? AND package_id=?");
  rename.run("beta", id, "Beta"); rename.run("TANGO", id, "tango"); rename.run("K", id, "k");
  db.prepare("UPDATE toolkit_members SET digest=? WHERE installation_id=? AND package_id='Anchor'").run("0".repeat(64), id);
  db.prepare("INSERT INTO toolkit_members VALUES (?,'extra',?,0,NULL)").run(id, "1".repeat(64));
  db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=?").run(id);
  db.prepare("INSERT INTO toolkit_member_edits SELECT installation_id,package_id,?,added,origin_id FROM toolkit_members WHERE installation_id=? AND package_id='zed'")
    .run("2".repeat(64), id);
  const plan = await r.verifyToolkitInstallation(id, { backup });
  expect(plan.membershipBackup?.usedForRepair).toBe(true);
  expect(plan.changes.map(c => [c.packageId, c.action])).toEqual([
    ["Anchor", "correct"], ["Beta", "correct"], ["extra", "remove"], ["k", "restore"],
    ["tango", "correct"], ["zed", "clear"], ["K", "remove"],
  ]);
  expect((await r.verifyToolkitInstallation(id, { backup, repair: true, expectedPlanRevision: plan.planRevision })).repaired).toBe(true);
  expect(await r.exportInstallationMembership(id)).toEqual(backup);
});
