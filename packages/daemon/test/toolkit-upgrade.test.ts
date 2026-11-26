import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, type TestContext } from "vitest";
import { DriverDispatcher } from "@everything-connect/drivers";
import { validateConnectPackage, type ConnectPackage } from "@everything-connect/ir";
import { callCapability, DaemonClient, EverythingConnectDaemon, PackageRegistry, SafetyGuard } from "../dist/index.js";

const source = (rootId: string, version: string) => ({ rootId, toolkitRevision: version.repeat(64) });
function pkg(id: string, version = "1", deps: [string, string][] = []): ConnectPackage {
  const read = { id: "read", name: "Read", description: "", safetyLevel: "read-only", inputSchema: { type: "object" }, evidence: [],
    binding: { type: "exec", binary: process.execPath, argsTemplate: ["-p", JSON.stringify(version)] } };
  const stable = { ...read, id: "stable", binding: { ...read.binding, argsTemplate: ["--version"] } };
  return validateConnectPackage({ irVersion: "2.0", id, name: id, description: "", version, sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [read, stable, ...(deps.length ? [{ ...read, id: "flow",
      binding: { type: "pipeline", steps: deps.map(([packageId, capabilityId], i) => ({ id: "step" + i, packageId, capabilityId })) } }] : [])] });
}
async function registry(ctx: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-upgrade-"));
  ctx.onTestFinished(() => rm(stateDir, { recursive: true, force: true }));
  return new PackageRegistry({ stateDir });
}
async function install(r: PackageRegistry, group: ConnectPackage[], version = "a") {
  const result = await r.registerBatch(group, { source: source(group[0].id, version) });
  if (!result.installationId) throw new Error("Missing installation ID");
  return result.installationId;
}

it("verifies the original owner on repeated imports and withdrawals, including changed packages that were not newly added", async ctx => {
  const r = await registry(ctx), original = await install(r, [pkg("tool", "1")]);
  const newer = [pkg("tool", "2")], target = source("tool", "b");
  const id = (await r.upgradeBatch(original, newer, target, { apply: true })).installationId!;
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  try {
    const member = db.prepare("SELECT added,origin_id FROM toolkit_members WHERE installation_id=? AND package_id='tool'");
    expect(member.get(id)).toMatchObject({ added: 0, origin_id: id });
    db.prepare("UPDATE toolkit_members SET origin_id=NULL WHERE installation_id=?").run(id);
    const cold = new PackageRegistry({ stateDir: r.stateDir });
    for (const preview of [true, false]) {
      await expect(cold.registerBatch(newer, { source: target, preview })).rejects.toMatchObject({ status: 503, message: expect.stringContaining("ownership") });
      await expect(cold.uninstallToolkit(id, { apply: !preview })).rejects.toMatchObject({ status: 503 });
    }
    expect((await cold.getToolkitInstallation(id)).status).toBe("active");
    expect((await cold.loadAll()).map(p => [p.id,p.version])).toEqual([["tool","2"]]);
    db.prepare("UPDATE toolkit_members SET origin_id=? WHERE installation_id=?").run(id,id);
    expect((await cold.registerBatch(newer, { source: target })).installationId).toBe(id);
    expect((await cold.uninstallToolkit(id)).removed).toEqual(["tool"]);
  } finally { db.close(); }
});

