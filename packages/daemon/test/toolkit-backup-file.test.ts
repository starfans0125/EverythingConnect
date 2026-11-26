import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, it, type TestContext } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { EverythingConnectControlMcpServer, PackageRegistry } from "../dist/index.js";

const run = promisify(execFile), lib = new URL("../dist/index.js", import.meta.url).href;
const pkg = (id: string) => ({ irVersion: "2.0", id, name: id, version: "1", description: "private fixture text",
  sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [] });

async function fixture(ctx: TestContext, count = 2) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ec-backup-file-")));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, "state"), dir = join(root, "backups"), registry = new PackageRegistry({ stateDir });
  const packages = Array.from({ length: count }, (_, i) => pkg("p" + i));
  const id = (await registry.registerBatch(packages, { source: { rootId: "p0", toolkitRevision: "1".repeat(64) } })).installationId!;
  const db = new DatabaseSync(join(registry.packagesDir, ".ec-imports.sqlite"));
  ctx.onTestFinished(() => db.close());
  return { registry, root, stateDir, dir, db, id };
}

it("concurrently publishes a complete private file and reuses its identical bytes in a read-only directory", async ctx => {
  const { registry, id, dir } = await fixture(ctx);
  const [a, b] = await Promise.all([registry.backupToolkitInstallation(id, dir), registry.backupToolkitInstallation(id, dir)]);
  expect(a.filePath).toBe(b.filePath);
  expect([a.alreadyPresent, b.alreadyPresent].sort()).toEqual([false, true]);
  expect(await readdir(dir)).toEqual([basename(a.filePath)]);
  const raw = await readFile(a.filePath);
  expect(raw.length).toBe(a.bytes);
  expect(createHash("sha256").update(raw).digest("hex")).toBe(a.sha256);
  const text = raw.toString("utf8"), lines = text.trimEnd().split("\n").map(line => JSON.parse(line));
  expect(text).not.toContain("private fixture text");
  expect(text.endsWith("\n")).toBe(true);
  expect(lines).toMatchObject([{ format: "everythingconnect.installation-membership/1", installationId: id, packageCount: 2 },
    { id: "p0", origin: id }, { id: "p1", origin: id }, { backupRevision: a.backupRevision }]);
  if (process.platform !== "win32") {
    expect((await stat(a.filePath)).mode & 0o077).toBe(0);
    await chmod(dir, 0o500);
    try { expect(await registry.backupToolkitInstallation(id, dir)).toEqual({ ...a, alreadyPresent: true }); }
    finally { await chmod(dir, 0o700); }
  }
});

it("preserves occupied names, never reads through file symlinks and reuses the complete neighbor", async ctx => {
  const { registry, id, root, dir } = await fixture(ctx);
  const saved = await registry.backupToolkitInstallation(id, dir), other = join(root, "original.jsonl");
  await rename(saved.filePath, other);
  if (process.platform === "win32") await mkdir(saved.filePath);
  else await symlink(other, saved.filePath);
  await expect(registry.verifyToolkitInstallation(id, { backupFile: saved.filePath })).rejects.toMatchObject({ status: 422 });
  const neighbor = saved.filePath.replace(/\.jsonl$/, "-1.jsonl");
  await writeFile(neighbor, "user data");
  const written = await registry.backupToolkitInstallation(id, dir);
  expect(written).toMatchObject({ alreadyPresent: false, filePath: saved.filePath.replace(/\.jsonl$/, "-2.jsonl"), sha256: saved.sha256 });
  expect(await readFile(neighbor, "utf8")).toBe("user data");
  expect(await readFile(other)).toEqual(await readFile(written.filePath));
  expect((await registry.backupToolkitInstallation(id, dir)).alreadyPresent).toBe(true);
});

