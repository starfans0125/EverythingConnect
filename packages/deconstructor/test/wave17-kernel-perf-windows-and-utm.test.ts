import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, type TestContext } from "vitest";
import {
  getSchemaCacheStats, resetSchemaCacheStats, validateCapabilityInput, validateConnectPackage,
  type ConnectPackage,
} from "../../ir/dist/index.js";
import { DriverDispatcher, executeCapability, inspectPeBinary, inspectSqliteDatabase, isPeFile, sqliteTableCapabilities } from "../../drivers/dist/index.js";
import {
  axNodeCapabilities, deconstructTarget, discoverLiveUtmGuests, inspectUtmBundle, menuCapabilitiesFromDump,
  parseDhcpdLeases, parseSdefDictionary, resolveUtmCtlPath, sdefObjectModelCapabilities, verifyPackageContracts,
} from "../dist/index.js";
import { listBuiltinToolkits, materializeBuiltinToolkit } from "../../transpilers/dist/index.js";
import { exportStandalonePackage, verifyStandaloneToolkit } from "../../codegen/dist/index.js";
import { callCapability, convertSoftware, PackageRegistry, ReceiptStore, SafetyGuard } from "../../daemon/dist/index.js";

const execFileAsync = promisify(execFile);

async function makeScratch(ctx: TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ec-wave17-")));
  ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Construct a minimal, valid 64-bit PE32+ (`x64`, `windows-gui`) `.exe` binary buffer
 * containing a real COFF header, `.text` & `.idata` sections, an Import Directory Table
 * referencing Windows/Electron/WebView2 DLLs, and static CLI automation hint strings.
 */
function buildSyntheticPe64Exe(importedDlls: readonly string[], embeddedStrings: readonly string[]): Buffer {
  const buf = Buffer.alloc(4096, 0);
  // 1. DOS MZ Header
  buf.writeUInt16LE(0x5a4d, 0); // 'MZ'
  buf.writeUInt32LE(0x80, 0x3c); // e_lfanew -> 0x80

  // 2. PE\0\0 Signature + COFF File Header at 0x80
  const pe = 0x80;
  buf.writeUInt32LE(0x00004550, pe); // 'PE\0\0'
  const coff = pe + 4;
  buf.writeUInt16LE(0x8664, coff + 0); // Machine: IMAGE_FILE_MACHINE_AMD64 (x64)
  buf.writeUInt16LE(2, coff + 2); // NumberOfSections: 2 (.text, .idata)
  buf.writeUInt16LE(240, coff + 16); // SizeOfOptionalHeader (PE32+ = 240 bytes)
  buf.writeUInt16LE(0x0022, coff + 18); // Characteristics: EXECUTABLE_IMAGE | LARGE_ADDRESS_AWARE

  // 3. Optional Header (PE32+) at coff + 20 (0x98)
  const opt = coff + 20;
  buf.writeUInt16LE(0x020b, opt + 0); // Magic: PE32+
  buf.writeUInt16LE(2, opt + 68); // Subsystem: IMAGE_SUBSYSTEM_WINDOWS_GUI (2)
  buf.writeUInt32LE(16, opt + 108); // NumberOfRvaAndSizes = 16
  // Data Directory #1 (Import Table): RVA = 0x2000, Size = 0x200
  const dataDirs = opt + 112;
  buf.writeUInt32LE(0x2000, dataDirs + 1 * 8 + 0);
  buf.writeUInt32LE(0x0200, dataDirs + 1 * 8 + 4);

  // 4. Section Headers at opt + 240 (0x188)
  const secTable = opt + 240;
  // Section 0: .text (RVA 0x1000, RawOffset 0x400, RawSize 0x400)
  buf.write(".text", secTable, "ascii");
  buf.writeUInt32LE(0x400, secTable + 8); // VirtualSize
  buf.writeUInt32LE(0x1000, secTable + 12); // VirtualAddress
  buf.writeUInt32LE(0x400, secTable + 16); // SizeOfRawData
  buf.writeUInt32LE(0x400, secTable + 20); // PointerToRawData

  // Section 1: .idata (RVA 0x2000, RawOffset 0x800, RawSize 0x600)
  const sec1 = secTable + 40;
  buf.write(".idata", sec1, "ascii");
  buf.writeUInt32LE(0x600, sec1 + 8);
  buf.writeUInt32LE(0x2000, sec1 + 12);
  buf.writeUInt32LE(0x600, sec1 + 16);
  buf.writeUInt32LE(0x800, sec1 + 20);

  // 5. Write embedded CLI automation strings inside .text (0x400)
  buf.write(" " + embeddedStrings.join(" \0 ") + " \0", 0x420, "ascii");

  // 6. Write Import Descriptors inside .idata (file offset 0x800 == RVA 0x2000)
  let nameCursor = 0xa00; // RVA = 0x2200
  importedDlls.forEach((dll, idx) => {
    const descOff = 0x800 + idx * 20;
    const nameRva = 0x2000 + (nameCursor - 0x800);
    buf.writeUInt32LE(0x2180, descOff + 0); // OriginalFirstThunk (non-zero)
    buf.writeUInt32LE(nameRva, descOff + 12); // Name RVA
    buf.writeUInt32LE(0x2190, descOff + 16); // FirstThunk
    buf.write(dll + "\0", nameCursor, "ascii");
    nameCursor += dll.length + 2;
  });

  return buf;
}

describe("Wave 17 — Deep Kernel Optimization, Windows Cross-Platform & UTM Virtualization", () => {
  it("caches compiled Ajv validators across structuredClone copies via content-addressed LRU", () => {
    resetSchemaCacheStats();
    const baseCap = {
      inputSchema: {
        type: "object",
        properties: {
          endpoint: { type: "string", format: "uri" },
          retries: { type: "integer", minimum: 0, maximum: 10 },
          tags: { type: "array", items: { type: "string", minLength: 1 } },
        },
        required: ["endpoint"],
        additionalProperties: false,
      },
    };

    // Simulate PackageRegistry.get() returning fresh structuredClone() instances on 40 consecutive calls
    for (let i = 0; i < 40; i++) {
      const cloned = structuredClone(baseCap);
      const out = validateCapabilityInput(cloned, { endpoint: "https://example.com/v1", retries: 2, tags: ["prod"] });
      expect(out.retries).toBe(2);
    }

    const stats = getSchemaCacheStats();
    expect(stats.compiles).toBe(1);
    expect(stats.l2Hits).toBe(39);

    // Validation errors remain 100% deterministic
    expect(() => validateCapabilityInput(structuredClone(baseCap), { endpoint: "not-a-uri", extra: 1 }))
      .toThrow(/Invalid capability input/);
  });

  it("executes wave-parallel read-only DAG pipelines with mutating barriers, TTL result caching, and concurrency bulkheads", async ctx => {
    const root = await makeScratch(ctx);
    const workerScript = join(root, "worker.mjs");
    await writeFile(workerScript, [
      "import { readFile, writeFile } from 'node:fs/promises';",
      "import { setTimeout as delay } from 'node:timers/promises';",
      "export async function slowRead(args) {",
      "  await delay(90);",
      "  return { tag: args.tag, ts: Date.now() };",
      "}",
      "export async function commitBarrier(args) {",
      "  const orderFile = args.orderFile;",
      "  await writeFile(orderFile, JSON.stringify(args.collected));",
      "  return { committed: args.collected.length };",
      "}",
      "let counter = 0;",
      "export async function countedRead(args) {",
      "  counter += 1;",
      "  return { query: args.q, calls: counter };",
      "}",
      "let active = 0, peak = 0;",
      "export async function trackConcurrency() {",
      "  active += 1;",
      "  if (active > peak) peak = active;",
      "  await delay(50);",
      "  const observedPeak = peak;",
      "  active -= 1;",
      "  return { observedPeak };",
      "}",
    ].join("\n"));

    // Rejects cacheTtlMs on mutating capabilities at schema parse time
    expect(() => validateConnectPackage({
      irVersion: "2.0",
      id: "bad-cache",
      name: "Bad Cache",
      version: "1.0.0",
      description: "Invalid mutating TTL",
      sourceType: "custom",
      sessionStrategy: "stateless",
      exposedProtocols: { cli: true, mcp: true, acp: true },
      capabilities: [{
        id: "mutate",
        name: "Mutate",
        description: "Mutate",
        safetyLevel: "mutating",
        cacheTtlMs: 1000,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        binding: { type: "script", entryFile: workerScript, exportFunction: "countedRead" },
        evidence: [],
      }],
    })).toThrow(/cacheTtlMs/);

    const orderFile = join(root, "barrier.json");
    const pkg = validateConnectPackage({
      irVersion: "2.0",
      id: "dag-bench",
      name: "DAG Benchmark",
      version: "1.0.0",
      description: "Parallel wave DAG + TTL + bulkhead verification",
      sourceType: "custom",
      sessionStrategy: "stateless",
      exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
      capabilities: [
        {
          id: "slow-read",
          name: "Slow Read",
          description: "90ms read-only step",
          safetyLevel: "read-only",
          inputSchema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"], additionalProperties: false },
          binding: { type: "script", entryFile: workerScript, exportFunction: "slowRead" },
          evidence: [],
        },
        {
          id: "commit-barrier",
          name: "Commit Barrier",
          description: "Mutating barrier step",
          safetyLevel: "mutating",
          inputSchema: {
            type: "object",
            properties: { orderFile: { type: "string" }, collected: { type: "array", items: { type: "string" } } },
            required: ["orderFile", "collected"],
            additionalProperties: false,
          },
          binding: { type: "script", entryFile: workerScript, exportFunction: "commitBarrier" },
          evidence: [],
        },
        {
          id: "cached-read",
          name: "Cached Read",
          description: "TTL cached read",
          safetyLevel: "read-only",
          cacheTtlMs: 10_000,
          inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false },
          binding: { type: "script", entryFile: workerScript, exportFunction: "countedRead" },
          evidence: [],
        },
        {
          id: "concurrency-probe",
          name: "Concurrency Probe",
          description: "Bulkhead test",
          safetyLevel: "read-only",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          binding: { type: "script", entryFile: workerScript, exportFunction: "trackConcurrency" },
          evidence: [],
        },
        {
          id: "wave-workflow",
          name: "Wave Parallel Workflow",
          description: "3 parallel reads -> mutating barrier -> 2 parallel reads",
          safetyLevel: "mutating",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          binding: {
            type: "pipeline",
            parallel: true,
            steps: [
              { id: "r1", capabilityId: "slow-read", argsTemplate: { tag: "alpha" } },
              { id: "r2", capabilityId: "slow-read", argsTemplate: { tag: "beta" } },
              { id: "r3", capabilityId: "slow-read", argsTemplate: { tag: "gamma" } },
              {
                id: "commit",
                capabilityId: "commit-barrier",
                argsTemplate: {
                  orderFile,
                  collected: ["{{steps.r1.tag}}", "{{steps.r2.tag}}", "{{steps.r3.tag}}"],
                },
              },
              { id: "post1", capabilityId: "slow-read", argsTemplate: { tag: "post-a" } },
              { id: "post2", capabilityId: "slow-read", argsTemplate: { tag: "post-b" } },
            ],
            outputTemplate: {
              committed: { $ec: "steps.commit.committed" },
              postTags: ["{{steps.post1.tag}}", "{{steps.post2.tag}}"],
            },
          },
          evidence: [],
        },
      ],
    });

    const dispatcher = new DriverDispatcher(undefined, { maxConcurrentPerPackage: 4 });
    try {
      // 1) 5x 90ms steps sequential would take >= 450ms; 2 parallel waves (3 + barrier + 2) takes ~190-260ms!
      const t0 = performance.now();
      const dagRes = await dispatcher.executeCapability(pkg, "wave-workflow", {});
      const elapsed = performance.now() - t0;
      expect(dagRes.ok).toBe(true);
      expect(elapsed).toBeLessThan(390);
      expect((dagRes.output as { projected: unknown }).projected).toEqual({
        committed: 3,
        postTags: ["post-a", "post-b"],
      });
      expect(JSON.parse(await readFile(orderFile, "utf8"))).toEqual(["alpha", "beta", "gamma"]);

      // 2) Read-Only TTL cache: second call returns cacheHit=true without re-invoking script
      const first = await dispatcher.executeCapability(pkg, "cached-read", { q: "hello" });
      expect(first.ok).toBe(true);
      expect(first.cacheHit).toBeUndefined();
      expect(first.output).toEqual({ query: "hello", calls: 1 });
      (first.output as Record<string, unknown>).calls = 999; // Mutating caller copy must not poison cache!

      const second = await dispatcher.executeCapability(pkg, "cached-read", { q: "hello" });
      expect(second.ok).toBe(true);
      expect(second.cacheHit).toBe(true);
      expect(second.output).toEqual({ query: "hello", calls: 1 });
    } finally {
      await dispatcher.close();
    }

    // 3) Per-package concurrency bulkhead strictly caps concurrent leaf dispatches to maxConcurrentPerPackage = 2
    const limited = new DriverDispatcher(undefined, { maxConcurrentPerPackage: 2 });
    try {
      const batch = await Promise.all(Array.from({ length: 6 }, () => limited.executeCapability(pkg, "concurrency-probe", {})));
      for (const item of batch) {
        expect(item.ok).toBe(true);
        expect((item.output as { observedPeak: number }).observedPeak).toBeLessThanOrEqual(2);
      }
    } finally {
      await limited.close();
    }
  });

  it("enforces replay-safe idempotencyKey deduplication and blocks blind retries of crashed 'unknown' receipts", async ctx => {
    const root = await makeScratch(ctx);
    const stateDir = join(root, "state");
    const dbPath = join(stateDir, "receipts.sqlite");
    const scriptFile = join(root, "mutate.mjs");
    await writeFile(scriptFile, [
      "let sideEffects = 0;",
      "export async function charge(args) {",
      "  sideEffects += 1;",
      "  return { amount: args.amount, sideEffects };",
      "}",
    ].join("\n"));

    const registry = new PackageRegistry({ stateDir });
    const pkg: ConnectPackage = validateConnectPackage({
      irVersion: "2.0",
      id: "billing-svc",
      name: "Billing Service",
      version: "1.0.0",
      description: "Idempotency verification",
      sourceType: "custom",
      sessionStrategy: "stateless",
      exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
      capabilities: [{
        id: "charge",
        name: "Charge",
        description: "Mutating operation",
        safetyLevel: "mutating",
        inputSchema: { type: "object", properties: { amount: { type: "integer" } }, required: ["amount"], additionalProperties: false },
        binding: { type: "script", entryFile: scriptFile, exportFunction: "charge" },
        evidence: [],
      }],
    });
    await registry.register(pkg);

    const store = new ReceiptStore();
    store.open(dbPath);
    const guard = new SafetyGuard({ destructivePolicy: "allow", interactive: false });
    const dispatcher = new DriverDispatcher();

    try {
      const first = await callCapability(registry, dispatcher, guard, {
        packageId: "billing-svc",
        capabilityId: "charge",
        args: { amount: 100 },
        idempotencyKey: "order-2026-001",
      }, {}, store);
      expect(first.ok).toBe(true);
      expect(first.deduplicated).toBeUndefined();
      expect(first.output).toEqual({ amount: 100, sideEffects: 1 });

      // Duplicate submission with identical idempotencyKey + args returns cached receipt without re-executing!
      const dup = await callCapability(registry, dispatcher, guard, {
        packageId: "billing-svc",
        capabilityId: "charge",
        args: { amount: 100 },
        idempotencyKey: "order-2026-001",
      }, {}, store);
      expect(dup.ok).toBe(true);
      expect(dup.deduplicated).toBe(true);
      expect(dup.receiptId).toBe(first.receiptId);
      expect(dup.output).toEqual({ amount: 100, sideEffects: 1 });

      // Reusing same idempotencyKey with different arguments is rejected with 409
      await expect(callCapability(registry, dispatcher, guard, {
        packageId: "billing-svc",
        capabilityId: "charge",
        args: { amount: 250 },
        idempotencyKey: "order-2026-001",
      }, {}, store)).rejects.toThrow(/different arguments/);

      // Simulate daemon crash while an idempotencyKey call is in 'dispatched' state
      const crashed = store.create({
        packageId: "billing-svc",
        capabilityId: "charge",
        protocol: "http",
        idempotencyKey: "order-crashed-999",
      });
      store.markDispatched(crashed.id);
      store.close();

      // Re-open store -> transitions in-flight receipt to 'unknown'
      const reopened = new ReceiptStore();
      reopened.open(dbPath);
      try {
        expect(reopened.get(crashed.id)?.state).toBe("unknown");

        // Blind retry without forceRetryUnknown is blocked!
        await expect(callCapability(registry, dispatcher, guard, {
          packageId: "billing-svc",
          capabilityId: "charge",
          args: { amount: 50 },
          idempotencyKey: "order-crashed-999",
        }, {}, reopened)).rejects.toThrow(/forceRetryUnknown/);

        // Explicit forceRetryUnknown=true succeeds and records a fresh completed receipt
        const recovered = await callCapability(registry, dispatcher, guard, {
          packageId: "billing-svc",
          capabilityId: "charge",
          args: { amount: 50 },
          idempotencyKey: "order-crashed-999",
          forceRetryUnknown: true,
        }, {}, reopened);
        expect(recovered.ok).toBe(true);
        expect(recovered.output).toEqual({ amount: 50, sideEffects: 2 });
      } finally {
        reopened.close();
      }
    } finally {
      store.close();
      await guard.close();
      await dispatcher.close();
    }
  });

  it("deconstructs Windows PE32+ (.exe) binaries, compiles .ps1 PowerShell scripts, and exports Windows invoke.ps1/invoke.cmd toolkits", { timeout: 30_000 }, async ctx => {
    const root = await makeScratch(ctx);
    const stateDir = join(root, "state");
    const registry = new PackageRegistry({ stateDir });

    // 1) Synthetic 64-bit Windows PE (.exe) static deconstruction & L4 pe-inspector live execution
    const exePath = join(root, "StudioPro.exe");
    await writeFile(
      exePath,
      buildSyntheticPe64Exe(
        ["KERNEL32.dll", "USER32.dll", "WebView2Loader.dll", "ffmpeg.dll"],
        ["--headless", "--remote-debugging-port", "--version"],
      ),
    );
    expect(await isPeFile(exePath)).toBe(true);
    const peMeta = await inspectPeBinary(exePath);
    expect(peMeta.machine).toBe("x64");
    expect(peMeta.peFormat).toBe("PE32+");
    expect(peMeta.subsystem).toBe("windows-gui");
    expect(peMeta.importedDlls).toEqual(["KERNEL32.dll", "USER32.dll", "WebView2Loader.dll", "ffmpeg.dll"]);

    const deconstructed = await deconstructTarget({ appPath: exePath });
    const l4 = deconstructed.report.probes.find(p => p.layer === "L4-BINARY");
    expect(l4?.status).toBe("ok");

    const convertedExe = await convertSoftware(registry, { target: exePath, register: true });
    expect(convertedExe.detectedKind).toBe("pe-binary");
    expect(convertedExe.package.capabilities.some(c => c.id === "inspect-pe-binary")).toBe(true);
    expect(convertedExe.package.capabilities.some(c => c.id === "ax-snapshot-ui")).toBe(true);
    expect(convertedExe.package.capabilities.some(c => c.id === "ocr-click-text")).toBe(true);

    // Execute the L4 PE inspector hook live!
    const livePeHook = await executeCapability(convertedExe.package, "inspect-pe-binary", {});
    expect(livePeHook.ok).toBe(true);
    expect((livePeHook.output as { machine: string }).machine).toBe("x64");

    // 2) PowerShell .ps1 script compiler parameter extraction & dry-run verification
    const ps1Path = join(root, "Deploy-Service.ps1");
    await writeFile(ps1Path, [
      "param([string]$Environment, [int]$Replicas, [switch]$DryMode)",
      'Write-Output "Deploying $Environment ($Replicas)"',
    ].join("\r\n"));
    const convertedPs1 = await convertSoftware(registry, { target: ps1Path, register: true });
    expect(convertedPs1.detectedKind).toBe("script");
    const runCap = convertedPs1.package.capabilities[0];
    expect(runCap.inputSchema.properties).toMatchObject({
      Environment: { type: "string" },
      Replicas: { type: "integer" },
      DryMode: { type: "boolean" },
    });
    const ps1Dry = await executeCapability(convertedPs1.package, runCap.id, {
      Environment: "staging",
      Replicas: 3,
      DryMode: true,
    }, { dryRun: true });
    expect(ps1Dry.ok).toBe(true);
    expect((ps1Dry.output as { args: string[] }).args).toEqual(
      expect.arrayContaining(["-File", ps1Path, "-Environment", "staging", "-Replicas", "3", "-DryMode"]),
    );

    // 3) Windows built-in toolkits materialize and pass contract verification with 0 failures
    const winPacks = listBuiltinToolkits({ platform: "win32" });
    expect(winPacks.map(p => p.id)).toEqual(expect.arrayContaining(["windows-ui-ocr", "windows-system-utils", "ec-compiler-suite"]));
    for (const pack of winPacks) {
      const mat = materializeBuiltinToolkit(pack.id);
      const ver = await verifyPackageContracts(mat, { cwd: root, liveReadOnly: false });
      expect(ver.summary.failed, pack.id).toBe(0);
    }

    // 4) Export standalone zero-install toolkit with Windows invoke.ps1, invoke.cmd & ec-win-probe.ps1
    const toolkitDir = join(root, "studiopro-toolkit");
    const exported = await exportStandalonePackage(convertedExe.package, {
      outDir: toolkitDir,
      target: "all",
      bundleNativeProbes: true,
    });
    expect(exported.files).toEqual(expect.arrayContaining([
      "scripts/invoke.ps1",
      "scripts/invoke.cmd",
      "scripts/invoke.sh",
      "scripts/invoke.py",
      "scripts/invoke.mjs",
      "bin/ec-win-probe.ps1",
      "TOOLS.md",
    ]));
    const integrity = await verifyStandaloneToolkit(toolkitDir);
    expect(integrity.ok).toBe(true);
    const toolsMd = await readFile(join(toolkitDir, "TOOLS.md"), "utf8");
    expect(toolsMd).toContain("invoke.ps1");
    const winProbe = await readFile(join(toolkitDir, "bin/ec-win-probe.ps1"), "utf8");
    expect(winProbe).toContain("SetProcessDPIAware");
    expect(winProbe).toContain("InputEncoding = [System.Text.Encoding]::UTF8");

    const { stdout } = await execFileAsync(process.execPath, [join(toolkitDir, "scripts/invoke.mjs"), "--check"]);
    expect(JSON.parse(stdout).ok).toBe(true);
  });

  it("deconstructs .utm virtual machine bundles, parses vmnet DHCP leases, and executes live UTM telemetry", async ctx => {
    const root = await makeScratch(ctx);
    const stateDir = join(root, "state");
    const registry = new PackageRegistry({ stateDir });

    // 1) Parse macOS /var/db/dhcpd_leases format accurately
    const leases = parseDhcpdLeases([
      "{",
      "\tname=DESKTOP-AIULELN",
      "\tip_address=192.168.64.2",
      "\thw_address=1,de:87:cc:ef:66:e4",
      "}",
    ].join("\n"));
    expect(leases.get("de:87:cc:ef:66:e4")).toEqual({ ip: "192.168.64.2", name: "DESKTOP-AIULELN" });

    // 2) Create a synthetic .utm bundle with XML config.plist and convert via convertSoftware()
    const utmBundle = join(root, "Windows 11 Lab.utm");
    await mkdir(join(utmBundle, "Data"), { recursive: true });
    await writeFile(join(utmBundle, "config.plist"), [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      '  <key>Backend</key><string>QEMU</string>',
      '  <key>ConfigurationVersion</key><integer>4</integer>',
      '  <key>Information</key><dict>',
      '    <key>Name</key><string>Windows 11 Lab</string>',
      '    <key>UUID</key><string>11111111-2222-3333-4444-555555555555</string>',
      '  </dict>',
      '  <key>System</key><dict>',
      '    <key>Architecture</key><string>x86_64</string>',
      '    <key>Target</key><string>q35</string>',
      '    <key>CPUCount</key><integer>4</integer>',
      '    <key>MemorySize</key><integer>8192</integer>',
      '  </dict>',
      '  <key>QEMU</key><dict>',
      '    <key>UEFIBoot</key><true/>',
      '    <key>TPMDevice</key><true/>',
      '  </dict>',
      '  <key>Network</key><array><dict>',
      '    <key>Mode</key><string>Shared</string>',
      '    <key>MacAddress</key><string>AA:BB:CC:DD:EE:FF</string>',
      '    <key>IsolateFromHost</key><true/>',
      '  </dict></array>',
      '</dict></plist>',
    ].join("\n"));

    if (process.platform === "darwin") {
      const convertedUtm = await convertSoftware(registry, { target: utmBundle, register: true });
      expect(convertedUtm.detectedKind).toBe("utm-vm");
      expect(convertedUtm.package.sourceType).toBe("vm");
      expect(convertedUtm.warnings.some(w => w.includes("IsolateFromHost"))).toBe(true);
      expect(convertedUtm.verification?.summary.failed).toBe(0);

      // Execute read-only UTM plist & live QEMU process capabilities natively!
      const sysRes = await executeCapability(convertedUtm.package, "get-vm-system", {});
      expect(sysRes.ok).toBe(true);
      expect(sysRes.output).toMatchObject({
        exists: true,
        keyPath: "System",
        value: { Architecture: "x86_64", MemorySize: 8192 },
      });

      const liveScan = await executeCapability(convertedUtm.package, "list-running-qemu-vms", {});
      expect(liveScan.ok).toBe(true);
      expect(liveScan.output).toMatchObject({ ok: true, runningVms: expect.any(Array) });

      expect(convertedUtm.package.capabilities.some(c => c.id === "get-vm-drives")).toBe(true);
      expect(convertedUtm.package.capabilities.some(c => c.id === "get-vm-sharing")).toBe(true);

      const reachEmpty = await executeCapability(convertedUtm.package, "verify-guest-reachability", {});
      expect(reachEmpty.ok).toBe(true);
      expect(reachEmpty.output).toMatchObject({ ok: true, running: false, probe: null });

      const probeSrv = createServer();
      await new Promise<void>(r => probeSrv.listen(0, "127.0.0.1", r));
      ctx.onTestFinished(() => new Promise<void>(r => probeSrv.close(() => r())));
      const addr = probeSrv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const reachTcp = await executeCapability(convertedUtm.package, "verify-guest-reachability", { host: "127.0.0.1", port });
      expect(reachTcp.ok).toBe(true);
      expect(reachTcp.output).toMatchObject({ ok: true, probe: { host: "127.0.0.1", port, reachable: true } });

      // Also verify real host UTM discovery if a .utm bundle exists on disk (strictly read-only!)
      const hostUtm = "/Volumes/Lexar-Dev/项目/Concertato/output/windows-vm-20261116/Concertato Windows QA 20261116.utm";
      if (existsSync(hostUtm)) {
        const meta = await inspectUtmBundle(hostUtm);
        expect(meta.backend).toBe("QEMU");
        expect(meta.architecture).toBe("x86_64");
        const ctl = await resolveUtmCtlPath();
        expect(ctl).toBeDefined();
        const liveGuests = await discoverLiveUtmGuests();
        expect(Array.isArray(liveGuests)).toBe(true);
      }
    }
  });

  it("resolves SDEF xi:include CocoaStandard dictionaries, skips synthetic _NS/Services AX noise, and defaults SQLite pagination", async ctx => {
    const root = await makeScratch(ctx);

    // 1) SDEF <xi:include href="file:///System/Library/ScriptingDefinitions/CocoaStandard.sdef"/>
    if (process.platform === "darwin" && existsSync("/System/Library/ScriptingDefinitions/CocoaStandard.sdef")) {
      const safariLikeSdef = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<dictionary xmlns:xi="http://www.w3.org/2003/XInclude">',
        '  <xi:include href="file:///System/Library/ScriptingDefinitions/CocoaStandard.sdef" xpointer="xpointer(/dictionary/suite)"/>',
        '  <suite name="Safari Suite" code="sfri">',
        '    <class name="tab" plural="tabs" code="bTab">',
        '      <property name="URL" code="pURL" type="text" access="rw"/>',
        '      <property name="name" code="pnam" type="text" access="r"/>',
        '    </class>',
        '    <class-extension extends="window" description="Safari browser window">',
        '      <element type="tab" access="rw"/>',
        '    </class-extension>',
        '  </suite>',
        '</dictionary>',
      ].join("\n");
      const dict = parseSdefDictionary(safariLikeSdef);
      const caps = sdefObjectModelCapabilities(dict, "/System/Applications/Safari.app", "com.apple.Safari");
      const capIds = caps.map(c => c.id);
      expect(capIds).toContain("sdef-list-windows");
      expect(capIds).toContain("sdef-list-windows-tabs");
      expect(capIds).not.toContain("sdef-list-items");
    }

    // 2) AX & Menu noise filters skip _NS:* AppKit IDs, /AXMenuBar/* paths, and Services / 服务 subtrees
    expect(axNodeCapabilities({
      role: "AXButton",
      identifier: "_NS:847",
      selectorPath: "AXApplication/AXWindow[0]/AXButton[@id='_NS:847']",
      actions: ["AXPress"],
      children: [],
    }, "com.example.App")).toEqual([]);
    expect(axNodeCapabilities({
      role: "AXMenuItem",
      title: "About",
      selectorPath: "AXApplication/AXMenuBar[@id='bar']/AXMenuItem[@title='About']",
      actions: ["AXPress"],
      children: [],
    }, "com.example.App")).toEqual([]);
    const menuCaps = menuCapabilitiesFromDump("com.example.App", [
      { path: "Calculator > Services > System Trace", title: "System Trace", enabled: true },
      { path: "计算器 > 服务 > 活动监视器", title: "活动监视器", enabled: true },
      { path: "Edit > Copy", title: "Copy", enabled: true },
    ]);
    expect(menuCaps.map(c => c.id)).toEqual(["menu-edit-copy"]);

    // 3) SQLite pagination accepts empty `{}` args and applies limit=50, offset=0 defaults
    const dbFile = join(root, "profiles.sqlite");
    const db = new DatabaseSync(dbFile);
    db.exec("CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO profiles (name) VALUES ('work'), ('home');");
    db.close();
    const schema = await inspectSqliteDatabase(dbFile);
    const sqlCaps = sqliteTableCapabilities(schema);
    const listCap = sqlCaps.find(c => c.id === "list_profiles");
    expect(listCap).toBeDefined();
    expect(validateCapabilityInput(listCap!, {})).toEqual({});

    const pkg = validateConnectPackage({
      irVersion: "2.0",
      id: "sql-defaults",
      name: "SQLite Defaults",
      version: "1.0.0",
      description: "Verify empty args pagination default",
      sourceType: "custom",
      sessionStrategy: "stateless",
      exposedProtocols: { cli: true, mcp: true, acp: true },
      capabilities: [listCap!],
    });
    const res = await executeCapability(pkg, "list_profiles", {});
    expect(res.ok).toBe(true);
    expect(Array.isArray(res.output)).toBe(true);
    expect((res.output as unknown[]).length).toBe(2);
  });

  it("exposes Control MCP over real stdio transport, hot-reloads external registrations, converts software, and invokes converted capabilities", async ctx => {
    const root = await makeScratch(ctx);
    const stateDir = join(root, "econnect-home");
    const dbFile = join(root, "app.sqlite");
    const db = new DatabaseSync(dbFile);
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT); INSERT INTO notes (title) VALUES ('mcp-hello'), ('mcp-world');");
    db.close();

    const firstText = (result: unknown) => ((result as { content: Array<{ text: string }> }).content[0]).text;

    const cliEntry = resolve(import.meta.dirname, "../../../apps/cli/dist/index.js");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliEntry, "mcp", "--tool-mode", "hybrid"],
      env: { ...process.env, ECONNECT_HOME: stateDir },
      stderr: "pipe",
    });
    const client = new Client({ name: "wave17-mcp-test", version: "1.0.0" });
    await client.connect(transport);
    ctx.onTestFinished(async () => { await client.close().catch(() => undefined); });

    // 1) Initial control tools include ec_convert_software & ec_call_capability
    const initialTools = await client.listTools();
    expect(initialTools.tools.some(t => t.name === "ec_convert_software")).toBe(true);
    expect(initialTools.tools.some(t => t.name === "ec_call_capability")).toBe(true);

    // 2) Convert a target directly through Control MCP (`ec_convert_software`)
    const convRes = await client.callTool({
      name: "ec_convert_software",
      arguments: { target: dbFile, id: "notes-app", name: "Notes App", register: true },
    });
    expect(convRes.isError).not.toBe(true);
    const convData = JSON.parse(firstText(convRes)) as { detectedKind: string; package: { id: string; capabilityCount: number } };
    expect(convData.package.id).toBe("notes-app");
    expect(convData.detectedKind).toBe("sqlite");
    expect(convData.package.capabilityCount).toBeGreaterThan(0);

    // 3) Newly converted package tools are now discoverable via ec_search_capabilities & tools/list
    const searchRes = await client.callTool({
      name: "ec_search_capabilities",
      arguments: { query: "notes", packageId: "notes-app" },
    });
    expect(searchRes.isError).not.toBe(true);
    expect(firstText(searchRes)).toContain("list_notes");

    const updatedTools = await client.listTools();
    expect(updatedTools.tools.some(t => t.name === "notes-app.list_notes")).toBe(true);

    // 4) Execute converted capability both via ec_call_capability (with empty `{}`) and dynamic tool
    const callRes = await client.callTool({
      name: "ec_call_capability",
      arguments: { packageId: "notes-app", capabilityId: "list_notes", args: {} },
    });
    expect(callRes.isError).not.toBe(true);
    expect(firstText(callRes)).toContain("mcp-hello");

    const directToolRes = await client.callTool({ name: "notes-app.list_notes", arguments: {} });
    expect(directToolRes.isError).not.toBe(true);
    expect(firstText(directToolRes)).toContain("mcp-world");

    // 5) Simulate an external CLI/Desktop process registering another package on disk; MCP server must hot-reload it!
    const externalRegistry = new PackageRegistry({ stateDir });
    const extPkg = validateConnectPackage({
      irVersion: "2.0",
      id: "ext-pkg",
      name: "External Pkg",
      version: "1.0.0",
      description: "Externally written package",
      sourceType: "custom",
      sessionStrategy: "stateless",
      exposedProtocols: { cli: true, mcp: true, acp: true },
      capabilities: [{
        id: "ping",
        name: "Ping",
        description: "No-op ping",
        safetyLevel: "read-only",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        binding: { type: "exec", binary: "/bin/echo", argsTemplate: ["pong"] },
        evidence: [],
      }],
    });
    await externalRegistry.register(extPkg, { replace: true });
    const afterExternalTools = await client.listTools();
    expect(afterExternalTools.tools.some(t => t.name === "ext-pkg.ping")).toBe(true);

    // 6) Verify fuzzy suggestion hint when calling a misspelled capabilityId
    const typoRes = await client.callTool({
      name: "ec_call_capability",
      arguments: { packageId: "notes-app", capabilityId: "list-notes", args: {} },
    });
    expect(typoRes.isError).toBe(true);
    expect(firstText(typoRes)).toContain("Did you mean: list_notes");
  });
});
