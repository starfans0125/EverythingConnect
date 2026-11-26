import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "@everything-connect/daemon";
import { exportStandalonePackage } from "@everything-connect/codegen";
import { validateConnectPackage } from "@everything-connect/ir";

const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const run = promisify(execFile);
const source = { irVersion: "2.0", id: "toolkit-input", name: "From file", version: "1.0.0", description: "Standalone conversion",
  sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: false },
  capabilities: [{ id: "version", name: "Version", description: "Node version", safetyLevel: "read-only",
    inputSchema: { type: "object" }, binding: { type: "exec", binary: process.execPath, argsTemplate: ["--version"] }, evidence: [] }] };

it.for([false, true])("imports and invokes a relocated toolkit with guarded CLI retries (daemon %s)", { timeout: 20_000 }, async (online, ctx) => {
  const root = await mkdtemp(join(tmpdir(), "ec-import-cli-")), stateDir = join(root, "state");
  const daemon = online ? new EverythingConnectDaemon({ stateDir, port: 0 }) : undefined;
  ctx.onTestFinished(async () => { await daemon?.close(); await rm(root, { recursive: true, force: true }); });
  await daemon?.start();
  const leaf = validateConnectPackage({ ...source, id: "node-version" });
  const flow = validateConnectPackage({ ...source, id: "workflow", capabilities: [{ ...source.capabilities[0], id: "run", binding: {
    type: "pipeline", steps: [{ id: "version", packageId: leaf.id, capabilityId: "version" }],
  } }] });
  const original = join(root, "original"), kit = join(root, "moved toolkit");
  await exportStandalonePackage(flow, { outDir: original, target: "cli", bundlePackages: [leaf] });
  await rename(original, kit);
  const invoke = async (...args: string[]) => JSON.parse((await run(process.execPath, [cli, ...args, "--json"], {
    cwd: root, env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 10_000,
  })).stdout);
  const plan = await invoke("import-toolkit", "moved toolkit");
  expect(plan).toMatchObject({ applied: false, added: ["node-version", "workflow"], reused: [], integrity: { packageId: "workflow" } });
  if (!online) await expect(readdir(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  const guards = ["--apply", "--if-catalog", plan.beforeRevision, "--if-toolkit", plan.toolkitRevision];
  await exportStandalonePackage(flow, { outDir: original, target: "cli", bundlePackages: [{ ...leaf, name: "Changed dependency" }] });
  await expect(invoke("import-toolkit", original, ...guards)).rejects.toMatchObject({ stderr: expect.stringContaining("Toolkit changed") });
  const applied = await invoke("import-toolkit", "moved toolkit", ...guards);
  expect(applied).toEqual({ ...plan, applied: true, installationId: expect.stringMatching(/^[a-f0-9-]{36}$/) });
  expect(await invoke("import-toolkit", "moved toolkit", ...guards)).toMatchObject({ installationId: applied.installationId, added: [], reused: ["node-version", "workflow"] });
  await rename(kit, join(root, "disconnected"));
  const called = await invoke("call", "workflow", "run");
  expect(called.ok).toBe(true);
  expect(JSON.stringify(called.output.steps.version)).toContain(process.version);
  expect(await invoke("toolkit-installations")).toMatchObject([{ id: applied.installationId, rootId: "workflow" }]);
  expect(await invoke("toolkit-installations", "--limit", "1")).toMatchObject({ items: [{ id: applied.installationId }] });
  expect(await invoke("toolkit-installations", applied.installationId)).toMatchObject({ rootId: "workflow", status: "active" });
  const withdrawal = await invoke("uninstall-toolkit", applied.installationId);
  expect(withdrawal).toMatchObject({ applied: false, removed: ["node-version", "workflow"], retained: [] });
  await expect(invoke("uninstall-toolkit", applied.installationId, "--apply", "--if-plan", "0".repeat(64)))
    .rejects.toMatchObject({ stderr: expect.stringContaining("plan changed") });
  const remove = () => invoke("uninstall-toolkit", applied.installationId, "--apply", "--if-plan", withdrawal.planRevision);
  expect(await remove()).toEqual({ ...withdrawal, applied: true });
  expect(await remove()).toEqual({ ...withdrawal, applied: true, alreadyRemoved: true });
  expect(await invoke("toolkit-installations")).toEqual([]);
  expect(await invoke("toolkit-installations", "--history")).toMatchObject([{ id: applied.installationId, status: "removed" }]);
});

it.for([false, true])("reports a broken receipt with a failing exit code and repairs the reviewed metadata (daemon %s)", { timeout: 15_000 }, async (online, ctx) => {
  const root = await mkdtemp(join(tmpdir(), "ec-cli-repair-")), stateDir = join(root, "state");
  const daemon = online ? new EverythingConnectDaemon({ stateDir, port: 0 }) : undefined;
  const client = new DaemonClient({ stateDir, fallback: !online });
  ctx.onTestFinished(async () => { await client.close(); await daemon?.close(); await rm(root, { recursive: true, force: true }); });
  await daemon?.start();
  const dir = join(root, "kit");
  await exportStandalonePackage(validateConnectPackage(source), { outDir: dir, target: "cli" });
  const id = (await client.importToolkit({ sourceDir: dir, apply: true })).installationId!;
  const db = new DatabaseSync(join(stateDir, "packages", ".ec-imports.sqlite"));
  try { db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(id); } finally { db.close(); }
  if (daemon) {
    const denied = await fetch(daemon.url + "/api/toolkits/verify-installation", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ installationId: id, repair: true }) });
    expect(denied.status).toBe(401); await denied.text();
  }
  const invoke = (...args: string[]) => run(process.execPath, [cli, "verify-installation", id, "--json", ...args], {
    env: { ...process.env, ECONNECT_HOME: stateDir }, cwd: root, timeout: 6000,
  });
  const observed = await invoke().then(() => { throw new Error("Damaged receipt returned a successful exit"); }, (error: { code: number; stdout: string }) => {
    expect(error.code).toBe(1); return JSON.parse(error.stdout);
  });
  await expect(client.uninstallToolkit({ installationId: id })).rejects.toMatchObject({ status: 503, affectedInstallationId: id });
  expect(observed).toMatchObject({ status: "repairable", changes: [{ action: "restore", packageId: source.id }] });
  await expect(client.verifyToolkitInstallation({ installationId: id, repair: true, expectedPlanRevision: "0".repeat(64) })).rejects.toMatchObject({ status: 412 });
  const options = ["--repair", "--if-plan", observed.planRevision];
  expect(JSON.parse((await invoke(...options)).stdout)).toMatchObject({ status: "verified", repaired: true, changes: observed.changes });
  expect(JSON.parse((await invoke(...options)).stdout)).toMatchObject({ status: "verified", repaired: false, changes: [] });
  expect((await client.call({ packageId: source.id, capabilityId: "version" })).ok).toBe(true);
});

