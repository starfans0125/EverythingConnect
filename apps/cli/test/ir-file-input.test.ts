import { execFile } from "node:child_process";
import { link, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { PackageRegistry } from "@everything-connect/daemon";
import { expect, it } from "vitest";

it("rejects damaged IR across compilation, registration and catalog refresh, then admits the repaired file", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-utf8-ir-")), stateDir = join(root, "state");
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, ECONNECT_HOME: stateDir } });
  const pkg = { irVersion: "2.0", id: "notes", name: "笔记�", description: "", version: "1", sourceType: "custom",
    sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [] };
  const file = join(root, "notes.json"), out = join(root, "out.json");
  const valid = Buffer.from("\ufeff" + JSON.stringify(pkg)), damaged = Buffer.from(valid);
  damaged[damaged.indexOf("笔记")] = 0xff;
  await writeFile(file, damaged); await writeFile(out, "original");
  await expect(run("compile", file, "--out", out)).rejects.toMatchObject({ stderr: expect.stringMatching(/UTF-8/i) });
  expect(await readFile(out, "utf8")).toBe("original");
  await expect(run("register", file)).rejects.toMatchObject({ stderr: expect.stringMatching(/UTF-8/i) });
  const registry = new PackageRegistry({ stateDir });
  await registry.register({ ...pkg, id: "healthy" });
  await writeFile(join(registry.packagesDir, "notes.json"), damaged);
  await registry.refresh();
  expect(registry.list().map(row => row.id)).toEqual(["healthy"]);
  expect(registry.listQuarantined()).toMatchObject([{ filename: "notes.json", reason: expect.stringMatching(/UTF-8/) }]);
  await writeFile(join(registry.packagesDir, "notes.json"), valid);
  await registry.refresh();
  expect(registry.listQuarantined()).toEqual([]);
  expect(registry.get("notes")?.name).toBe(pkg.name);
  await writeFile(file, valid);
  expect(JSON.parse((await run("compile", file, "--json")).stdout).package.name).toBe(pkg.name);
  await run("register", file, "--replace");
}, 20_000);

it("checks canonical JSON and YAML outputs without creating or rewriting them", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-compile-check-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "input.json"), out = join(root, "out.json");
  await writeFile(source, JSON.stringify({ irVersion: "1.0", id: "notes", name: "笔记", description: "", version: "1",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [] }));
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [fileURLToPath(new URL("../dist/index.js", import.meta.url)),
    "compile", ...args], { env: { ...process.env, ECONNECT_HOME: root } });
  const check = (...flags: string[]) => run(source, "--out", out, "--check", "--json", ...flags);
  await expect(check()).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"missing"') });
  await expect(readFile(out)).rejects.toMatchObject({ code: "ENOENT" });
  await run(source, "--out", out);
  const before = await stat(out, { bigint: true });
  expect(JSON.parse((await check()).stdout)).toMatchObject({ status: "current", format: "json", path: out });
  expect((await stat(out, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
  const edited = (await readFile(out, "utf8")).replace("notes", "votes");
  await writeFile(out, edited);
  await expect(check()).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"outdated"') });
  expect(await readFile(out, "utf8")).toBe(edited);
  await run(source, "--yaml", "--out", out);
  expect(JSON.parse((await check("--yaml")).stdout)).toMatchObject({ status: "current", format: "yaml" });
  expect((await run(out, "--check", "--yaml")).stdout).toContain("current  ");
}, 20_000);

it("preserves a previous output on a mid-write failure and replaces only the selected hard link", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-compile-publish-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "input.json"), out = join(root, "out.json"), prior = join(root, "prior.json"), hook = join(root, "interrupt.mjs");
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const input = JSON.stringify({ irVersion: "1.0", id: "notes", name: "笔记", description: "", version: "1",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [] });
  await writeFile(source, input); await writeFile(out, "saved output", { mode: 0o640 }); await link(out, prior);
  await writeFile(hook, `
    import fs from 'node:fs/promises';import {basename} from 'node:path';import {syncBuiltinESMExports} from 'node:module';
    const open=fs.open;
    fs.open=async function(path,...args){
      const f=await open(path,...args);
      if(basename(path).startsWith('.ec-compile-')) f.writeFile=async()=>{await f.write('partial');throw Error('injected write interruption')};
      return f;
    };
    syncBuiltinESMExports();
  `);
  const run = promisify(execFile);
  await expect(run(process.execPath, ["--import", pathToFileURL(hook).href, cli, "compile", source, "--out", out]))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("injected write interruption") });
  expect(await readFile(out, "utf8")).toBe("saved output");
  expect((await readdir(root)).some(name => name.startsWith(".ec-compile-"))).toBe(false);
  const mode = (await stat(out)).mode & 0o777;
  await run(process.execPath, [cli, "compile", source, "--out", out]);
  expect(JSON.parse(await readFile(out, "utf8")).name).toBe("笔记");
  expect(await readFile(prior, "utf8")).toBe("saved output");
  expect((await stat(out)).mode & 0o777).toBe(mode);
  await run(process.execPath, [cli, "compile", source, "--out", source]);
  expect(JSON.parse(await readFile(source, "utf8")).irVersion).toBe("2.0");
}, 20_000);

