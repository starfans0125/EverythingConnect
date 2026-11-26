import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
