import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { describe, expect, it } from "vitest";
import { DriverDispatcher, resolveVisionOcr } from "@everything-connect/drivers";
import { validateConnectPackage } from "@everything-connect/ir";
import { ingestAsyncProtocol } from "../../transpilers/dist/index.js";
import {
  appIntentsCapabilities, genericAxCapabilities, unpackArchiveSafely, verifyPackageContracts,
} from "../dist/index.js";
import { convertSoftware, PackageRegistry, ReceiptStore } from "../../daemon/dist/index.js";

const run = promisify(execFile);

describe("Safe archive unpacking, AppIntents/Vision OCR fallback, WebSocket correlation, and runtime stability", () => {
  it("safely unpacks .zip and .tar.gz archives into ConnectIR, exposes all 4 protocols, and blocks Zip-Slip traversal", async () => {
    const root = await mkdtemp(join(tmpdir(), "ec-archive-test-"));
    try {
      const srcDir = join(root, "bundle-src");
      await mkdir(srcDir, { recursive: true });
      await writeFile(join(srcDir, "openapi.json"), JSON.stringify({
        openapi: "3.1.0",
        info: { title: "Archived Billing API", version: "1.0.0" },
        servers: [{ url: "http://127.0.0.1:9090" }],
        paths: {
          "/invoices": {
            get: { operationId: "listInvoices", responses: { 200: { description: "OK" } } },
          },
        },
      }));

      const zipPath = join(root, "billing.zip");
      await run("python3", ["-m", "zipfile", "-c", zipPath, "openapi.json"], { cwd: srcDir });

      const tgzPath = join(root, "billing.tar.gz");
      await run("python3", ["-m", "tarfile", "-c", tgzPath, "openapi.json"], { cwd: srcDir });

      const registry = new PackageRegistry({ stateDir: join(root, "state") });
      const zipConv = await convertSoftware(registry, { target: zipPath, register: true });
      expect(zipConv.detectedKind).toBe("archive");
      expect(zipConv.strategies).toContain("archive-unpack:zip");
      expect(zipConv.package.exposedProtocols).toEqual({ cli: true, mcp: true, acp: true, openapi: true });
      expect(zipConv.package.capabilities.map(c => c.id)).toContain("listInvoices");
      expect(zipConv.verification?.summary.failed).toBe(0);

      const tgzConv = await convertSoftware(registry, { target: tgzPath, id: "billing-tgz" });
      expect(tgzConv.detectedKind).toBe("archive");
      expect(tgzConv.strategies).toContain("archive-unpack:tar");
      expect(tgzConv.package.capabilities.map(c => c.id)).toContain("listInvoices");

      const slipZip = join(root, "malicious-slip.zip");
      await run("python3", ["-c", [
        "import zipfile, sys",
        "with zipfile.ZipFile(sys.argv[1], 'w') as zf:",
        "    zf.writestr('../escaped.txt', 'pwned')",
      ].join("\n"), slipZip]);
      const slipOut = join(root, "slip-out");
      await expect(unpackArchiveSafely(slipZip, slipOut)).rejects.toThrow(/unsafe/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("correlates multiplexed WebSocket JSON-RPC 2.0 responses via matchPointer while ignoring unrelated push frames", async () => {
    const http = createServer();
    const wss = new WebSocketServer({ server: http });
    wss.on("connection", socket => {
      socket.on("message", raw => {
        const msg = JSON.parse(raw.toString());
        socket.send(JSON.stringify({ jsonrpc: "2.0", method: "push.heartbeat", params: { ts: 1 } }));
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { total: msg.params.x * 10 } }));
      });
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const port = (http.address() as { port: number }).port;
    try {
      const wsPkg = ingestAsyncProtocol({
        openrpc: "1.2.6",
        info: { title: "WS RPC", version: "1.0.0" },
        servers: [{ url: `ws://127.0.0.1:${port}` }],
        methods: [{ name: "getTenX", params: [{ name: "x", required: true, schema: { type: "integer" } }] }],
      });
      const dispatcher = new DriverDispatcher();
      try {
        const res = await dispatcher.executeCapability(wsPkg, "gettenx", { x: 7 });
        expect(res).toMatchObject({ ok: true, output: { total: 70 } });
      } finally {
        await dispatcher.close();
      }
    } finally {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>(r => wss.close(() => r()));
      await new Promise<void>(r => http.close(() => r()));
    }
  });

  it("synthesizes executable Shortcuts bindings for AppIntents and Vision OCR UI fallback capabilities", async () => {
    const intentsCaps = appIntentsCapabilities({
      source: "/System/Applications/Notes.app/Contents/Resources/Metadata.appintents",
      totalActions: 1,
      actions: [{
        identifier: "CreateQuickNoteIntent",
        title: "Create Quick Note",
        description: "Create a note via AppIntents",
        openAppWhenRun: false,
        parameters: [{ name: "body", title: "Note Body", typeName: "String", optional: false }],
      }],
      evidence: {
        layer: "L1-SYSTEM",
        source: "/System/Applications/Notes.app",
        locator: "Metadata.appintents",
        confidence: 0.9,
      },
    }, "Notes");

    expect(intentsCaps).toHaveLength(process.platform === "darwin" ? 2 : 0);
    for (const cap of intentsCaps) expect(cap.binding).toMatchObject({ type: "exec", binary: "/usr/bin/shortcuts" });

    const axAndOcrCaps = genericAxCapabilities("com.example.canvasapp");
    const ids = axAndOcrCaps.map(c => c.id);
    expect(ids).toEqual(expect.arrayContaining([
      "ocr-read-window",
      "ocr-click-text",
      "ocr-fill-text",
    ]));

    const pkg = validateConnectPackage({
      irVersion: "2.0",
      id: "intents-ocr-fixture",
      name: "Intents & OCR Fixture",
      version: "1.0.0",
      description: "Verify AppIntents + OCR dry-run contracts",
      sourceType: "deconstructed-app",
      sessionStrategy: "stateless",
      exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
      capabilities: [...intentsCaps, ...axAndOcrCaps],
    });
    const verified = await verifyPackageContracts(pkg);
    expect(verified.summary.failed).toBe(0);
    expect(verified.summary.skipped).toBe(0);

    if (process.platform === "darwin") {
      const ocrBin = resolveVisionOcr();
      const imgDir = await mkdtemp(join(tmpdir(), "ec-ocr-img-"));
      try {
        const pngPath = join(imgDir, "sample.png");
        const swiftRender = join(imgDir, "render.swift");
        await writeFile(swiftRender, [
          "import AppKit",
          "let size = NSSize(width: 420, height: 120)",
          "let image = NSImage(size: size)",
          "image.lockFocus()",
          "NSColor.white.setFill()",
          "NSBezierPath(rect: NSRect(origin: .zero, size: size)).fill()",
          "let attrs: [NSAttributedString.Key: Any] = [",
          "  .font: NSFont.boldSystemFont(ofSize: 32),",
          "  .foregroundColor: NSColor.black,",
          "]",
          '("Submit Order 2026" as NSString).draw(at: NSPoint(x: 24, y: 40), withAttributes: attrs)',
          "image.unlockFocus()",
          "let tiff = image.tiffRepresentation!",
          "let rep = NSBitmapImageRep(data: tiff)!",
          "let png = rep.representation(using: .png, properties: [:])!",
          "try! png.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))",
        ].join("\n"));
        await run("/usr/bin/swift", [swiftRender, pngPath], { timeout: 25_000 });
        const ocrOut = JSON.parse((await run(ocrBin, ["find-text", "--file", pngPath, "--query", "Submit Order"], { timeout: 25_000 })).stdout);
        expect(ocrOut.ok).toBe(true);
        expect(ocrOut.data.count).toBeGreaterThanOrEqual(1);
        expect(ocrOut.data.matches[0].text).toContain("Submit");
        expect(ocrOut.data.matches[0].cx).toBeGreaterThan(0);
        expect(ocrOut.data.matches[0].cy).toBeGreaterThan(0);
      } finally {
        await rm(imgDir, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it("quarantines corrupt registry JSON files, transitions crashed receipts to unknown, and kills subprocess groups on timeout", async () => {
    const root = await mkdtemp(join(tmpdir(), "ec-stability-"));
    try {
      const stateDir = join(root, "state");
      const pkgsDir = join(stateDir, "packages");
      await mkdir(pkgsDir, { recursive: true, mode: 0o700 });

      const registry = new PackageRegistry({ stateDir });
      await registry.register({
        irVersion: "2.0",
        id: "healthy-pkg",
        name: "Healthy Pkg",
        version: "1.0.0",
        description: "Remains online",
        sourceType: "custom",
        sessionStrategy: "stateless",
        exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
        capabilities: [{
          id: "ping",
          name: "Ping",
          description: "Ping",
          safetyLevel: "read-only",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          binding: { type: "exec", binary: "/bin/echo", argsTemplate: ["pong"] },
          evidence: [],
        }],
      });

      await writeFile(join(pkgsDir, "broken-syntax.json"), "{ invalid json !!!", { mode: 0o600 });
      await writeFile(join(pkgsDir, "wrong-schema.json"), JSON.stringify({ id: "wrong-schema", irVersion: "99.0" }), { mode: 0o600 });

      const reloaded = new PackageRegistry({ stateDir });
      const active = await reloaded.loadAll();
      expect(active.map(p => p.id)).toEqual(["healthy-pkg"]);
      const quarantined = reloaded.listQuarantined();
      expect(quarantined.map(q => q.filename)).toEqual(["broken-syntax.json", "wrong-schema.json"]);

      expect(await reloaded.removeQuarantined("broken-syntax.json")).toBe(true);
      expect(reloaded.listQuarantined().map(q => q.filename)).toEqual(["wrong-schema.json"]);

      const receiptDb = join(stateDir, "receipts.sqlite");
      const store1 = new ReceiptStore();
      store1.open(receiptDb);
      const rAccepted = store1.create({ packageId: "healthy-pkg", capabilityId: "ping", protocol: "mcp" });
      const rDispatched = store1.create({ packageId: "healthy-pkg", capabilityId: "ping", protocol: "cli" });
      store1.markDispatched(rDispatched.id);
      const rCompleted = store1.create({ packageId: "healthy-pkg", capabilityId: "ping", protocol: "http" });
      store1.finish(rCompleted.id, { state: "completed", durationMs: 5 });
      store1.close();

      const store2 = new ReceiptStore();
      store2.open(receiptDb);
      expect(store2.get(rAccepted.id)?.state).toBe("unknown");
      expect(store2.get(rAccepted.id)?.errorKind).toBe("daemon_restarted");
      expect(store2.get(rDispatched.id)?.state).toBe("unknown");
      expect(store2.get(rCompleted.id)?.state).toBe("completed");
      store2.close();

      const pidFile = join(root, "grandchild.pid");
      const spawner = join(root, "spawn-tree.mjs");
      await writeFile(spawner, [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "ignore" });',
        'writeFileSync(process.argv[2], String(child.pid));',
      ].join("\n"));

      const timeoutPkg = validateConnectPackage({
        irVersion: "2.0",
        id: "proc-tree",
        name: "Proc Tree",
        version: "1.0.0",
        description: "Process group kill verification",
        sourceType: "custom",
        sessionStrategy: "stateless",
        exposedProtocols: { cli: true, mcp: false, acp: false },
        capabilities: [{
          id: "hang",
          name: "Hang",
          description: "Spawns child sleep and hangs",
          safetyLevel: "read-only",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          binding: { type: "exec", binary: process.execPath, argsTemplate: [spawner, pidFile] },
          evidence: [],
        }],
      });

      const dispatcher = new DriverDispatcher();
      try {
        const timedOut = await dispatcher.executeCapability(timeoutPkg, "hang", {}, { timeoutMs: 800 });
        expect(timedOut.ok).toBe(false);
        expect(timedOut.errorKind).toBe("timeout");
        const childPid = Number((await readFile(pidFile, "utf8")).trim());
        expect(Number.isInteger(childPid)).toBe(true);
        await expect.poll(() => {
          try { process.kill(childPid, 0); return true; }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
        }, { timeout: 2500 }).toBe(false);
      } finally {
        await dispatcher.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
