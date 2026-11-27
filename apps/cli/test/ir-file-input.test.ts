import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