it.for([false, true])("recovers from the relocated original toolkit and rechecks the files before committing (daemon %s)", { timeout: 20_000 }, async (online, ctx) => {
  const root = await mkdtemp(join(tmpdir(), "ec-cli-original-")), stateDir = join(root, "state");
  const daemon = online ? new EverythingConnectDaemon({ stateDir, port: 0 }) : undefined;
  const client = new DaemonClient({ stateDir, fallback: !online });
  ctx.onTestFinished(async () => { await client.close(); await daemon?.close(); await rm(root, { recursive: true, force: true }); });
  await daemon?.start();
  const original = join(root, "kit"), moved = join(root, "archive");
  await exportStandalonePackage(validateConnectPackage(source), { outDir: original, target: "cli" });
  const installed = await client.importToolkit({ sourceDir: original, apply: true }), id = installed.installationId!;
  const db = new DatabaseSync(join(stateDir, "packages", ".ec-imports.sqlite"));
  try {
    db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(id);
    db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=?").run(id);
  } finally { db.close(); }
  await rename(original, moved);
  const invoke = (...args: string[]) => run(process.execPath, [cli, "verify-installation", id, "--json", ...args], {
    env: { ...process.env, ECONNECT_HOME: stateDir }, cwd: root, timeout: 6000,
  });
  expect((await client.verifyToolkitInstallation({ installationId: id })).status).toBe("unrecoverable");
  const plan = await invoke("--source", "archive").then(() => { throw new Error("Expected an unresolved receipt"); }, (error: { code: number; stdout: string }) => {
    expect(error.code).toBe(1); return JSON.parse(error.stdout);
  });
  expect(plan).toMatchObject({ status: "repairable", originalToolkit: { toolkitRevision: installed.toolkitRevision, matchedDefinitions: 1, usedForRepair: true } });
  const file = join(moved, "TOOLS.md"), bytes = await readFile(file);
  await writeFile(file, "edited export");
  await expect(client.verifyToolkitInstallation({ installationId: id, sourceDir: moved, repair: true, expectedPlanRevision: plan.planRevision })).rejects.toMatchObject({ status: 422 });
  expect((await client.verifyToolkitInstallation({ installationId: id })).observedCount).toBe(0);
  await writeFile(file, bytes);
  const done = JSON.parse((await invoke("--source", "archive", "--repair", "--if-plan", plan.planRevision)).stdout);
  expect(done).toMatchObject({ status: "verified", repaired: true, changes: plan.changes, planRevision: plan.planRevision });
  expect((await client.call({ packageId: source.id, capabilityId: "version" })).ok).toBe(true);
  await rename(moved, join(root, "disconnected"));
  expect(JSON.parse((await invoke("--source", "archive", "--repair", "--if-plan", plan.planRevision)).stdout))
    .toMatchObject({ status: "verified", repaired: false, alreadyRepaired: true, repairReceipt: done.repairReceipt });
  const saved = JSON.parse((await run(process.execPath, [cli, "repair-receipt", id, plan.planRevision, "--json"], {
    cwd: root, env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 6000,
  })).stdout);
  expect(saved).toMatchObject({ ...done.repairReceipt, changes: plan.changes, originalToolkit: plan.originalToolkit, beforeCount: 0, afterCount: 1 });
  const damage = new DatabaseSync(join(stateDir, "packages", ".ec-imports.sqlite"));
  try { damage.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(id); } finally { damage.close(); }
  await expect(client.verifyToolkitInstallation({ installationId: id, sourceDir: moved, repair: true, expectedPlanRevision: plan.planRevision }))
    .rejects.toMatchObject({ status: 412, affectedInstallationId: id });
  expect(await client.getInstallationRepair(id)).toEqual(saved);
});

