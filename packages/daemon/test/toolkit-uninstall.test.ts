import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, type TestContext } from "vitest";
import { PackageRegistry } from "../dist/index.js";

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
