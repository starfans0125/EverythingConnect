import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it, type TestContext } from "vitest";
import { validateConnectPackage } from "@everything-connect/ir";
import { exportStandalonePackage, verifyStandaloneToolkit } from "../dist/index.js";

const run = promisify(execFile);
const codegen = new URL("../dist/index.js", import.meta.url).href;
const pkg = validateConnectPackage({ irVersion: "2.0", id: "fixture", name: "Fixture", version: "1.0.0", description: "Export fixture",
  sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [] });

async function scratch(ctx: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ec-publish-")));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function codegenWithoutPublisher(root: string): Promise<string> {
  const clean = join(root, "portable-codegen"), installed = fileURLToPath(new URL("..", import.meta.url));
  await mkdir(join(clean, "dist/standalone"), { recursive: true });
  for (const path of ["package.json", "dist/index.js", "dist/standalone/runtime.mjs"]) await copyFile(join(installed, path), join(clean, path));
  await symlink(join(installed, "node_modules"), join(clean, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  return pathToFileURL(join(clean, "dist/index.js")).href;
}

it.for([false, true])("can retry after a writer exits mid-export (pre-existing directory: %s)", async (existing, ctx) => {
  const root = await scratch(ctx);
  const outDir = join(root, "toolkit");
  if (existing) await mkdir(outDir, { mode: 0o750 });
  const mode = existing ? (await stat(outDir)).mode & 0o777 : undefined;
  await expect(run(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const write = fs.writeFile;
    fs.writeFile = async (path, ...args) => {
      await write(path, ...args);
      if (String(path).endsWith("runtime.mjs")) process.exit(71);
    };
    syncBuiltinESMExports();
    const { exportStandalonePackage } = await import(process.argv[1]);
    await exportStandalonePackage(JSON.parse(process.argv[2]), { outDir: process.argv[3], target: "cli" });
  `, codegen, JSON.stringify(pkg), outDir])).rejects.toMatchObject({ code: 71 });
  if (existing) expect(await readdir(outDir)).toEqual([]);
  else await expect(stat(outDir)).rejects.toMatchObject({ code: "ENOENT" });

  await exportStandalonePackage(pkg, { outDir, target: "all" });
  expect((await verifyStandaloneToolkit(outDir)).packageId).toBe(pkg.id);
  if (existing && process.platform !== "win32") expect((await stat(outDir)).mode & 0o777).toBe(mode);
  const config = JSON.parse(await readFile(join(outDir, "schemas/mcp-config.json"), "utf8"));
  expect(config.mcpServers.fixture.args).toEqual([join(outDir, "src/mcp-server.mjs")]);
});

it.for(["staging", "publishing"])("cancels an export during %s and keeps its publication boundary recoverable", async (phase, ctx) => {
  const root = await scratch(ctx), outDir = join(root, "toolkit");
  await mkdir(outDir);
  const script = `
    import fs from 'node:fs/promises';
    import { join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const [lib,pkg,dir,phase] = process.argv.slice(1);
    const stop = new AbortController(), write = fs.writeFile, make = fs.mkdir;
    fs.writeFile = async (file,...args) => {
      const value = await write(file,...args);
      if (phase === 'staging' && String(file).endsWith('runtime.mjs')) stop.abort(new Error('cancel fixture'));
      return value;
    };
    fs.mkdir = async (file,...args) => {
      const value = await make(file,...args);
      if (phase === 'publishing' && file === join(dir,'bin')) stop.abort(new Error('cancel fixture'));
      return value;
    };
    syncBuiltinESMExports();
    const { exportStandalonePackage } = await import(lib);
    await exportStandalonePackage(JSON.parse(pkg), { outDir:dir, target:'cli', signal:stop.signal });
  `;
  await expect(run(process.execPath, ["--input-type=module", "-e", script, codegen, JSON.stringify(pkg), outDir, phase]))
    .rejects.toMatchObject({ stderr: expect.stringContaining("cancel fixture") });
  await expect(stat(join(outDir, "connect.ir.json"))).rejects.toMatchObject({ code: "ENOENT" });
  if (phase === "staging") expect(await readdir(outDir)).toEqual([]);
  else {
    expect(await readdir(outDir)).toContain(".ec-toolkit-pending");
    await run(process.execPath, [fileURLToPath(new URL("../../../apps/cli/dist/index.js", import.meta.url)), "recover-toolkit", outDir]);
    expect((await verifyStandaloneToolkit(outDir)).ok).toBe(true);
  }
  expect(await readdir(root)).toEqual(["toolkit"]);
});

it("publishes a single complete winner when separate processes export into the same empty directory", async ctx => {
  const root = await scratch(ctx);
  const outDir = join(root, "shared");
  await mkdir(outDir);
  const results = await Promise.allSettled(["one", "two", "three"].map(id => run(process.execPath, ["--input-type=module", "-e", `
    const { exportStandalonePackage } = await import(process.argv[1]);
    const pkg = JSON.parse(process.argv[2]);
    await exportStandalonePackage(pkg, { outDir: process.argv[3], target: "all" });
    console.log(pkg.id);
  `, codegen, JSON.stringify({ ...pkg, id }), outDir])));
  const winners = results.filter(r => r.status === "fulfilled");
  expect(winners).toHaveLength(1);
  expect((await verifyStandaloneToolkit(outDir)).packageId).toBe(winners[0].value.stdout.trim());
  await writeFile(join(outDir, "user-note"), "preserve");
  await expect(exportStandalonePackage(pkg, { outDir, target: "cli" })).rejects.toThrow(/empty/);
  expect(await readFile(join(outDir, "user-note"), "utf8")).toBe("preserve");
});

it("preserves a file added to the destination while the toolkit is being assembled", async ctx => {
  const root = await scratch(ctx);
  const outDir = join(root, "edited");
  await mkdir(outDir);
  await expect(run(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs/promises";
    import { join } from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const write = fs.writeFile;
    fs.writeFile = async (path, ...args) => {
      await write(path, ...args);
      if (String(path).endsWith("runtime.mjs")) await write(join(process.argv[3], "user-note"), "keep this");
    };
    syncBuiltinESMExports();
    const { exportStandalonePackage } = await import(process.argv[1]);
    await exportStandalonePackage(JSON.parse(process.argv[2]), { outDir: process.argv[3], target: "cli" });
  `, codegen, JSON.stringify(pkg), outDir])).rejects.toMatchObject({ stderr: expect.stringContaining("empty") });
  expect(await readdir(root)).toEqual(["edited"]);
  expect(await readdir(outDir)).toEqual(["user-note"]);
  expect(await readFile(join(outDir, "user-note"), "utf8")).toBe("keep this");
});

it.for(["installed", "portable"])("preserves a new empty directory created after the last observation in %s mode", async (mode, ctx) => {
  const root = await scratch(ctx), outDir = join(root, "新目标 #"), witness = join(root, "observed.json");
  const lib = mode === "installed" ? codegen : await codegenWithoutPublisher(root);
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const [lib,pkg,target,witness] = process.argv.slice(1), inspect = fs.lstat;
    let misses = 0;
    fs.lstat = async (...args) => {
      try { return await inspect(...args); }
      catch (error) {
        if (error.code === 'ENOENT' && args[0] === target && ++misses === 2) {
          await fs.mkdir(target, {mode:0o750});
          const info = await inspect(target, {bigint:true});
          await fs.writeFile(witness, JSON.stringify([String(info.dev),String(info.ino),String(info.mode)]));
        }
        throw error;
      }
    };
    syncBuiltinESMExports();
    const { exportStandalonePackage } = await import(lib);
    await exportStandalonePackage(JSON.parse(pkg), {outDir:target,target:'cli'});
  `;
  await expect(run(process.execPath, ["--input-type=module", "-e", script, lib, JSON.stringify(pkg), outDir, witness]))
    .rejects.toMatchObject({ stderr: expect.stringMatching(/changed|already exists|occupied/i) });
  const info = await stat(outDir, { bigint: true });
  expect([String(info.dev), String(info.ino), String(info.mode)]).toEqual(JSON.parse(await readFile(witness, "utf8")));
  expect(await readdir(outDir)).toEqual([]);
  if (mode === "portable") {
    const destination = join(root, "available");
    await run(process.execPath, ["--input-type=module", "-e", `
      const { exportStandalonePackage } = await import(process.argv[1]);
      await exportStandalonePackage(JSON.parse(process.argv[2]), {outDir:process.argv[3],target:'cli'});
    `, lib, JSON.stringify(pkg), destination]);
    expect((await verifyStandaloneToolkit(destination)).ok).toBe(true);
    expect((await readdir(destination)).filter(name => name.startsWith(".ec-"))).toEqual([]);
  }
});

it("verifies staged bytes before making the toolkit visible", async ctx => {
  const root = await scratch(ctx);
  const outDir = join(root, "verified");
  await expect(run(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs/promises";
    import { basename } from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const write = fs.writeFile;
    fs.writeFile = (path, data, flags) => write(path, basename(path) === "TOOLS.md" ? "short write" : data, flags);
    syncBuiltinESMExports();
    const { exportStandalonePackage } = await import(process.argv[1]);
    await exportStandalonePackage(JSON.parse(process.argv[2]), { outDir: process.argv[3], target: "cli" });
  `, codegen, JSON.stringify(pkg), outDir])).rejects.toMatchObject({ stderr: expect.stringContaining("TOOLS.md") });
  expect(await readdir(root)).toEqual([]);
});