it.for([false, true])("backs up a callable installation and restores from a moved file through the CLI (daemon %s)", { timeout: 20_000 }, async (online, ctx) => {
  const root = await mkdtemp(join(tmpdir(), "ec-cli-ownership-")), stateDir = join(root, "state");
  const daemon = online ? new EverythingConnectDaemon({ stateDir, port: 0 }) : undefined;
  const client = new DaemonClient({ stateDir, fallback: !online });
  ctx.onTestFinished(async () => { await client.close(); await daemon?.close(); await rm(root, { recursive: true, force: true }); });
  await daemon?.start();
  const original = join(root, "kit"), moved = join(root, "archived backup.jsonl");
  await exportStandalonePackage(validateConnectPackage(source), { outDir: original, target: "cli" });
  const id = (await client.importToolkit({ sourceDir: original, apply: true })).installationId!;
  const invoke = (...args: string[]) => run(process.execPath, [cli, ...args, "--json"], { cwd: root,
    env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 6000 });
  if (daemon) {
    const denied = await fetch(daemon.url + "/api/toolkits/backup-membership", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ installationId: id, outDir: join(root, "refused") }) });
    expect(denied.status).toBe(401); await denied.text();
    await expect(readdir(join(root, "refused"))).rejects.toMatchObject({ code: "ENOENT" });
  }
  await expect(invoke("backup-installation", id, "--out", "")).rejects.toMatchObject({ code: 1 });
  const saved = JSON.parse((await invoke("backup-installation", id, "--out", "my backups")).stdout);
  expect(saved).toMatchObject({ installationId: id, packageCount: 1, alreadyPresent: false, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect((await client.backupToolkitInstallation({ installationId: id, outDir: join(root, "my backups") })).filePath).toBe(saved.filePath);
  await rename(saved.filePath, moved);
  const db = new DatabaseSync(join(stateDir, "packages", ".ec-imports.sqlite"));
  try {
    db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(id);
    db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=?").run(id);
  } finally { db.close(); }
  const preview = (args: string[]) => invoke("verify-installation", id, ...args).then(() => { throw new Error("Expected pending repair"); },
    (error: { code: number; stdout: string }) => { expect(error.code).toBe(1); return JSON.parse(error.stdout); });
  const evidence = ["--backup", "archived backup.jsonl"];
  const fileOnly = await preview(evidence);
  expect(fileOnly).toMatchObject({ status: "repairable", membershipBackup: { backupRevision: saved.backupRevision, usedForRepair: true } });
  const combined = [...evidence, "--source", "kit"], plan = await preview(combined);
  expect(plan.planRevision).not.toBe(fileOnly.planRevision);
  await expect(client.verifyToolkitInstallation({ installationId: id, backupFile: moved, repair: true, expectedPlanRevision: plan.planRevision }))
    .rejects.toMatchObject({ status: 412 });
  const bytes = await readFile(moved); await writeFile(moved, bytes.subarray(0, 32));
  const apply = ["verify-installation", id, ...combined, "--repair", "--if-plan", plan.planRevision];
  await expect(invoke(...apply)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("backup") });
  await writeFile(moved, bytes);
  const result = JSON.parse((await invoke(...apply)).stdout);
  expect(result).toMatchObject({ repaired: true, status: "verified", membershipBackup: plan.membershipBackup, originalToolkit: plan.originalToolkit });
  await rename(original, join(root, "offline kit")); await rename(moved, join(root, "offline backup"));
  expect(JSON.parse((await invoke(...apply)).stdout)).toMatchObject({ alreadyRepaired: true, repairReceipt: result.repairReceipt });
  expect((await client.getInstallationRepair(id)).membershipBackup).toEqual(plan.membershipBackup);
  expect((await client.call({ packageId: source.id, capabilityId: "version" })).ok).toBe(true);
});