it.for([false, true])("rechecks a concurrent hard-link publication during staging cleanup (content edited: %s)", async (edited, ctx) => {
  const { root, id, stateDir, dir } = await fixture(ctx);
  const source = join(root, "check-links");
  await writeFile(source, "fixture");
  try { await link(source, join(root, "check-peer")); }
  catch (error) {
    if (["ENOTSUP", "EOPNOTSUPP", "EPERM", "EACCES", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) return ctx.skip();
    throw error;
  }
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs/promises"; import cp from "node:child_process";
    import { basename, join } from "node:path"; import { syncBuiltinESMExports } from "node:module";
    const [lib, stateDir, id, dir, mode] = process.argv.slice(1), open = fs.open, unlink = fs.unlink, execFile = cp.execFile;
    const cleaning = Promise.withResolvers(), reading = Promise.withResolvers(), removed = Promise.withResolvers();
    let paused = false, secondStarted = false;
    cp.execFile = (bin, ...args) => bin.includes("ec-publish-directory")
      ? args.at(-1)(Object.assign(new Error("portable fixture"), { code: 3 })) : execFile(bin, ...args);
    fs.unlink = async path => {
      if (!paused && basename(path).startsWith(".ec-membership-")) {
        paused = true; cleaning.resolve(); await reading.promise; await unlink(path);
        if (mode === "edit") {
          const destination = join(dir, (await fs.readdir(dir)).find(name => name.endsWith(".jsonl")));
          await fs.writeFile(destination, Buffer.alloc((await fs.stat(destination)).size, 65));
        }
        removed.resolve(); return;
      }
      return unlink(path);
    };
    fs.open = async (path, ...args) => {
      const file = await open(path, ...args);
      if (secondStarted && String(path).endsWith(".jsonl") && typeof args[0] === "number") {
        const read = file.read.bind(file);
        file.read = async (...args) => { reading.resolve(); await removed.promise; return read(...args); };
      }
      return file;
    };
    syncBuiltinESMExports();
    const { PackageRegistry } = await import(lib), r = new PackageRegistry({ stateDir });
    const first = r.backupToolkitInstallation(id, dir);
    await cleaning.promise; secondStarted = true;
    const [a, b] = await Promise.all([first, r.backupToolkitInstallation(id, dir)]);
    console.log(JSON.stringify([a, b]));
  `, lib, stateDir, id, dir, edited ? "edit" : "same"], { timeout: 6000 });
  const [first, second] = JSON.parse(stdout);
  expect(first.alreadyPresent).toBe(false);
  if (edited) {
    expect(second).toEqual({ ...first, filePath: first.filePath.replace(/\.jsonl$/, "-1.jsonl") });
    expect(await readFile(first.filePath, "utf8")).toBe("A".repeat(first.bytes));
    expect(createHash("sha256").update(await readFile(second.filePath)).digest("hex")).toBe(first.sha256);
  } else {
    expect(second).toEqual({ ...first, alreadyPresent: true });
    expect(await readdir(dir)).toEqual([basename(first.filePath)]);
  }
});

it("checks the complete moved file against this installation before repair and replays after it is removed", async ctx => {
  const { registry, root, stateDir, dir, db, id } = await fixture(ctx);
  const saved = await registry.backupToolkitInstallation(id, dir), moved = join(root, "portable.jsonl");
  await rename(saved.filePath, moved);
  const raw = await readFile(moved), lines = raw.toString("utf8").trimEnd().split("\n");
  const foreign = (await registry.registerBatch([pkg("second")], { source: { rootId: "second", toolkitRevision: "2".repeat(64) } })).installationId!;
  await expect(registry.verifyToolkitInstallation(foreign, { backupFile: moved })).rejects.toMatchObject({ status: 409 });
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(id);
  db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=?").run(id);
  const cold = new PackageRegistry({ stateDir }), damaged = join(root, "damaged.jsonl");
  for (const bytes of [raw.subarray(0, raw.length - 10), raw.subarray(0, lines[0].length), raw.toString() + "{}\n",
    [lines[0], lines[2], lines[1], lines[3]].join("\n"), raw.toString().replace('"added":1', '"added":0'),
    Buffer.concat([Buffer.from(lines[0] + "\n"), Buffer.from([0xff])]), "a".repeat(65537)]) {
    await writeFile(damaged, bytes);
    await expect(cold.verifyToolkitInstallation(id, { backupFile: damaged, repair: true })).rejects.toMatchObject({ status: 422 });
  }
  expect(db.prepare("SELECT COUNT(*) AS n FROM toolkit_members WHERE installation_id=?").get(id)?.n).toBe(0);
  const freshDir = join(root, "unwritten");
  await expect(cold.backupToolkitInstallation(id, freshDir)).rejects.toMatchObject({ status: 503 });
  await expect(cold.backupToolkitInstallation(randomUUID(), freshDir)).rejects.toMatchObject({ status: 404 });
  await expect(lstat(freshDir)).rejects.toMatchObject({ code: "ENOENT" });
  const plan = await cold.verifyToolkitInstallation(id, { backupFile: moved });
  expect(plan).toMatchObject({ status: "repairable", membershipBackup: { backupRevision: saved.backupRevision, usedForRepair: true, matchedMembers: 2 } });
  const apply = { backupFile: moved, repair: true, expectedPlanRevision: plan.planRevision };
  const done = await cold.verifyToolkitInstallation(id, apply);
  expect(done.repaired).toBe(true);
  await rename(moved, join(root, "archived"));
  expect(await cold.verifyToolkitInstallation(id, apply)).toMatchObject({ alreadyRepaired: true, repairReceipt: done.repairReceipt });
  expect((await cold.getInstallationRepair(id)).membershipBackup).toEqual(plan.membershipBackup);
});

it("rejects replacement and growth during a bounded read and observes cancellation before the next block", async ctx => {
  const { registry, id, dir, stateDir } = await fixture(ctx, 520);
  const saved = await registry.backupToolkitInstallation(id, dir);
  expect(saved.bytes).toBeGreaterThan(65536);
  for (const mode of ["replace", "abort", "append"]) {
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const [lib, stateDir, id, path, mode] = process.argv.slice(1), original = fs.open, stop = new AbortController();
      let reads = 0, bytes = 0;
      fs.open = async (p, ...args) => {
        const handle = await original(p, ...args);
        if (p === path) {
          const read = handle.read.bind(handle);
          handle.read = async (...args) => {
            const result = await read(...args);
            bytes += result.bytesRead;
            if (++reads === 1 && mode === "replace") { await fs.rename(path, path + ".old"); await fs.copyFile(path + ".old", path); }
            if (reads === 1 && mode === "abort") stop.abort();
            if (reads === 1 && mode === "append") await fs.appendFile(path, Buffer.alloc(65536, 32));
            return result;
          };
        }
        return handle;
      };
      syncBuiltinESMExports();
      const { PackageRegistry } = await import(lib);
      await new PackageRegistry({ stateDir }).verifyToolkitInstallation(id, { backupFile: path, signal: stop.signal })
        .then(() => console.log("accepted"), e => console.log(JSON.stringify({ error: e.status ?? e.name, reads, bytes })));
    `, lib, stateDir, id, saved.filePath, mode]);
    expect(JSON.parse(stdout)).toMatchObject(mode === "abort" ? { error: "AbortError", reads: 1 } : { error: 422, bytes: saved.bytes });
  }
});

