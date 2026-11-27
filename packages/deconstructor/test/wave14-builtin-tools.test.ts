import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { executeCapability, resolveVisionOcr } from "@everything-connect/drivers";
import { expect, it, type TestContext } from "vitest";
import { convertSoftware, enableBuiltinToolkit, PackageRegistry } from "../../daemon/dist/index.js";
import {
  formatMinifiedJs, ingestCurl, ingestHar, ingestPostman, ingestScriptFile, inspectLocalToolchain,
  listBuiltinToolkits, materializeBuiltinToolkit,
} from "../../transpilers/dist/index.js";
import { verifyPackageContracts } from "../dist/index.js";

const run = promisify(execFile);
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const cli = join(workspace, "apps/cli/dist/index.js");

async function scratch({ onTestFinished }: TestContext) {
  const root = await mkdtemp(join(workspace, ".econnect-wave14-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

it("compiles cURL, HAR, Postman Collection v2.1, local scripts, and formats minified JS with zero AI", async context => {
  const root = await scratch(context);
  const stateDir = join(root, "state");
  const registry = new PackageRegistry({ stateDir });

  // 1. Inline cURL compilation with secret stripping
  const curlCmd = [
    "curl -X POST 'https://api.acme.test/v1/projects/507f1f77bcf86cd799439011/tasks?notify=true' \\",
    "  -H 'Content-Type: application/json' \\",
    "  -H 'Authorization: Bearer super-secret-token' \\",
    "  -H 'Cookie: session=never-save-me' \\",
    "  -d '{\"title\":\"Ship v0.5\",\"priority\":1,\"urgent\":true}'",
  ].join("\n");
  const curlPkg = ingestCurl(curlCmd);
  expect(curlPkg.capabilities).toHaveLength(1);
  expect(curlPkg.capabilities[0].binding.type).toBe("http");
  expect(JSON.stringify(curlPkg)).not.toContain("super-secret-token");
  expect(JSON.stringify(curlPkg)).not.toContain("never-save-me");
  if (curlPkg.capabilities[0].binding.type === "http") {
    expect(curlPkg.capabilities[0].binding.urlTemplate).toContain("{{id}}");
  }
  // Auto-detected via universal convertSoftware!
  const curlConverted = await convertSoftware(registry, { target: curlCmd, verify: true, register: false });
  expect(curlConverted.detectedKind).toBe("curl");
  expect(curlConverted.verification?.summary.failed).toBe(0);

  // 2. HAR archive compilation (filters static assets, clusters IDs, strips cookies/auth)
  const harFile = join(root, "capture.har");
  await writeFile(harFile, JSON.stringify({
    log: {
      version: "1.2",
      entries: [
        { request: { method: "GET", url: "https://app.acme.test/assets/app.bundle.js", headers: [] } },
        { request: { method: "GET", url: "https://app.acme.test/api/users/42?expand=roles", headers: [{ name: "Cookie", value: "sid=secret" }] } },
        { request: { method: "GET", url: "https://app.acme.test/api/users/99?expand=roles", headers: [] } },
        { request: { method: "POST", url: "https://app.acme.test/api/notes", headers: [{ name: "Content-Type", value: "application/json" }], postData: { text: JSON.stringify({ title: "A", count: 3 }) } } },
      ],
    },
  }));
  const harPkg = ingestHar(await (await import("node:fs/promises")).readFile(harFile, "utf8"));
  expect(harPkg.capabilities).toHaveLength(2);
  expect(JSON.stringify(harPkg)).not.toContain("sid=secret");
  const harConverted = await convertSoftware(registry, { target: harFile, verify: true, register: false });
  expect(harConverted.detectedKind).toBe("har");
  expect(harConverted.verification?.summary.failed).toBe(0);

  // 3. Postman Collection v2.1 compilation
  const postmanFile = join(root, "acme.postman_collection.json");
  await writeFile(postmanFile, JSON.stringify({
    info: { name: "Acme API", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
    variable: [{ key: "baseUrl", value: "https://api.acme.test" }],
    item: [{
      name: "Items",
      item: [{
        name: "Get Item",
        request: {
          method: "GET",
          header: [{ key: "Authorization", value: "Bearer secret" }, { key: "Accept", value: "application/json" }],
          url: { raw: "{{baseUrl}}/v1/items/:itemId", query: [{ key: "fields", value: "id,name" }] },
        },
      }],
    }],
  }));
  const pmPkg = ingestPostman(await (await import("node:fs/promises")).readFile(postmanFile, "utf8"));
  expect(pmPkg.capabilities).toHaveLength(1);
  expect(JSON.stringify(pmPkg)).not.toContain("Bearer secret");
  const pmConverted = await convertSoftware(registry, { target: postmanFile, verify: true, register: false });
  expect(pmConverted.detectedKind).toBe("postman");
  expect(pmConverted.verification?.summary.failed).toBe(0);

  const windows = process.platform === "win32";
  const scriptFile = join(root, windows ? "greeter.ps1" : "greeter.sh");
  await writeFile(scriptFile, windows
    ? '# @param who [string] Target name\nparam([string]$who)\nWrite-Output "BuiltInScript:$who"'
    : '#!/bin/sh\n# @param who [string] Target name\necho "BuiltInScript:$2"', { mode: 0o700 });
  const scriptPkg = await ingestScriptFile(scriptFile);
  expect(scriptPkg.capabilities).toHaveLength(1);
  const scriptResult = await executeCapability(scriptPkg, scriptPkg.capabilities[0].id, { who: "ZeroAI" });
  expect(scriptResult).toMatchObject({ ok: true, rawText: expect.stringContaining("BuiltInScript:ZeroAI") });

  const literalPath = join(root, "report {{quarter}}.mjs");
  await writeFile(literalPath, [
    "// @param region [string]", "// @param count [integer] Total",
    "console.log(JSON.stringify(process.argv.slice(2)));",
  ].join("\r\n"));
  const report = await ingestScriptFile(literalPath);
  expect(report.capabilities[0].inputSchema).toMatchObject({ required: ["region", "count"],
    properties: { region: { type: "string" }, count: { type: "integer", description: "Total" } } });
  expect(await executeCapability(report, report.capabilities[0].id, { region: "East", count: 3 }))
    .toMatchObject({ ok: true, output: ["--region", "East", "--count", "3"] });

  // 5. Structural JS formatter on minified code
  const minified = `const a={foo:(x)=>{const s="a;b{c}";return x+s;}};ipcMain.handle("x",()=>a);`;
  const pretty = formatMinifiedJs(minified);
  expect(pretty.split("\n").length).toBeGreaterThan(4);
  expect(pretty).toContain('"a;b{c}"');
}, 25_000);

it("ships native Apple Vision OCR binary, verifies all 5 built-in tool packs, and runs real OCR on a rendered PNG", async context => {
  if (process.platform !== "darwin") return;
  const root = await scratch(context);
  const stateDir = join(root, "state");
  const env = { ...process.env, ECONNECT_HOME: stateDir };

  // 1. Inspect toolchain catalog via CLI (`ec tools --json`)
  const catalog = JSON.parse((await run(process.execPath, [cli, "tools", "--json"], { env, timeout: 10_000 })).stdout);
  expect(catalog.bundled.find((t: { name: string }) => t.name === "ec-ax-probe")?.available).toBe(true);
  expect(catalog.bundled.find((t: { name: string }) => t.name === "ec-vision-ocr")?.available).toBe(true);
  expect(catalog.builtinPacks).toHaveLength(5);

  // 2. Verify all 5 built-in toolkits pass contract verification with 0 failed / 0 skipped!
  const registry = new PackageRegistry({ stateDir });
  for (const pack of listBuiltinToolkits()) {
    const pkg = await enableBuiltinToolkit(registry, { packId: pack.id }, { command: process.execPath, args: [cli] });
    const verified = await verifyPackageContracts(pkg, { cwd: root, liveReadOnly: false });
    expect(verified.summary.failed, pack.id).toBe(0);
    expect(verified.summary.skipped, pack.id).toBe(0);
  }
  // Live execution of built-in macOS system tool (`sw_vers`)
  const sysPkg = materializeBuiltinToolkit("macos-system-utils");
  const verRes = await executeCapability(sysPkg, "macos_version", {});
  expect(verRes.ok).toBe(true);
  expect(verRes.rawText).toContain("macOS");

  // 3. Render a crisp PNG with text via Swift AppKit and run REAL bundled `ec-vision-ocr` + `ec tool ocr-image` + `ec tool find-text`!
  const pngPath = join(root, "ocr-sample.png");
  const genSwift = join(root, "render-png.swift");
  await writeFile(genSwift, [
    "import AppKit",
    "let width = 640, height = 180",
    "let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!",
    "NSGraphicsContext.saveGraphicsState()",
    "NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)",
    "NSColor.white.setFill()",
    "NSRect(x: 0, y: 0, width: width, height: height).fill()",
    "let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.boldSystemFont(ofSize: 42), .foregroundColor: NSColor.black]",
    'NSString(string: "CONNECT 2026").draw(at: NSPoint(x: 60, y: 70), withAttributes: attrs)',
    "NSGraphicsContext.restoreGraphicsState()",
    "let data = rep.representation(using: .png, properties: [:])!",
    'try data.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))',
  ].join("\n"));
  const genBin = join(root, "render-png");
  await run("/usr/bin/swiftc", [genSwift, "-o", genBin, "-module-cache-path", join(root, "module-cache")], {
    timeout: 15_000, env: { ...process.env, TMPDIR: relative(process.cwd(), root) + "/" },
  });
  await run(genBin, [pngPath], { timeout: 10_000 });

  const ocrBin = resolveVisionOcr();
  expect(ocrBin).toContain("ec-vision-ocr");
  const ocrOut = JSON.parse((await run(process.execPath, [cli, "tool", "ocr-image", pngPath], { env, timeout: 30_000 })).stdout);
  expect(ocrOut.text.toUpperCase()).toContain("CONNECT");
  expect(ocrOut.blocks.length).toBeGreaterThanOrEqual(1);
  expect(ocrOut.blocks[0].cx).toBeGreaterThan(0);
  expect(ocrOut.blocks[0].cy).toBeGreaterThan(0);

  const findOut = JSON.parse((await run(process.execPath, [cli, "tool", "find-text", pngPath, "2026"], { env, timeout: 30_000 })).stdout);
  expect(findOut.count).toBeGreaterThanOrEqual(1);
  expect(findOut.matches[0].text).toContain("2026");

  // 4. Live execution of built-in `macos-media-converter` (`sips` image_info on the rendered PNG)
  const mediaPkg = materializeBuiltinToolkit("macos-media-converter");
  const infoRes = await executeCapability(mediaPkg, "image_info", { inputFile: pngPath });
  expect(infoRes.ok).toBe(true);
  expect(infoRes.rawText).toContain("pixelWidth: 640");

  // 5. Verify toolchain catalog directly
  expect(inspectLocalToolchain().bundled.every(b => b.available)).toBe(true);
}, 40_000);