it("reads a legacy installation without migrating it and records ownership on the next new installation", async ctx => {
  const r = await registry(ctx), legacy = [pkg("original")], id = await install(r, legacy);
  const db = new DatabaseSync(join(r.packagesDir, ".ec-imports.sqlite"));
  const column = () => !!db.prepare("SELECT 1 FROM pragma_table_info('toolkit_installations') WHERE name='ownership_digest'").get();
  try {
    db.exec("ALTER TABLE toolkit_installations DROP COLUMN ownership_digest");
    const cold = new PackageRegistry({ stateDir: r.stateDir });
    expect((await cold.registerBatch(legacy, { source: source("original","a"), preview: true })).installationId).toBe(id);
    expect((await cold.uninstallToolkit(id)).removed).toEqual(["original"]);
    expect(column()).toBe(false);
    const other = await install(cold, [pkg("another")], "f");
    const ownership = db.prepare("SELECT ownership_digest FROM toolkit_installations WHERE id=?");
    expect(ownership.get(other)?.ownership_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(ownership.get(id)?.ownership_digest).toBeNull();
    db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(id);
    await expect(cold.registerBatch(legacy, { source: source("original","a") })).rejects.toMatchObject({ status: 503 });
  } finally { db.close(); }
});

it("publishes replacements, additions, retired dependencies and their successor receipt together", async ctx => {
  const r = await registry(ctx);
  await r.register(pkg("local"));
  const v1 = [pkg("root", "1", [["old", "read"], ["shared", "read"], ["local", "read"], ["leaf", "read"]]), pkg("old"), pkg("shared"), pkg("local"), pkg("leaf")];
  const id = await install(r, v1), peer = await install(r, [pkg("shared")], "b");
  const root = pkg("root", "2", [["new", "read"], ["leaf", "read"]]); root.exposedProtocols.mcp = true;
  const v2 = [root, pkg("new"), pkg("leaf", "2")], target = source("root", "c");
  const plan = await r.upgradeBatch(id, v2, target);
  expect(plan).toMatchObject({ applied: false, added: ["new"], removed: ["old"], updated: [
    { id: "leaf", changedCapabilities: ["read"] }, { id: "root", changedCapabilities: ["flow", "read"], enabledProtocols: ["mcp"] },
  ], retained: [{ id: "local", reason: "preexisting" }, { id: "shared", reason: "shared", requiredBy: peer }] });
  expect(r.get("root")?.version).toBe("1");
  const observations: string[][] = [];
  r.on("catalogChanged", () => observations.push(r.list().map(p => p.id + "@" + p.version)));
  const options = { apply: true, expectedPlanRevision: plan.planRevision };
  const done = await r.upgradeBatch(id, v2, target, options), next = done.installationId!;
  expect(next).toBeTruthy(); expect(next).not.toBe(id);
  expect(done).toEqual({ ...plan, applied: true, installationId: next });
  expect(observations).toEqual([["leaf@2", "local@1", "new@1", "root@2", "shared@1"]]);
  const cold = new PackageRegistry({ stateDir: r.stateDir });
  expect(await cold.upgradeBatch(id, v2, target, options)).toEqual({ ...done, alreadyApplied: true });
  expect(await cold.getToolkitInstallation(id)).toMatchObject({ status: "superseded" });
  expect(await cold.getToolkitInstallation(next)).toMatchObject({ status: "active", packageCount: 3, addedCount: 1 });
  await expect(cold.upgradeBatch(id, [pkg("root", "3")], target, options)).rejects.toMatchObject({ status: 409 });
  const noChange = await cold.upgradeBatch(next, v2, target, { apply: true });
  expect(noChange).toMatchObject({ installationId: next, added: [], updated: [], removed: [], reused: ["leaf", "new", "root"] });
  expect((await cold.uninstallToolkit(next, { apply: true })).removed).toEqual(["leaf", "new", "root"]);
  expect((await r.loadAll()).map(p => p.id)).toEqual(["local", "shared"]);
  expect((await r.findToolkitUpgrade(id))?.installationId).toBe(next);
});

it("preserves an external workflow's reachable capabilities while allowing unrelated changes to its dependency", async ctx => {
  const r = await registry(ctx);
  const v1 = [pkg("root", "1", [["leaf", "read"]]), pkg("leaf"), pkg("bridge", "1", [["leaf", "stable"]])];
  const id = await install(r, v1);
  await r.register(pkg("outside", "1", [["bridge", "flow"]]));
  const leaf = pkg("leaf", "2"), target = source("root", "b");
  const v2 = [pkg("root", "2", [["leaf", "read"]]), leaf];
  expect(await r.upgradeBatch(id, v2, target)).toMatchObject({ updated: [{ id: "leaf" }, { id: "root" }],
    retained: [{ id: "bridge", reason: "dependency", requiredBy: "outside" }] });
  const broken = structuredClone(leaf);
  broken.capabilities.find(c => c.id === "stable")!.binding = { type: "exec", binary: process.execPath, argsTemplate: ["--help"] };
  await expect(r.upgradeBatch(id, [v2[0], broken, pkg("extra")], target, { apply: true })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("outside:flow") });
  expect(r.get("extra")).toBeUndefined();
  expect(r.get("leaf")?.version).toBe("1");
  expect((await r.upgradeBatch(id, v2, target, { apply: true })).updated.map(item => item.id)).toEqual(["leaf", "root"]);
  expect(r.get("outside")).toBeDefined();
});

it("guards shared, manually edited and newly conflicting IDs and checks receipt-only changes at apply", async ctx => {
  const r = await registry(ctx);
  const id = await install(r, [pkg("root", "1", [["leaf", "read"]]), pkg("leaf")]);
  const target = source("root", "b"), v2 = [pkg("root", "2")];
  const plan = await r.upgradeBatch(id, v2, target);
  const peer = await install(r, [pkg("leaf")], "c");
  await expect(r.upgradeBatch(id, v2, target, { apply: true, expectedPlanRevision: plan.planRevision })).rejects.toMatchObject({ status: 412 });
  await expect(r.upgradeBatch(id, [...v2, pkg("leaf", "2")], target, { apply: true })).rejects.toMatchObject({ status: 409, message: expect.stringContaining(peer) });
  await r.update("root", pkg("root", "user-edit"));
  await r.update("root", pkg("root", "1", [["leaf", "read"]]));
  await expect(r.upgradeBatch(id, v2, target, { apply: true })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("edited") });
  await expect(r.upgradeBatch(id, [pkg("another")], source("another", "d"), { apply: true })).rejects.toMatchObject({ status: 409 });
  expect((await r.getToolkitInstallation(id)).status).toBe("active");
  expect(r.get("root")?.version).toBe("1");
});

