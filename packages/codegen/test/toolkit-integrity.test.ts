import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, type TestContext } from "vitest";
import { validateConnectPackage } from "@everything-connect/ir";
import { exportStandalonePackage, type StandaloneIntegrityManifest } from "../dist/index.js";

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