it("publishes through a dangling relative symlink without replacing the link", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-compile-alias-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const alias = join(root, "alias.json"), source = join(root, "input.json");
  try { await symlink("target.json", alias, "file"); }
  catch (error) { if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return ctx.skip(); throw error; }
  await writeFile(source, JSON.stringify({ irVersion: "2.0", id: "notes", name: "Notes", description: "", version: "1",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [] }));
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  await promisify(execFile)(process.execPath, [cli, "compile", source, "--out", alias]);
  expect(await readlink(alias)).toBe("target.json");
  expect(JSON.parse(await readFile(join(root, "target.json"), "utf8")).id).toBe("notes");
});

it("publishes a new output exclusively when another writer arrives at the last step", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-compile-create-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "input.json"), out = join(root, "generated.json"), hook = join(root, "race.mjs");
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url)), run = promisify(execFile);
  await writeFile(source, JSON.stringify({ irVersion: "2.0", id: "notes", name: "Notes", description: "", version: "1",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [] }));
  await writeFile(hook, `
    import fs from 'node:fs/promises';import {basename} from 'node:path';import {syncBuiltinESMExports} from 'node:module';
    for(const op of ['rename','link']){const action=fs[op];fs[op]=async(from,to)=>{
      if(basename(to)==='generated.json')await fs.writeFile(to,'other writer',{flag:'wx'});return action(from,to);
    }}syncBuiltinESMExports();
  `);
  await expect(run(process.execPath, ["--import", pathToFileURL(hook).href, cli, "compile", source, "--out", out]))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("already exists") });
  expect(await readFile(out, "utf8")).toBe("other writer");
  await expect(run(process.execPath, [cli, "compile", source, "--out", out, "--create-only"])).rejects.toMatchObject({ code: 1 });
  expect(await readFile(out, "utf8")).toBe("other writer");
  await rm(out);
  await run(process.execPath, [cli, "compile", source, "--out", out, "--create-only"]);
  expect(JSON.parse(await readFile(out, "utf8")).id).toBe("notes");
  expect((await readdir(root)).some(n => n.startsWith(".ec-compile-"))).toBe(false);
}, 20_000);

it("keeps an edit to the source made after compilation has started", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-compile-source-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source.json"), output = join(root, "existing.json"), hook = join(root, "edit.mjs");
  const pkg = { irVersion: "2.0", id: "notes", name: "Before", description: "", version: "1", sourceType: "custom",
    sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [] };
  await writeFile(hook, `
    import fs from 'node:fs/promises';import {basename} from 'node:path';import {syncBuiltinESMExports} from 'node:module';
    const open=fs.open;fs.open=async function(path,...args){const file=await open(path,...args);
      if(basename(path).startsWith('.ec-compile-'))await fs.writeFile(process.env.EC_SOURCE_EDIT, 'edited by another writer');
      return file;
    };syncBuiltinESMExports();`);
  for (const destination of [source, output]) {
    await writeFile(source, JSON.stringify(pkg)); await writeFile(output, "previous output");
    const args = ["--import", pathToFileURL(hook).href, fileURLToPath(new URL("../dist/index.js", import.meta.url)), "compile", source, "--out", destination];
    await expect(promisify(execFile)(process.execPath, args, { env: { ...process.env, EC_SOURCE_EDIT: source } }))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("input changed") });
    expect(await readFile(source, "utf8")).toBe("edited by another writer");
    expect(await readFile(output, "utf8")).toBe("previous output");
    expect((await readdir(root)).some(n => n.startsWith(".ec-compile-"))).toBe(false);
  }
}, 20_000);