it("keeps pending approval for a label change and withdraws it before a different session strategy can run", async ctx => {
  const { stateDir } = await registry(ctx);
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0, interactive: true }), client = new DaemonClient({ stateDir, fallback: false });
  try {
    await daemon.start();
    const initial = pkg("gated");
    initial.capabilities[0].safetyLevel = "destructive";
    const first = await install(daemon.registry, [initial]);
    const pending = once(daemon.safetyGuard, "approval:pending", { signal: AbortSignal.timeout(4000) });
    const call = client.call({ packageId: initial.id, capabilityId: "read" });
    void call.catch(() => undefined);
    const [request] = await pending;
    const renamed = { ...initial, name: "New display name" };
    const second = await daemon.registry.upgradeBatch(first, [renamed], source(initial.id, "b"), { apply: true });
    expect(daemon.safetyGuard.listPendingApprovals().map(p => p.id)).toEqual([request.id]);
    await daemon.registry.upgradeBatch(second.installationId!, [{ ...renamed, sessionStrategy: "daemon-pooled" }], source(initial.id, "c"), { apply: true });
    expect(daemon.safetyGuard.activeApprovals).toBe(0);
    expect(daemon.safetyGuard.resolveApproval(request.id, true)).toBe(false);
    expect(await call).toMatchObject({ ok: false, error: expect.stringContaining("changed while the call was pending") });
  } finally { await client.close(); await daemon.close(); }
});

it("stops an in-flight pipeline at the dispatch boundary if its next capability changed during upgrade", async ctx => {
  const r = await registry(ctx), dispatcher = new DriverDispatcher(), guard = new SafetyGuard();
  const flow = pkg("root", "1", [["leaf", "stable"], ["leaf", "read"]]);
  const binding = flow.capabilities.find(cap => cap.id === "flow")!.binding;
  if (binding.type !== "pipeline") throw new Error("Expected a pipeline fixture");
  binding.steps[1].dependsOn = [binding.steps[0].id];
  const id = await install(r, [flow, pkg("leaf")]);
  let arrived!: () => void, resume!: () => void;
  const atSecond = new Promise<void>(done => { arrived = done; }), released = new Promise<void>(done => { resume = done; });
  const request = { packageId: "root", capabilityId: "flow", protocol: "cli" as const };
  const running = callCapability(r, dispatcher, guard, request, { beforeDriverStart: async entry => {
    if (entry.packageId === "leaf" && entry.capabilityId === "read") { arrived(); await released; }
  } });
  try {
    await Promise.race([atSecond, running.then(() => { throw new Error("Call completed before the second step"); })]);
    await r.upgradeBatch(id, [flow, pkg("leaf", "2")], source("root", "b"), { apply: true });
    resume();
    expect(await running).toMatchObject({ ok: false, errorKind: "admission_rejected", output: { completedSteps: ["step0"], failedStep: "step1" } });
    const fresh = await callCapability(r, dispatcher, guard, request);
    expect(fresh).toMatchObject({ ok: true, output: { lastOutput: 2, steps: { step1: 2 } } });
  } finally { resume(); await running.catch(() => undefined); await dispatcher.close(); await guard.close(); }
});

it.for(["before", "after"])("recovers the correct generation if the upgrading process exits %s commit", async (when, ctx) => {
  const r = await registry(ctx), id = await install(r, [pkg("root", "1", [["old", "read"]]), pkg("old")]);
  const group = [pkg("root", "2", [["new", "read"]]), pkg("new")], target = source("root", "b");
  const plan = await r.upgradeBatch(id, group, target);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync,StatementSync } from 'node:sqlite';
    import { PackageRegistry } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const [stateDir,id,mode,data,target,expectedPlanRevision]=process.argv.slice(1);
    const stop=()=>{ process.send('paused');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000); };
    const run=StatementSync.prototype.run;StatementSync.prototype.run=function(...args) {
      const result=run.apply(this,args);
      if(mode==='before' && this.sourceSQL==='DELETE FROM packages WHERE id = ?') stop();
      return result;
    };
    const exec=DatabaseSync.prototype.exec;DatabaseSync.prototype.exec=function(sql) {
      const result=exec.call(this,sql);if(mode==='after' && sql==='COMMIT') stop();return result;
    };
    await new PackageRegistry({stateDir}).upgradeBatch(id,JSON.parse(data),JSON.parse(target),{apply:true,expectedPlanRevision});
  `, r.stateDir, id, when, JSON.stringify(group), JSON.stringify(target), plan.planRevision], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const ended = once(child, "exit");
  try {
    expect((await once(child, "message", { signal: AbortSignal.timeout(5000) }))[0]).toBe("paused");
    expect((await r.loadAll()).map(p => p.id)).toEqual(when === "before" ? ["old", "root"] : ["new", "root"]);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await ended; }
  const cold = new PackageRegistry({ stateDir: r.stateDir });
  expect((await cold.getToolkitInstallation(id)).status).toBe(when === "before" ? "active" : "superseded");
  const result = await cold.upgradeBatch(id, group, target, { apply: true, expectedPlanRevision: plan.planRevision });
  expect(!!result.alreadyApplied).toBe(when === "after");
  expect(await cold.listToolkitInstallations()).toMatchObject([{ id: result.installationId, status: "active" }]);
});
