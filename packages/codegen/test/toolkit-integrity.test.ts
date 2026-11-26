import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, type TestContext } from "vitest";
import { validateConnectPackage } from "@everything-connect/ir";
import { exportStandalonePackage, readVerifiedToolkitCatalog, verifyStandaloneToolkit, type StandaloneIntegrityManifest } from "../dist/index.js";

const pkg = validateConnectPackage({ irVersion: "2.0", id: "check", name: "Check", version: "1.0.0", description: "Offline fixture",
  sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [] });
async function toolkit(ctx: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ec-integrity-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const { outDir } = await exportStandalonePackage(pkg, { outDir: join(root, "kit"), target: "all" });
  const manifestPath = join(outDir, "package-integrity.json");
  const manifest: StandaloneIntegrityManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  return { outDir, manifest, save: () => writeFile(manifestPath, JSON.stringify(manifest)) };
}

it("hashes large assets incrementally and rejects a mismatched size before reading payload bytes", async ctx => {
  const { outDir, manifest, save } = await toolkit(ctx);
  const data = Buffer.alloc(2 * 1024 * 1024 + 17, 42);
  await writeFile(join(outDir, "sample.bin"), data);
  manifest.files["sample.bin"] = { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex"), executable: false };
  await save();
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename, join } from 'node:path';
    const open = fs.open;
    let whole = 0, bytes = 0, largest = 0;
    fs.open = async (path, ...args) => {
      const file = await open(path, ...args);
      if (basename(path) === 'sample.bin') {
        const read = file.read.bind(file), readFile = file.readFile.bind(file);
        file.readFile = (...args) => { whole++; return readFile(...args); };
        file.read = async (...args) => {
          const result = await read(...args); bytes += result.bytesRead; largest = Math.max(largest, result.bytesRead); return result;
        };
      }
      return file;
    };
    syncBuiltinESMExports();
    const { verifyStandaloneToolkit } = await import(process.argv[1]);
    const dir = process.argv[2];
    await verifyStandaloneToolkit(dir);
    const success = { whole, bytes, largest };
    await fs.truncate(join(dir, 'sample.bin'), 91);
    whole = bytes = 0;
    const failure = await verifyStandaloneToolkit(dir).then(() => '', e => e.message);
    console.log(JSON.stringify({ success, failure, whole, bytes }));
  `, new URL("../dist/index.js", import.meta.url).href, outDir]);
  const report = JSON.parse(stdout);
  expect(report.success).toMatchObject({ whole: 0, bytes: data.length });
  expect(report.success.largest).toBeLessThan(data.length);
  expect(report).toMatchObject({ failure: expect.stringContaining("size mismatch"), whole: 0, bytes: 0 });
});

it.for(["src/mcp-server.mjs", "src/runtime.mjs", "TOOLS.md"])("rejects an incomplete file inventory missing %s", async (name, ctx) => {
  const { outDir, manifest, save } = await toolkit(ctx);
  delete manifest.files[name];
  await unlink(join(outDir, name));
  await save();
  await expect(verifyStandaloneToolkit(outDir)).rejects.toThrow(name);
});

it("reads small IR and catalog metadata once, and checks declared size before parsing", async ctx => {
  const { outDir } = await toolkit(ctx);
  const manifestPath = join(outDir, "package-integrity.json");
  const manifest: StandaloneIntegrityManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const bundle = "[]\n";
  await writeFile(join(outDir, "bundled-packages.json"), bundle);
  manifest.files["bundled-packages.json"] = { bytes: Buffer.byteLength(bundle), sha256: createHash("sha256").update(bundle).digest("hex"), executable: false };
  await writeFile(manifestPath, JSON.stringify(manifest));
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import fs from 'node:fs/promises'; import { basename, join } from 'node:path'; import { syncBuiltinESMExports } from 'node:module';
    const open = fs.open, names = new Set(['connect.ir.json','bundled-packages.json']), bytes = {};
    fs.open = async (p,...args) => {
      const file = await open(p,...args), name = basename(p);
      if (names.has(name)) {
        const read = file.read.bind(file), readFile = file.readFile.bind(file);
        file.read = async (...args) => { const result = await read(...args); bytes[name] = (bytes[name] ?? 0) + result.bytesRead; return result; };
        file.readFile = async (...args) => { const result = await readFile(...args); bytes[name] = (bytes[name] ?? 0) + Buffer.byteLength(result); return result; };
      }
      return file;
    };
    syncBuiltinESMExports();
    const {readVerifiedToolkitCatalog} = await import(process.argv[1]), dir=process.argv[2];
    await readVerifiedToolkitCatalog(dir);
    const good = {...bytes}; bytes['connect.ir.json'] = 0;
    await fs.truncate(join(dir,'connect.ir.json'), 120000);
    const error = await readVerifiedToolkitCatalog(dir).then(() => 'unexpected success', e => e.message);
    console.log(JSON.stringify({good,error,badRead:bytes['connect.ir.json']}));
  `, new URL("../dist/index.js", import.meta.url).href, outDir]);
  expect(JSON.parse(stdout)).toMatchObject({ good: { "connect.ir.json": manifest.files["connect.ir.json"].bytes, "bundled-packages.json": 3 },
    badRead: 0, error: expect.stringContaining("size mismatch") });
});