it.for([false, true])("upgrades a callable toolkit and retrieves its receipt without the source (daemon %s)", { timeout: 25_000 }, async (online, ctx) => {
  const root = await mkdtemp(join(tmpdir(), "ec-upgrade-cli-")), stateDir = join(root, "state");
  const daemon = online ? new EverythingConnectDaemon({ stateDir, port: 0 }) : undefined;
  ctx.onTestFinished(async () => { await daemon?.close(); await rm(root, { recursive: true, force: true }); });
  await daemon?.start();
  for (const n of ["one", "two"]) {
    const leaf = validateConnectPackage({ ...source, id: "provider", version: n, capabilities: [{ ...source.capabilities[0], binding: {
      type: "exec", binary: process.execPath, argsTemplate: ["-p", JSON.stringify("release-" + n)],
    } }] });
    const flow = validateConnectPackage({ ...source, id: "report", version: n, capabilities: [{ ...source.capabilities[0], id: "run", binding: {
      type: "pipeline", steps: [{ id: "value", packageId: leaf.id, capabilityId: leaf.capabilities[0].id }],
    } }] });
    await exportStandalonePackage(flow, { outDir: join(root, n), target: "cli", bundlePackages: [leaf] });
  }
  const invoke = async (...args: string[]) => JSON.parse((await run(process.execPath, [cli, ...args, "--json"], {
    cwd: root, env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 10_000,
  })).stdout);
  const original = await invoke("import-toolkit", "one", "--apply");
  const upgrade = (...args: string[]) => invoke("upgrade-toolkit", original.installationId, ...args);
  const preview = await upgrade("two", "--keep-previous");
  expect(preview.updated.map((item: { id: string }) => item.id)).toEqual(["provider", "report"]);
  expect(JSON.stringify((await invoke("call", "report", "run")).output)).toContain("release-one");
  await expect(upgrade("one", "--apply", "--if-toolkit", preview.toolkitRevision)).rejects.toMatchObject({ stderr: expect.stringContaining("changed since preview") });
  const guards = ["--apply", "--keep-previous", "--if-toolkit", preview.toolkitRevision, "--if-plan", preview.planRevision];
  const done = await upgrade("two", ...guards);
  expect(done).toEqual({ ...preview, applied: true, installationId: expect.any(String) });
  await rename(join(root, "two"), join(root, "moved"));
  expect(JSON.stringify((await invoke("call", "report", "run")).output)).toContain("release-two");
  expect(await upgrade("two", ...guards)).toEqual({ ...done, alreadyApplied: true });
  expect(await upgrade()).toEqual({ ...done, alreadyApplied: true });
  await expect(upgrade("--if-plan", "0".repeat(64))).rejects.toMatchObject({ stderr: expect.stringContaining("different plan revision") });
  expect(await invoke("toolkit-installations")).toMatchObject([{ id: done.installationId, rootId: "report" }]);
  const point = () => invoke("rollback-point", done.installationId);
  const rollback = (...args: string[]) => invoke("rollback-toolkit", done.installationId, ...args);
  expect(await point()).toMatchObject({ previousInstallationId: original.installationId, packageCount: 2, retained: true });
  if (online) {
    const denied = await fetch(daemon!.url + "/api/toolkits/installations/" + done.installationId + "/rollback-point", { method: "DELETE" });
    expect(denied.status).toBe(401); await denied.text();
    expect(await invoke("rollback-point", done.installationId, "--discard")).toMatchObject({ discarded: true });
    await expect(rollback()).rejects.toMatchObject({ stderr: expect.stringContaining("original toolkit directory") });
  } else await rename(join(root, "one"), join(root, "archived"));
  const from = online ? ["one"] : [];
  const review = await rollback(...from);
  expect(review).toMatchObject({ restoresInstallationId: original.installationId, applied: false, toolkitRevision: original.toolkitRevision });
  const conditions = ["--apply", "--if-plan", review.planRevision, "--if-toolkit", review.toolkitRevision];
  const restored = await rollback(...from, ...conditions);
  expect([original.installationId, done.installationId]).not.toContain(restored.installationId);
  expect(JSON.stringify((await invoke("call", "report", "run")).output)).toContain("release-one");
  if (online) await rename(join(root, "one"), join(root, "archived"));
  expect(await rollback(...from, ...conditions)).toEqual({ ...restored, alreadyApplied: true });
  expect((await point()).retained).toBe(false);
});

