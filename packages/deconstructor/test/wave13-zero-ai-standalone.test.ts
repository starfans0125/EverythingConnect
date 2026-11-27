import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createPackage } from "@electron/asar";
import { resolveAxProbe } from "@everything-connect/drivers";
import { expect, it, type TestContext } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "../../daemon/dist/index.js";
import { compileDeterministicGoal, filterCapabilitiesByProfile, genericAxCapabilities } from "../dist/index.js";

const run = promisify(execFile);
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const cli = join(workspace, "apps/cli/dist/index.js");

async function scratch({ onTestFinished }: TestContext) {
  const root = await mkdtemp(join(workspace, ".econnect-wave13-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

it("deterministically compiles CN and EN requirements into executable multi-step pipelines without AI", () => {
  const caps = genericAxCapabilities("com.example.zeroai");
  const cn = compileDeterministicGoal(
    "点击 Add One 然后 点击菜单 Fixture > Increment 然后 在 note-field 输入 hello-cn 然后 按快捷键 cmd+k 然后 等待 count:3 然后 读取窗口文本",
    caps,
  );
  expect(cn.steps.map(s => s.capabilityId)).toEqual([
    "ax-click-by-text",
    "ax-menu-click",
    "ax-fill-field",
    "ax-key-combo",
    "ax-wait-for",
    "ax-read-window-text",
  ]);
  expect(cn.steps[0].args).toEqual({ query: "Add One" });
  expect(cn.steps[1].args).toEqual({ menuPath: "Fixture > Increment" });
  expect(cn.steps[2].args).toEqual({ query: "note-field", text: "hello-cn" });
  expect(cn.steps[3].args).toEqual({ combo: "cmd+k" });
  expect(cn.steps[4].args).toEqual({ query: "count:3", timeoutMs: 5000 });
  expect(cn.pipelineCapability?.binding.type).toBe("pipeline");

  const en = compileDeterministicGoal(
    "click Save then menu File > Export then fill filename with report.pdf then focus window then read window",
    caps,
  );
  expect(en.steps.map(s => s.capabilityId)).toEqual([
    "ax-click-by-text",
    "ax-menu-click",
    "ax-fill-field",
    "ax-window-action",
    "ax-read-window-text",
  ]);
  expect(en.steps[3].args).toEqual({ operation: "focus" });

  const readOnlyProfile = filterCapabilitiesByProfile(caps, "data-read");
  expect(readOnlyProfile.every(c => c.safetyLevel === "read-only")).toBe(true);
});

it("runs zero-AI `ec unpack` CLI to unpack an Electron .app, extract ASAR sources, compile goal workflow, and export standalone bundle", async context => {
  const root = await scratch(context);
  const stateDir = join(root, "state");
  const appDir = join(root, "ZeroAiElectron.app");
  const contents = join(appDir, "Contents");
  const resources = join(contents, "Resources");
  const staging = join(root, "asar-src");
  await mkdir(resources, { recursive: true });
  await mkdir(staging, { recursive: true });

  await writeFile(join(contents, "Info.plist"), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    "<key>CFBundleIdentifier</key><string>com.acme.wave13zeroai</string>",
    "<key>CFBundleName</key><string>ZeroAiElectron</string>",
    "<key>CFBundleExecutable</key><string>ZeroAiElectron</string>",
    "</dict></plist>",
  ].join("\n"));
  await writeFile(join(staging, "package.json"), JSON.stringify({ name: "zero-ai-electron", main: "main.js" }));
  await writeFile(join(staging, "main.js"), "const { ipcMain } = require('electron'); ipcMain.handle('doc:export', (e, format) => format);\n");
  await writeFile(join(staging, "preload.js"), "const { contextBridge, ipcRenderer } = require('electron'); contextBridge.exposeInMainWorld('docApi', { exportDoc: (format) => ipcRenderer.invoke('doc:export', format) });\n");
  await createPackage(staging, join(resources, "app.asar"));

  const outDir = join(root, "unpacked-workspace");
  const env = { ...process.env, ECONNECT_HOME: stateDir };
  const { stdout } = await run(process.execPath, [
    cli, "unpack", appDir, "--out", outDir,
    "--profile", "automation",
    "--goal", "读取窗口文本",
    "--export-target", "cli",
    "--json",
  ], { env, timeout: 30_000 });

  const unpacked = JSON.parse(stdout);
  expect(unpacked.conversion.detectedKind).toBe("macos-app");
  expect(unpacked.conversion.verification.summary.failed).toBe(0);
  expect(unpacked.unpackedAsars).toHaveLength(1);
  expect(unpacked.unpackedAsars[0].extracted.length).toBeGreaterThanOrEqual(3);
  const nativeSteps = process.platform === "darwin" ? [expect.objectContaining({ capabilityId: "ax-read-window-text" })] : [];
  expect(unpacked.conversion.goalPlan.steps).toEqual(nativeSteps);

  // Verify real artifacts written to disk without any AI Agent
  expect(existsSync(join(outDir, "manifest.json"))).toBe(true);
  expect(existsSync(join(outDir, "connect-ir.json"))).toBe(true);
  expect(existsSync(join(outDir, "connect-ir.yaml"))).toBe(true);
  expect(existsSync(join(outDir, "SKILL.md"))).toBe(true);
  expect(existsSync(join(outDir, "openapi.json"))).toBe(true);
  expect(existsSync(join(outDir, "report.json"))).toBe(true);
  expect(existsSync(join(outDir, "asar", "preload.js"))).toBe(true);
  expect(await readFile(join(outDir, "asar", "preload.js"), "utf8")).toContain("doc:export");
  expect(existsSync(join(outDir, "standalone", "package.json"))).toBe(true);
}, 35_000);

it("auto-launches, unpacks live menus, verifies native control readiness, and executes zero-AI CLI & multi-step workflows on a real macOS Cocoa app", async context => {
  if (process.platform !== "darwin") return;
  const probe = resolveAxProbe();
  if (!probe) return;
  const permOut = JSON.parse((await run(probe, ["check-permission"], { timeout: 5_000 })).stdout);
  if (!permOut?.data?.trusted) return;

  const root = await scratch(context);
  const stateDir = join(root, "state");
  const suffix = root.slice(-8).toLowerCase().replace(/[^a-z0-9]/g, "x");
  const bundleId = "org.everythingconnect.wave13." + suffix;
  const appPath = join(root, "Wave13ZeroAiApp.app");
  const contents = join(appPath, "Contents");
  const binary = join(contents, "MacOS", "Wave13Fixture");
  const swiftSrc = join(root, "Wave13Fixture.swift");
  await mkdir(dirname(binary), { recursive: true });
  await writeFile(join(contents, "Info.plist"), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    "<key>CFBundleIdentifier</key><string>" + bundleId + "</string>",
    "<key>CFBundleName</key><string>Wave13ZeroAiApp</string>",
    "<key>CFBundleExecutable</key><string>Wave13Fixture</string>",
    "<key>CFBundlePackageType</key><string>APPL</string>",
    "</dict></plist>",
  ].join("\n"));

  await writeFile(swiftSrc, [
    "import AppKit",
    "final class Controller: NSObject {",
    "  var count = 0",
    "  var statusLabel: NSTextField!",
    "  var noteField: NSTextField!",
    "  @objc func increment(_ sender: Any?) {",
    "    count += 1",
    '    statusLabel.stringValue = "count:\\(count)"',
    "  }",
    "  @objc func clearNote(_ sender: Any?) {",
    '    noteField.stringValue = ""',
    "  }",
    "}",
    "let app = NSApplication.shared",
    "app.setActivationPolicy(.regular)",
    "let controller = Controller()",
    "let mainMenu = NSMenu()",
    "let appMenuItem = NSMenuItem()",
    "mainMenu.addItem(appMenuItem)",
    "let appMenu = NSMenu()",
    'appMenu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")',
    "appMenuItem.submenu = appMenu",
    'let fixtureMenuItem = NSMenuItem(title: "Fixture", action: nil, keyEquivalent: "")',
    "mainMenu.addItem(fixtureMenuItem)",
    'let fixtureMenu = NSMenu(title: "Fixture")',
    'let incMenuItem = NSMenuItem(title: "Increment", action: #selector(Controller.increment(_:)), keyEquivalent: "k")',
    "incMenuItem.keyEquivalentModifierMask = [.command]",
    "incMenuItem.target = controller",
    "fixtureMenu.addItem(incMenuItem)",
    'let clearItem = NSMenuItem(title: "Clear Note", action: #selector(Controller.clearNote(_:)), keyEquivalent: "")',
    "clearItem.target = controller",
    "fixtureMenu.addItem(clearItem)",
    "fixtureMenuItem.submenu = fixtureMenu",
    "app.mainMenu = mainMenu",
    "let window = NSWindow(contentRect: NSRect(x: 160, y: 160, width: 340, height: 180),",
    "                      styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)",
    'window.title = "Wave 13 Zero-AI Control"',
    'let statusLabel = NSTextField(labelWithString: "count:0")',
    "statusLabel.frame = NSRect(x: 20, y: 136, width: 300, height: 22)",
    'statusLabel.setAccessibilityIdentifier("status-label")',
    "controller.statusLabel = statusLabel",
    "window.contentView!.addSubview(statusLabel)",
    "let noteField = NSTextField(frame: NSRect(x: 20, y: 98, width: 300, height: 24))",
    'noteField.stringValue = ""',
    'noteField.setAccessibilityIdentifier("note-field")',
    "controller.noteField = noteField",
    "window.contentView!.addSubview(noteField)",
    "let secretField = NSSecureTextField(frame: NSRect(x: 20, y: 60, width: 300, height: 24))",
    'secretField.stringValue = "never-leak-zero-ai"',
    'secretField.setAccessibilityIdentifier("secret-field")',
    "window.contentView!.addSubview(secretField)",
    'let button = NSButton(title: "Add One", target: controller, action: #selector(Controller.increment(_:)))',
    "button.frame = NSRect(x: 20, y: 18, width: 120, height: 28)",
    'button.setAccessibilityIdentifier("inc-btn")',
    "window.contentView!.addSubview(button)",
    "window.makeKeyAndOrderFront(nil)",
    "app.activate(ignoringOtherApps: true)",
    "app.run()",
  ].join("\n"));

  await run("/usr/bin/swiftc", [swiftSrc, "-o", binary, "-module-cache-path", join(root, "module-cache")], {
    timeout: 15_000, env: { ...process.env, TMPDIR: relative(process.cwd(), root) + "/" },
  });

  const env = { ...process.env, ECONNECT_HOME: stateDir, EC_AX_PROBE_PATH: probe };
  let launchedPid: number | undefined;
  try {
    // 1. App is NOT running yet! `ec convert --launch --verify-native --save --goal ...` launches, extracts live menus & verifies native control!
    const convOut = JSON.parse((await run(process.execPath, [
      cli, "convert", appPath, "--launch", "--verify-native", "--save", "--replace",
      "--goal", "点击 Add One 然后 点击菜单 Fixture > Increment 然后 在 note-field 输入 zero-ai-ok 然后 读取窗口文本",
      "--json",
    ], { env, timeout: 30_000 })).stdout);

    launchedPid = convOut.nativeControl?.pid;
    expect(launchedPid).toBeTypeOf("number");
    expect(convOut.strategies).toContain("auto-launch-app");
    expect(convOut.nativeControl.guaranteedNativeControl).toBe(true);
    expect(convOut.nativeControl.canControlMenus).toBe(true);
    expect(convOut.nativeControl.canInspectUi).toBe(true);
    expect(convOut.nativeControl.windowCount).toBeGreaterThanOrEqual(1);
    expect(convOut.verification.summary.failed).toBe(0);
    expect(convOut.verification.summary.skipped).toBe(0);

    // Live menu bar item automatically synthesized as a named zero-arg capability!
    const capIds: string[] = convOut.package.capabilities.map((c: { id: string }) => c.id);
    expect(capIds).toContain("menu-fixture-increment");
    expect(capIds).toContain("ax-click-by-text");
    expect(capIds).toContain("ax-fill-field");
    expect(capIds).toContain("ax-wait-for");
    expect(capIds).toContain("ax-window-action");
    expect(convOut.goalPlan.steps).toHaveLength(4);

    const pkgId: string = convOut.package.id;

    // 2. Standalone zero-AI `ec control` CLI commands (NO selectors needed, NO AI!)
    const menusRes = JSON.parse((await run(process.execPath, [cli, "control", "menus", pkgId, "--json"], { env, timeout: 10_000 })).stdout);
    expect(menusRes.ok).toBe(true);
    expect(menusRes.data.items.some((m: { path: string; shortcut?: string }) =>
      m.path === "Fixture > Increment" && m.shortcut === "cmd+k")).toBe(true);

    // Click by visible text ("Add One") -> count:0 -> count:1
    const clickRes = JSON.parse((await run(process.execPath, [cli, "control", "click", pkgId, "Add One", "--json"], { env, timeout: 10_000 })).stdout);
    expect(clickRes.ok).toBe(true);

    // Click native menu bar ("Fixture > Increment") -> count:1 -> count:2
    const menuRes = JSON.parse((await run(process.execPath, [cli, "control", "menu", pkgId, "Fixture > Increment", "--json"], { env, timeout: 10_000 })).stdout);
    expect(menuRes.ok).toBe(true);

    // Send native keyboard shortcut ("cmd+k") -> count:2 -> count:3
    const keyRes = JSON.parse((await run(process.execPath, [cli, "control", "key", pkgId, "cmd+k", "--json"], { env, timeout: 10_000 })).stdout);
    expect(keyRes.ok).toBe(true);

    // Fill text field by label/id ("note-field") -> "hello without ai"
    const fillRes = JSON.parse((await run(process.execPath, [cli, "control", "fill", pkgId, "note-field", "hello without ai", "--json"], { env, timeout: 10_000 })).stdout);
    expect(fillRes.ok).toBe(true);

    // Wait for mutated window text "count:3"
    const waitRes = JSON.parse((await run(process.execPath, [cli, "control", "wait", pkgId, "count:3", "--timeout", "3000", "--json"], { env, timeout: 10_000 })).stdout);
    expect(waitRes.ok).toBe(true);
    expect(waitRes.data.found).toBe(true);

    // Read window text -> confirms count:3 + "hello without ai", excludes password!
    const readRes = JSON.parse((await run(process.execPath, [cli, "control", "read", pkgId, "--json"], { env, timeout: 10_000 })).stdout);
    expect(readRes.ok).toBe(true);
    const joined1 = (readRes.data.texts as { value: string }[]).map(t => t.value).join("\n");
    expect(joined1).toContain("count:3");
    expect(joined1).toContain("hello without ai");
    expect(joined1).not.toContain("never-leak-zero-ai");

    // Password field MUST be strictly blocked by AXFillField
    await expect(run(process.execPath, [cli, "control", "fill", pkgId, "secret-field", "nope", "--json"], { env, timeout: 10_000 }))
      .rejects.toMatchObject({ stdout: expect.stringContaining("AX_SECURE_FIELD_BLOCKED") });

    // 3. Execute ONE chained multi-step natural workflow WITHOUT ANY AI (`ec control run`)!
    const runRes = JSON.parse((await run(process.execPath, [
      cli, "control", "run", pkgId,
      "点击 Add One 然后 点击菜单 Fixture > Increment 然后 在 note-field 输入 chained-zero-ai-ok 然后 等待 count:5 然后 读取窗口文本",
      "--json",
    ], { env, timeout: 15_000 })).stdout);
    expect(runRes.ok).toBe(true);
    expect(runRes.plan.steps).toHaveLength(5);
    const finalTexts = (runRes.data.lastOutput.texts as { value: string }[]).map(t => t.value).join("\n");
    expect(finalTexts).toContain("count:5");
    expect(finalTexts).toContain("chained-zero-ai-ok");
    expect(finalTexts).not.toContain("never-leak-zero-ai");

    // 4. Verify live daemon `/api/native-control` route (backing Studio Native Control Deck)
    const daemon = new EverythingConnectDaemon({ stateDir, port: 0, driverContext: { axProbeBinaryPath: probe } });
    await daemon.start();
    const client = new DaemonClient({ stateDir, fallback: false });
    try {
      const apiVerify = await client.nativeControl({ packageId: pkgId, action: "verify" });
      expect(apiVerify.ok).toBe(true);
      expect((apiVerify.data as { guaranteedNativeControl: boolean }).guaranteedNativeControl).toBe(true);
      const apiWin = await client.nativeControl({ packageId: pkgId, action: "window", value: "list" });
      expect(apiWin.ok).toBe(true);
      expect((apiWin.data as { count: number }).count).toBeGreaterThanOrEqual(1);
    } finally {
      await client.close();
      await daemon.close();
    }
  } finally {
    if (launchedPid) {
      try { process.kill(launchedPid, "SIGKILL"); } catch { /* Already exited. */ }
    }
  }
}, 50_000);