it("preserves an interrupted exclusive copy and retries without the native helper or hard links", async ctx => {
  const { registry, id, dir, stateDir } = await fixture(ctx);
  const script = `
    import fs from "node:fs/promises"; import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const [lib, stateDir, id, dir, mode] = process.argv.slice(1);
    const open = fs.open, execFile = cp.execFile;
    cp.execFile = (file, ...args) => {
      if (!file.includes("ec-publish-directory")) return execFile(file, ...args);
      args.at(-1)(Object.assign(new Error("fixture"), { code: 3 }));
    };
    fs.link = async () => { throw Object.assign(new Error("fixture"), { code: "ENOTSUP" }); };
    fs.open = async (path, ...args) => {
      const handle = await open(path, ...args);
      if (mode === "interrupt" && String(path).endsWith(".jsonl") && args[0] === "wx") {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async data => { await write(data.subarray(0, 97)); process.exit(73); };
      }
      return handle;
    };
    syncBuiltinESMExports();
    const { PackageRegistry } = await import(lib);
    console.log(JSON.stringify(await new PackageRegistry({ stateDir }).backupToolkitInstallation(id, dir)));
  `;
  const invoke = (mode: string) => run(process.execPath, ["--input-type=module", "-e", script, lib, stateDir, id, dir, mode]);
  await expect(invoke("interrupt")).rejects.toMatchObject({ code: 73 });
  const partial = join(dir, (await readdir(dir)).find(p => p.endsWith(".jsonl"))!);
  expect((await stat(partial)).size).toBe(97);
  if (process.platform !== "win32") expect(await readdir(dir)).toEqual([basename(partial)]);
  await expect(registry.verifyToolkitInstallation(id, { backupFile: partial })).rejects.toMatchObject({ status: 422 });
  const retry = JSON.parse((await invoke("retry")).stdout);
  expect(retry).toMatchObject({ alreadyPresent: false, filePath: partial.replace(/\.jsonl$/, "-1.jsonl") });
  expect((await registry.verifyToolkitInstallation(id, { backupFile: retry.filePath })).status).toBe("verified");
  expect((await stat(partial)).size).toBe(97);
  expect(JSON.parse((await invoke("retry")).stdout)).toMatchObject({ filePath: retry.filePath, alreadyPresent: true });
});