it.skipIf(process.platform === "win32")("propagates a CLI termination to an active HTTP export and removes its unpublished stage", async () => {
  const root = await mkdtemp(join(tmpdir(), "ec-cancel-toolkit-")), stateDir = join(root, "state");
  const output = join(root, "output"), hook = join(root, "pause-write.mjs");
  const client = new DaemonClient({ stateDir });
  const env = { ...process.env, ECONNECT_HOME: stateDir };
  try {
    await mkdir(output);
    await client.register(source);
    await writeFile(hook, `
      import fs from 'node:fs/promises'; import { writeFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const write = fs.writeFile;
      fs.writeFile = async (file, data, options) => {
        if (String(file).endsWith('/src/runtime.mjs')) {
          writeFileSync(${JSON.stringify(join(root, "staged"))}, 'ready');
          await new Promise(resolve => {
            const timer = setTimeout(resolve, 4000);
            const stop = () => { clearTimeout(timer); writeFileSync(${JSON.stringify(join(root, "aborted"))}, 'stopped'); resolve(); };
            if (options?.signal?.aborted) stop(); else options?.signal?.addEventListener('abort', stop, { once: true });
          });
        }
        return write(file, data, options);
      };
      syncBuiltinESMExports();
    `);
    const server = spawn(process.execPath, ["--import", hook, cli, "serve", "daemon", "--port", "0"], { env, stdio: "ignore" });
    const stopped = once(server, "exit");
    try {
      await expect.poll(() => client.health(), { timeout: 4000 }).toMatchObject({ ok: true });
      const exporter = spawn(process.execPath, [cli, "export", source.id, "--out", join(output, "result")], { env, stdio: "ignore" });
      const exited = once(exporter, "exit");
      try {
        await expect.poll(() => readFile(join(root, "staged"), "utf8").catch(() => ""), { timeout: 4000 }).toBe("ready");
        exporter.kill("SIGTERM");
        expect(await exited).toEqual([143, null]);
        await expect.poll(() => readFile(join(root, "aborted"), "utf8").catch(() => "")).toBe("stopped");
        await expect.poll(() => readdir(output)).toEqual([]);
        expect(await client.health()).toMatchObject({ ok: true });
      } finally { if (exporter.exitCode === null && exporter.signalCode === null) exporter.kill("SIGKILL"); await exited; }
    } finally { if (server.exitCode === null && server.signalCode === null) server.kill("SIGTERM"); await stopped; }
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
}, 15_000);

it.for(["direct", "HTTP"])("exports the raw conversion with --no-save and preserves a same-ID registry entry in %s mode", { timeout: 20_000 }, async (mode, ctx) => {
  const root = await mkdtemp(join(tmpdir(), "ec-toolkit-cli-"));
  const stateDir = join(root, "state");
  const client = new DaemonClient({ stateDir });
  const daemon = mode === "HTTP" ? new EverythingConnectDaemon({ stateDir, port: 0 }) : undefined;
  ctx.onTestFinished(async () => { await client.close(); await daemon?.close(); await rm(root, { recursive: true, force: true }); });
  await daemon?.start();
  const file = join(root, "source.json");
  await writeFile(file, JSON.stringify(source));
  const toolkit = async (target: string, name: string, ...options: string[]) => {
    const { stdout } = await run(process.execPath, [cli, "toolkit", target, "--out", join(root, name), "--target", "cli", "--json", ...options],
      { cwd: root, env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 10_000 });
    return JSON.parse(stdout);
  };
  const detached = await toolkit(file, "absolute path", "--no-save");
  expect(detached).toMatchObject({ packageId: source.id, configFingerprint: detached.integrity.configFingerprint, integrity: { ok: true } });
  expect(await client.listPackages()).toEqual([]);
  await client.register({ ...source, name: "From registry" });
  const unregistered = await toolkit("source.json", "relative", "--no-save");
  const registered = await toolkit(source.id, "by-id");
  const exportedName = async (dir: string) => JSON.parse(await readFile(join(dir, "connect.ir.json"), "utf8")).name;
  expect(await exportedName(unregistered.outDir)).toBe("From file");
  expect(await exportedName(registered.outDir)).toBe("From registry");
  expect((await client.getPackage(source.id))?.name).toBe("From registry");
  await mkdir(join(root, "occupied"));
  await writeFile(join(root, "occupied", "note"), "user file");
  await expect(toolkit(file, "occupied")).rejects.toMatchObject({ stderr: expect.stringContaining("empty") });
  expect((await client.getPackage(source.id))?.name).toBe("From registry");
  expect(await readFile(join(root, "occupied", "note"), "utf8")).toBe("user file");
  await expect(client.convert({ target: file, cwd: root, register: true, replace: false, exportOutDir: join(root, "conflict") }))
    .rejects.toMatchObject({ status: 409, message: expect.stringContaining("Package registration failed") });
  expect(JSON.parse((await run(process.execPath, [cli, "check-package", join(root, "conflict"), "--json"])).stdout).ok).toBe(true);
  await toolkit(file, "saved");
  expect((await client.getPackage(source.id))?.name).toBe("From file");
});