it("rejects inconsistent IR version and malformed executable metadata", async ctx => {
  const { outDir, manifest, save } = await toolkit(ctx);
  const version = manifest.irVersion;
  manifest.irVersion = "1.0";
  await save();
  await expect(verifyStandaloneToolkit(outDir)).rejects.toThrow(/IR version/i);
  manifest.irVersion = version;
  Object.assign(manifest.files["scripts/invoke.mjs"], { executable: "yes" });
  await save();
  await expect(verifyStandaloneToolkit(outDir)).rejects.toThrow("scripts/invoke.mjs");
});

it("checks that a byte-valid bundled catalog supplies every reachable pipeline dependency", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-bundle-dependency-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const cap = { id: "read", name: "Read", description: "Read", safetyLevel: "read-only", inputSchema: { type: "object" }, evidence: [] };
  const dependency = validateConnectPackage({ ...pkg, id: "leaf", capabilities: [{ ...cap, binding: { type: "exec", binary: process.execPath, argsTemplate: ["--version"] } }] });
  const workflow = validateConnectPackage({ ...pkg, capabilities: [{ ...cap, binding: {
    type: "pipeline", steps: [{ id: "first", packageId: "leaf", capabilityId: "read" }],
  } }] });
  const { outDir } = await exportStandalonePackage(workflow, { outDir: join(root, "kit"), target: "cli", bundlePackages: [dependency] });
  const path = join(outDir, "package-integrity.json");
  const manifest: StandaloneIntegrityManifest = JSON.parse(await readFile(path, "utf8"));
  const snapshot = await readVerifiedToolkitCatalog(outDir);
  expect(snapshot.integrity.protocols).toEqual(["cli"]);
  expect(snapshot.packages.map(item => item.id)).toEqual([workflow.id, dependency.id]);
  expect(snapshot.packages[0].exposedProtocols.mcp).toBe(false);
  expect(snapshot.packages[1]).toEqual(dependency);
  await expect(readVerifiedToolkitCatalog(outDir, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  const extra = JSON.stringify([dependency, { ...pkg, id: "unrelated" }]);
  await writeFile(join(outDir, "bundled-packages.json"), extra);
  await expect(readVerifiedToolkitCatalog(outDir)).rejects.toThrow(/mismatch/);
  manifest.files["bundled-packages.json"] = { bytes: Buffer.byteLength(extra), sha256: createHash("sha256").update(extra).digest("hex"), executable: false };
  await writeFile(path, JSON.stringify(manifest));
  await expect(readVerifiedToolkitCatalog(outDir)).rejects.toThrow("outside the root dependency graph");
  expect(snapshot.packages.map(item => item.id)).toEqual([workflow.id, dependency.id]);
  const empty = "[]\n";
  await writeFile(join(outDir, "bundled-packages.json"), empty);
  manifest.files["bundled-packages.json"] = { bytes: Buffer.byteLength(empty), sha256: createHash("sha256").update(empty).digest("hex"), executable: false };
  await writeFile(path, JSON.stringify(manifest));
  await expect(verifyStandaloneToolkit(outDir)).rejects.toThrow(/Missing pipeline package: leaf/);
});

it("rejects a file edited after its hash was read but before the check finishes", async ctx => {
  const { outDir } = await toolkit(ctx);
  const check = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import fs from 'node:fs/promises';
    import { basename, join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const open = fs.open;
    let edited = false;
    fs.open = async (p, ...args) => {
      if (!edited && basename(p) === 'package.json') {
        edited = true;
        await fs.appendFile(join(process.argv[2], 'README.md'), 'New revision');
      }
      return open(p, ...args);
    };
    syncBuiltinESMExports();
    const { verifyStandaloneToolkit } = await import(process.argv[1]);
    const error = await verifyStandaloneToolkit(process.argv[2]).then(() => '', e => e.message);
    console.log(JSON.stringify({ edited, error }));
  `, new URL("../dist/index.js", import.meta.url).href, outDir]);
  expect(JSON.parse(check.stdout)).toMatchObject({ edited: true, error: expect.stringContaining("changed during verification") });
});