it("resolves MCP paths in the configured directory and reserves file writes and repair for writable sessions", async ctx => {
  const { root, stateDir, id, db } = await fixture(ctx);
  const open = async (readOnly: boolean) => {
    const server = new EverythingConnectControlMcpServer({ stateDir, readOnly, driverContext: { cwd: root } });
    const client = new Client({ name: "backup-test", version: "1" }), [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b); await client.connect(a);
    ctx.onTestFinished(async () => { await client.close(); await server.close(); });
    return async (name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: { installationId: id, ...args } });
      const text = Array.isArray(reply.content) && reply.content.find(item => item.type === "text")?.text;
      if (reply.isError) throw new Error(text);
      return JSON.parse(text);
    };
  };
  const read = await open(true), write = await open(false);
  await expect(read("ec_backup_toolkit_installation", { outDir: "not created" })).rejects.toThrow(/read.only/i);
  await expect(lstat(join(root, "not created"))).rejects.toMatchObject({ code: "ENOENT" });
  const saved = await write("ec_backup_toolkit_installation", { outDir: "mcp backups" });
  expect(saved.filePath).toBe(join(root, "mcp backups", basename(saved.filePath)));
  await rename(saved.filePath, join(root, "relocated.jsonl"));
  db.prepare("DELETE FROM toolkit_members WHERE installation_id=?").run(id);
  db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=?").run(id);
  const args = { backupFile: "relocated.jsonl" }, verify = "ec_verify_toolkit_installation";
  const plan = await read(verify, args);
  expect(plan).toMatchObject({ status: "repairable", membershipBackup: { backupRevision: saved.backupRevision } });
  const apply = { ...args, repair: true, expectedPlanRevision: plan.planRevision };
  await expect(read(verify, apply)).rejects.toThrow(/read.only/i);
  expect(await write(verify, apply)).toMatchObject({ repaired: true, membershipBackup: plan.membershipBackup });
  expect(await read("ec_get_installation_repair", {})).toMatchObject({ planRevision: plan.planRevision, membershipBackup: plan.membershipBackup });
});