it("keeps an existing working directory attached to the exported files", async ctx => {
  const root = await scratch(ctx);
  const outDir = join(root, "cwd");
  await mkdir(outDir);
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", `
    import { stat, readdir } from 'node:fs/promises';
    const { exportStandalonePackage } = await import(process.argv[1]);
    const before = await stat('.');
    await exportStandalonePackage(JSON.parse(process.argv[2]), { outDir: '.', target: 'cli' });
    const after = await stat(process.cwd());
    console.log(JSON.stringify({ same: before.dev === after.dev && before.ino === after.ino, names: await readdir('.') }));
  `, codegen, JSON.stringify(pkg)], { cwd: outDir });
  expect(JSON.parse(stdout)).toMatchObject({ same: true, names: expect.arrayContaining(["connect.ir.json", "package-integrity.json"]) });
});

it("finishes interrupted cleanup after publication and preserves edits in the retired stage", async ctx => {
  const root = await scratch(ctx), outDir = join(root, "result");
  await mkdir(outDir);
  const code = `
    import fs from 'node:fs/promises'; import { basename, dirname } from 'node:path'; import { syncBuiltinESMExports } from 'node:module';
    const remove = fs.unlink;
    fs.unlink = async path => {
      await remove(path);
      if (basename(path) === 'runtime.mjs' && basename(dirname(dirname(path))).startsWith('.ec-toolkit-')) process.exit(76);
    };
    syncBuiltinESMExports();
    const { exportStandalonePackage } = await import(process.argv[1]);
    await exportStandalonePackage(JSON.parse(process.argv[2]), { outDir:process.argv[3], target:'cli' });
  `;
  await expect(run(process.execPath, ["--input-type=module", "-e", code, codegen, JSON.stringify(pkg), outDir])).rejects.toMatchObject({ code: 76 });
  const retired = (await readdir(outDir)).find(name => name.startsWith(".ec-toolkit-"))!;
  const edited = join(outDir, retired, "SKILL.md"), extra = join(outDir, retired, "personal-note");
  const saved = await readFile(edited);
  await writeFile(edited, "keep my edit");
  await writeFile(extra, "keep this too");
  const recover = async () => JSON.parse((await run(process.execPath, [fileURLToPath(new URL("../../../apps/cli/dist/index.js", import.meta.url)),
    "recover-toolkit", outDir, "--json"])).stdout);
  expect(await recover()).toMatchObject({ alreadyPublished: true, cleanupWarning: expect.stringContaining(retired) });
  expect(await readFile(edited, "utf8")).toBe("keep my edit");
  expect(await readFile(extra, "utf8")).toBe("keep this too");
  await writeFile(edited, saved); await unlink(extra);
  expect((await recover()).cleanupWarning).toBeUndefined();
  expect((await readdir(outDir)).some(name => name.startsWith(".ec-"))).toBe(false);
  expect((await verifyStandaloneToolkit(outDir)).ok).toBe(true);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("can use a writable destination inside a read-only parent", async ctx => {
  const root = await scratch(ctx);
  const parent = join(root, "protected"), outDir = join(parent, "writable");
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  await chmod(parent, 0o555);
  try {
    const result = await exportStandalonePackage(pkg, { outDir, target: "mcp" });
    expect(result.integrity.packageId).toBe(pkg.id);
    expect(await readdir(parent)).toEqual(["writable"]);
    expect((await readdir(outDir)).filter(name => name.startsWith(".ec-"))).toEqual([]);
  } finally { await chmod(parent, 0o700); }
});

it.for(["link", "copy", "legacy-copy"])("resumes an interrupted in-place %s without replacing the destination", async (method, ctx) => {
  const root = await scratch(ctx);
  const outDir = join(root, "interrupted");
  await mkdir(outDir);
  const initial = await stat(outDir);
  await expect(run(process.execPath, ["--input-type=module", "-e", `
    import fs from 'node:fs/promises';
    import { join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const outDir = process.argv[3], file = join(outDir, 'src/runtime.mjs');
    const link = fs.link, open = fs.open;
    fs.link = async (src, dst) => {
      if (process.argv[4] === 'copy') throw Object.assign(new Error('copy-only fixture'), { code: 'ENOTSUP' });
      await link(src, dst);
      if (dst === file) {
        if (process.platform !== 'win32') process.kill(process.pid, 'SIGKILL');
        process.exit(75);
      }
    };
    fs.open = async (path, ...args) => {
      const handle = await open(path, ...args);
      if (process.argv[4] === 'copy' && path === file) {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async data => { await write(data.subarray(0, 1024)); process.exit(75); };
      }
      return handle;
    };
    syncBuiltinESMExports();
    const { exportStandalonePackage } = await import(process.argv[1]);
    await exportStandalonePackage(JSON.parse(process.argv[2]), { outDir, target: 'cli' });
  `, codegen, JSON.stringify(pkg), outDir, method === "legacy-copy" ? "copy" : method])).rejects.toMatchObject(
    method === "link" && process.platform !== "win32" ? { signal: "SIGKILL" } : { code: 75 });
  await expect(stat(join(outDir, "connect.ir.json"))).rejects.toMatchObject({ code: "ENOENT" });
  if (method !== "link") expect((await stat(join(outDir, "src/runtime.mjs"))).size).toBe(1024);
  if (method === "legacy-copy") {
    const path = join(outDir, ".ec-toolkit-pending", ".ec-publication.json");
    const { root, signature } = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ format: "ec-toolkit-publication/1", root, signature }));
  }
  await expect(exportStandalonePackage({ ...pkg, name: "Changed" }, { outDir, target: "cli" })).rejects.toThrow(/different contents/);
  if (method === "link") {
    const partial = join(outDir, "src/runtime.mjs"), staged = join(outDir, ".ec-toolkit-pending/src/runtime.mjs");
    const originalBytes = await readFile(staged);
    await writeFile(partial, "local edit");
    expect((await stat(staged)).size).toBe(originalBytes.length);
    const copy = join(root, "separate");
    const cli = fileURLToPath(new URL("../../../apps/cli/dist/index.js", import.meta.url));
    await expect(run(process.execPath, [cli, "recover-toolkit", outDir])).rejects.toMatchObject({ stderr: expect.stringContaining("preserved file") });
    await run(process.execPath, [cli, "recover-toolkit", outDir, "--to", copy]);
    expect(await readFile(partial, "utf8")).toBe("local edit");
    expect((await readFile(join(copy, "src/runtime.mjs"))).equals(originalBytes)).toBe(true);
    await writeFile(partial, originalBytes);
    await run(process.execPath, ["--input-type=module", "-e", `
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      fs.mkdtemp = async () => { throw Object.assign(new Error('no space for a second stage'), { code: 'ENOSPC' }); };
      syncBuiltinESMExports();
      const { exportStandalonePackage } = await import(process.argv[1]);
      await exportStandalonePackage(JSON.parse(process.argv[2]), { outDir: process.argv[3], target: 'cli' });
    `, codegen, JSON.stringify(pkg), outDir]);
  } else {
    const recover = () => run(process.execPath, [fileURLToPath(new URL("../../../apps/cli/dist/index.js", import.meta.url)), "recover-toolkit", outDir, "--json"]);
    const note = join(outDir, "src", "user-note");
    await writeFile(note, "keep this");
    await expect(recover()).rejects.toMatchObject({ stderr: expect.stringContaining("user-note") });
    expect(await readFile(note, "utf8")).toBe("keep this");
    const destination = join(root, "recovered");
    await mkdir(destination, { mode: 0o750 });
    const identity = (await stat(destination)).ino;
    const copy = (dir: string) => run(process.execPath, [fileURLToPath(new URL("../../../apps/cli/dist/index.js", import.meta.url)),
      "recover-toolkit", outDir, "--to", dir, "--json"]);
    await expect(copy(join(outDir, "inside"))).rejects.toMatchObject({ stderr: expect.stringContaining("separate directories") });
    expect(JSON.parse((await copy(destination)).stdout)).toMatchObject({ outDir: destination, integrity: { packageId: pkg.id, ok: true } });
    expect(JSON.parse((await copy(destination)).stdout)).toMatchObject({ alreadyPublished: true });
    expect((await stat(destination)).ino).toBe(identity);
    expect(await readFile(note, "utf8")).toBe("keep this");
    expect((await stat(join(outDir, "src/runtime.mjs"))).size).toBe(1024);
    await expect(stat(join(destination, "src/user-note"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse((await run(process.execPath, [join(destination, "scripts/invoke.mjs"), "--check"])).stdout)).toMatchObject({ ok: true });
    await unlink(note);
    const partial = join(outDir, "src/runtime.mjs");
    const originalBytes = await readFile(partial);
    await writeFile(partial, "edited externally");
    await expect(recover()).rejects.toMatchObject({ stderr: expect.stringContaining("preserved file") });
    expect(await readFile(partial, "utf8")).toBe("edited externally");
    await writeFile(partial, originalBytes);
    expect(JSON.parse((await recover()).stdout).integrity).toMatchObject({ packageId: pkg.id, ok: true });
  }
  expect((await verifyStandaloneToolkit(outDir)).packageId).toBe(pkg.id);
  const manifest = join(outDir, "package-integrity.json"), before = await stat(manifest, { bigint: true });
  const repeated = await run(process.execPath, [fileURLToPath(new URL("../../../apps/cli/dist/index.js", import.meta.url)), "recover-toolkit", outDir, "--json"]);
  expect(JSON.parse(repeated.stdout)).toMatchObject({ alreadyPublished: true, integrity: { ok: true, packageId: pkg.id } });
  expect((await stat(manifest, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
  expect((await stat(outDir)).ino).toBe(initial.ino);
  expect((await readdir(outDir)).filter(name => name.startsWith(".ec-"))).toEqual([]);
});
