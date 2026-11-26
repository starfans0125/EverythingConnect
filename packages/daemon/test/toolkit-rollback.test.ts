import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, type TestContext } from "vitest";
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
