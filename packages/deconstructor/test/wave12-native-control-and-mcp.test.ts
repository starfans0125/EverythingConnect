import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { createPackage } from "@electron/asar";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveAxProbe } from "@everything-connect/drivers";
import { expect, it, type TestContext } from "vitest";
import {
  convertSoftware, EverythingConnectControlMcpServer, PackageRegistry,
} from "../../daemon/dist/index.js";
import {
  deconstructTarget, listAsarFiles, readAsarFile, scanElectronJavaScript, unpackAsarFiles, verifyPackageContracts,
  type ElectronData,
} from "../dist/index.js";

const run = promisify(execFile);
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const cli = join(workspace, "apps/cli/dist/index.js");

async function scratch({ onTestFinished }: TestContext) {
  const root = await mkdtemp(join(workspace, ".econnect-wave12-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

function parseToolJson(raw: unknown): any {
  const result = (raw && typeof raw === "object" ? raw : {}) as { isError?: unknown; content?: unknown };
  const items = Array.isArray(result.content) ? result.content as { type?: string; text?: string }[] : [];
  const text = items.find(item => item.type === "text")?.text ?? "";
  if (result.isError) throw new Error("Tool returned error: " + text);
  return JSON.parse(text);
}

it("uses slash-separated ASAR member names for nested files on every platform", async context => {
  const root = await scratch(context);
  const staging = join(root, "staging");
  const archive = join(root, "nested.asar");
  const member = "dist/chunks/nested.txt";
  await mkdir(join(staging, "dist", "chunks"), { recursive: true });
  await writeFile(join(staging, member), "nested");
  await createPackage(staging, archive);

  expect(await listAsarFiles(archive)).toEqual([member]);
  expect((await readAsarFile(archive, member)).toString()).toBe("nested");
  await expect(readAsarFile(archive, "dist\\chunks\\nested.txt")).rejects.toThrow(/Invalid archive member/);
  const out = join(root, "out");
  const result = await unpackAsarFiles(archive, out);
  expect(result.extracted).toEqual([{ file: member, bytes: 6 }]);
  expect(await readFile(join(out, member), "utf8")).toBe("nested");
});

it("unpacks large/minified Electron ASARs with lexical scope isolation, Object.entries bridge loops, direct IPC channels, and safe disk extraction", async context => {
  const root = await scratch(context);
  const appDir = join(root, "AcmeElectron.app");
  const contents = join(appDir, "Contents");
  const resources = join(contents, "Resources");
  const staging = join(root, "asar-src");
  await mkdir(join(staging, "dist"), { recursive: true });
  await mkdir(join(staging, "node_modules", "noop"), { recursive: true });
  await mkdir(resources, { recursive: true });

  await writeFile(join(contents, "Info.plist"), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    "<key>CFBundleIdentifier</key><string>com.acme.wave12electron</string>",
    "<key>CFBundleName</key><string>AcmeElectron</string>",
    "<key>CFBundleShortVersionString</key><string>2.0.0</string>",
    "<key>CFBundleExecutable</key><string>AcmeElectron</string>",
    "</dict></plist>",
  ].join("\n"));

  await writeFile(join(staging, "package.json"), JSON.stringify({ name: "acme-electron", main: "dist/entry.js" }));
  await writeFile(join(staging, "dist", "entry.js"), "console.log('boot');\n");
  await writeFile(join(staging, "node_modules", "noop", "index.js"), "module.exports = {};\n");
  // Add 140 filler chunks (exceeds default maxJsFiles=120) so only fast Buffer pre-scan reaches zzz-*.js!
  for (let i = 0; i < 140; i++) {
    await writeFile(join(staging, "dist", `chunk-${String(i).padStart(3, "0")}.js`), `export const c${i} = ${i};\n`);
  }

  // Minified Vite-style preload with registry helper + Object.entries exposeInMainWorld loop
  await writeFile(join(staging, "dist", "zzz-preload-chunk.js"), [
    "const __toESM = m => m;",
    "const e = __toESM(require('electron'));",
    "const { ipcRenderer: a } = e;",
    "function registerServices(reg) {",
    "  reg['acme.internal.editor'] = reg['acme.internal.editor'] || {};",
    "  reg['acme.internal.editor'].Commands = {",
    "    saveDoc: (docId, text = 'draft') => a.invoke('editor:save', docId, text),",
    "    ping: () => a.invoke('editor:ping'),",
    "  };",
    "}",
    "const u = {};",
    "registerServices(u);",
    "for (const [k, v] of Object.entries(u)) {",
    "  e.contextBridge.exposeInMainWorld(k, v);",
    "}",
  ].join("\n"));

  // Minified main bundle with scoped `ipcMain: i` AND unrelated shadowed `var i` / `function f(i)`
  await writeFile(join(staging, "dist", "zzz-main-chunk.js"), [
    "(() => {",
    "  const { ipcMain: i } = require('electron');",
    "  i.handle('editor:save', (ev, docId, text = 'draft') => ({ ok: true, docId, text }));",
    "  i.handle('vault:list', (ev, limit = 20) => []);",
    "  i.on('window:focus', (ev, winId) => {});",
    "  function unrelated(i) { i.on('shadowed-event', () => {}); }",
    "  unrelated({ on() {} });",
    "})();",
    "(() => {",
    "  const i = { on() {}, handle() {} };",
    "  i.on('false-positive-event', () => {});",
    "  i.handle('false-positive-handle', () => {});",
    "})();",
  ].join("\n"));

  const asarPath = join(resources, "app.asar");
  await createPackage(staging, asarPath);

  // Unit check lexical scope isolation directly
  const mainSrc = await readFile(join(staging, "dist", "zzz-main-chunk.js"), "utf8");
  const mainFindings = scanElectronJavaScript(mainSrc, "dist/zzz-main-chunk.js");
  expect(mainFindings.map(f => f.name)).toContain("editor:save");
  expect(mainFindings.map(f => f.name)).toContain("vault:list");
  expect(mainFindings.map(f => f.name)).toContain("window:focus");
  expect(mainFindings.map(f => f.name)).not.toContain("shadowed-event");
  expect(mainFindings.map(f => f.name)).not.toContain("false-positive-event");
  expect(mainFindings.map(f => f.name)).not.toContain("false-positive-handle");

  // Full conversion via convertSoftware
  const stateDir = join(root, "state");
  const registry = new PackageRegistry({ stateDir });
  const converted = await convertSoftware(registry, { target: appDir, register: true, verify: true });
  expect(converted.detectedKind).toBe("macos-app");
  expect(converted.strategies).toContain("electron-cdp-launcher");
  const ids = converted.package.capabilities.map(c => c.id);
  expect(ids).toContain("inspect-acme.internal.editor");
  expect(ids).toContain("bridge-acme.internal.editor-commands.savedoc");
  expect(ids).toContain("bridge-acme.internal.editor-commands.ping");
  // Direct IPC handlers not covered by a bridge become executable ipc-* capabilities
  expect(ids).toContain("ipc-vault-list");
  expect(ids).toContain("ipc-window-focus");
  // editor:save is already correlated with Commands.saveDoc, so not duplicated as ipc-editor-save
  expect(ids).not.toContain("ipc-editor-save");
  expect(ids).toContain("launch-with-cdp");
  for (const action of ["ax-menu-click", "ax-read-window-text", "ax-click-element", "ax-type-text", "ax-key-combo"]) {
    expect(ids.includes(action)).toBe(process.platform === "darwin");
  }
  expect(converted.verification?.summary.failed).toBe(0);
  expect(converted.verification?.summary.skipped).toBe(0);

  // Safe ASAR unpacking to disk + symlink rejection
  const unpackDir = join(root, "unpacked");
  const unpacked = await unpackAsarFiles(asarPath, unpackDir, { filter: "zzz-" });
  expect(unpacked.extracted.map(e => e.file).sort()).toEqual(["dist/zzz-main-chunk.js", "dist/zzz-preload-chunk.js"]);
  expect(await readFile(join(unpackDir, "dist/zzz-preload-chunk.js"), "utf8")).toContain("acme.internal.editor");

  const symOut = join(root, "sym-out");
  await symlink(unpackDir, symOut, process.platform === "win32" ? "junction" : "dir");
  await expect(unpackAsarFiles(asarPath, symOut)).rejects.toThrow(/Symbolic/i);
}, 30_000);

it("genuinely unpacks real installed Electron apps (Obsidian / Claude) when present on macOS", async context => {
  if (process.platform !== "darwin") return;
  const root = await scratch(context);
  const registry = new PackageRegistry({ stateDir: join(root, "state") });

  if (existsSync("/Applications/Obsidian.app")) {
    const obsidian = await convertSoftware(registry, { target: "/Applications/Obsidian.app", verify: true, register: false });
    const l2 = obsidian.deconstructReport?.probes.find(p => p.layer === "L2-ELECTRON");
    const l2Data = l2?.data as ElectronData | undefined;
    expect(l2Data?.filesScanned).toBeGreaterThanOrEqual(2);
    // Obsidian's 3.73 MiB app.js and 60 KB main.js must both be scanned without per-file skip
    expect(l2?.diagnostics.some(d => d.includes("above the per-file limit"))).toBe(false);
    expect(obsidian.package.capabilities.some(c => c.id.startsWith("ipc-"))).toBe(true);
    expect(obsidian.package.capabilities.some(c => c.id === "launch-with-cdp")).toBe(true);
    expect(obsidian.package.capabilities.some(c => c.id === "open-obsidian-url")).toBe(true);
    expect(obsidian.package.capabilities.some(c => c.id === "ax-menu-click")).toBe(true);
    expect(obsidian.verification?.summary.failed).toBe(0);
  }

  if (existsSync("/Applications/Claude.app")) {
    const claude = await convertSoftware(registry, { target: "/Applications/Claude.app", verify: true, register: false });
    const l2 = claude.deconstructReport?.probes.find(p => p.layer === "L2-ELECTRON");
    const l2Data = l2?.data as ElectronData | undefined;
    expect(l2Data?.filesScanned).toBeGreaterThan(10);
    expect(claude.package.capabilities.some(c => c.id.startsWith("inspect-"))).toBe(true);
    expect(claude.package.capabilities.some(c => c.id.startsWith("ipc-") || c.id.startsWith("bridge-"))).toBe(true);
    expect(claude.package.capabilities.some(c => c.id === "launch-with-cdp")).toBe(true);
    expect(claude.verification?.summary.failed).toBe(0);
  }
}, 45_000);

it("converts and natively controls a real live macOS Cocoa app via Control MCP (AXClick, AXMenuClick, AXKeyCombo, AXTypeText, AXReadWindowText, secure-field guard)", async context => {
  if (process.platform !== "darwin") return;
  const probe = resolveAxProbe();
  if (!probe) return;
  const permOut = JSON.parse((await run(probe, ["check-permission"], { timeout: 5_000 })).stdout);
  if (!permOut?.data?.trusted) return;

  const root = await scratch(context);
  const suffix = root.slice(-8).toLowerCase().replace(/[^a-z0-9]/g, "x");
  const bundleId = "org.everythingconnect.wave12." + suffix;
  const appPath = join(root, "Wave12LiveControl.app");
  const contents = join(appPath, "Contents");
  const binary = join(contents, "MacOS", "Wave12Fixture");
  const swiftSrc = join(root, "Wave12Fixture.swift");
  await mkdir(dirname(binary), { recursive: true });
  await writeFile(join(contents, "Info.plist"), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    "<key>CFBundleIdentifier</key><string>" + bundleId + "</string>",
    "<key>CFBundleName</key><string>Wave12LiveControl</string>",
    "<key>CFBundleExecutable</key><string>Wave12Fixture</string>",
    "<key>CFBundlePackageType</key><string>APPL</string>",
    "</dict></plist>",
  ].join("\n"));

  await writeFile(swiftSrc, [
    "import AppKit",
    "final class Controller: NSObject {",
    "  var count = 0",
    "  var statusLabel: NSTextField!",
    "  @objc func increment(_ sender: Any?) {",
    "    count += 1",
    '    statusLabel.stringValue = "count:\\(count)"',
    "  }",
    "}",
    "let app = NSApplication.shared",
    "app.setActivationPolicy(.regular)",
    "let controller = Controller()",
    // Real native menu bar: App menu + Fixture menu with Increment (Cmd+K)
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
    "fixtureMenuItem.submenu = fixtureMenu",
    "app.mainMenu = mainMenu",
    // Real window with button, editable text field, status label, and secure password field
    "let window = NSWindow(contentRect: NSRect(x: 120, y: 120, width: 340, height: 180),",
    "                      styleMask: [.titled, .closable], backing: .buffered, defer: false)",
    'window.title = "Wave 12 Native Control"',
    'let statusLabel = NSTextField(labelWithString: "count:0")',
    "statusLabel.frame = NSRect(x: 20, y: 136, width: 300, height: 22)",
    'statusLabel.setAccessibilityIdentifier("status-label")',
    "controller.statusLabel = statusLabel",
    "window.contentView!.addSubview(statusLabel)",
    "let noteField = NSTextField(frame: NSRect(x: 20, y: 98, width: 300, height: 24))",
    'noteField.stringValue = ""',
    'noteField.setAccessibilityIdentifier("note-field")',
    "window.contentView!.addSubview(noteField)",
    "let secretField = NSSecureTextField(frame: NSRect(x: 20, y: 60, width: 300, height: 24))",
    'secretField.stringValue = "top-secret-wave12-password"',
    'secretField.setAccessibilityIdentifier("secret-field")',
    "window.contentView!.addSubview(secretField)",
    'let button = NSButton(title: "Add One", target: controller, action: #selector(Controller.increment(_:)))',
    "button.frame = NSRect(x: 20, y: 18, width: 120, height: 28)",
    'button.setAccessibilityIdentifier("inc-btn")',
    "window.contentView!.addSubview(button)",
    "window.makeKeyAndOrderFront(nil)",
    "app.activate(ignoringOtherApps: true)",
    'DispatchQueue.main.async { print("READY"); fflush(stdout) }',
    "app.run()",
  ].join("\n"));

  // Compile with relative ASCII TMPDIR (swiftc rejects non-ASCII absolute TMPDIR)
  await run("/usr/bin/swiftc", [swiftSrc, "-o", binary, "-module-cache-path", join(root, "module-cache")], {
    timeout: 15_000, env: { ...process.env, TMPDIR: relative(process.cwd(), root) + "/" },
  });

  const child = spawn(binary, [], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<void>(resolveExit => child.once("close", () => resolveExit()));
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      let stdout = "", stderr = "";
      const timer = setTimeout(() => done(new Error("Fixture READY timeout: " + stderr)), 10_000);
      const onClose = (code: number | null) => done(new Error("Fixture exited early (" + code + "): " + stderr));
      const onOut = (chunk: Buffer) => { stdout += chunk.toString(); if (/(^|\n)READY\n/.test(stdout)) done(); };
      const onErr = (chunk: Buffer) => { stderr += chunk.toString(); };
      function done(err?: Error) {
        clearTimeout(timer);
        child.off("close", onClose).off("error", done);
        child.stdout.off("data", onOut).resume();
        child.stderr.off("data", onErr).resume();
        if (err) rejectReady(err); else resolveReady();
      }
      child.once("close", onClose).once("error", done);
      child.stdout.on("data", onOut);
      child.stderr.on("data", onErr);
    });

    // Wait for Accessibility server to expose the window & button
    const waitDeadline = Date.now() + 8_000;
    while (Date.now() < waitDeadline) {
      const check = await run(probe, ["dump", "--bundle-id", bundleId, "--max-depth", "5"], { timeout: 3_000 })
        .catch(() => ({ stdout: "" }));
      if (check.stdout.includes("inc-btn")) break;
      await delay(120);
    }

    // Connect an external MCP Client to EverythingConnect Control MCP server
    const control = new EverythingConnectControlMcpServer({
      stateDir: join(root, "state"),
      driverContext: { axProbeBinaryPath: probe, timeoutMs: 10_000 },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await control.connect(serverTransport);
    const client = new Client({ name: "external-agent", version: "1.0.0" });
    await client.connect(clientTransport);

    try {
      // 1. Agent converts the live Cocoa .app via ec_convert_software
      const conv = parseToolJson(await client.callTool({
        name: "ec_convert_software",
        arguments: { target: appPath, pid: child.pid, register: true, exposeProtocols: { cli: true, mcp: true } },
      }));
      const pkgId: string = conv.package.id;
      expect(conv.verification.summary.failed).toBe(0);
      expect(conv.verification.summary.skipped).toBe(0);

      // 2. Snapshot & Find live UI elements
      const snap = parseToolJson(await client.callTool({
        name: "ec_call_capability",
        arguments: { packageId: pkgId, capabilityId: "ax-snapshot-ui", args: {} },
      }));
      expect(snap.ok).toBe(true);
      expect(JSON.stringify(snap.output)).toContain("inc-btn");
      expect(JSON.stringify(snap.output)).not.toContain("top-secret-wave12-password");

      const foundBtn = parseToolJson(await client.callTool({
        name: "ec_call_capability",
        arguments: { packageId: pkgId, capabilityId: "ax-find-ui", args: { query: "inc-btn" } },
      }));
      const btnSelector: string = foundBtn.output.elements[0].selectorPath;
      expect(btnSelector).toContain("AXButton");

      // 3. AXClick on the live button -> count:0 -> count:1
      const clickRes = parseToolJson(await client.callTool({
        name: "ec_call_capability",
        arguments: { packageId: pkgId, capabilityId: "ax-click-element", args: { selector: btnSelector } },
      }));
      expect(clickRes.ok).toBe(true);

      // 4. AXMenuClick on native macOS menu bar "Fixture > Increment" -> count:1 -> count:2
      const menuRes = parseToolJson(await client.callTool({
        name: "ec_call_capability",
        arguments: { packageId: pkgId, capabilityId: "ax-menu-click", args: { menuPath: "Fixture > Increment" } },
      }));
      expect(menuRes.ok).toBe(true);
      expect(menuRes.output.action).toBe("AXMenuClick");

      // 5. AXKeyCombo "cmd+k" -> triggers menu item keyEquivalent -> count:2 -> count:3
      const comboRes = parseToolJson(await client.callTool({
        name: "ec_call_capability",
        arguments: { packageId: pkgId, capabilityId: "ax-key-combo", args: { combo: "cmd+k" } },
      }));
      expect(comboRes.ok).toBe(true);
      await delay(150);

      // 6. AXTypeText into non-secure note field
      const foundField = parseToolJson(await client.callTool({
        name: "ec_call_capability",
        arguments: { packageId: pkgId, capabilityId: "ax-find-ui", args: { query: "note-field" } },
      }));
      const noteSelector: string = foundField.output.elements[0].selectorPath;
      const typeRes = parseToolJson(await client.callTool({
        name: "ec_call_capability",
        arguments: { packageId: pkgId, capabilityId: "ax-type-text", args: { selector: noteSelector, text: "hello native" } },
      }));
      expect(typeRes.ok).toBe(true);
      await delay(150);

      // 7. AXReadWindowText verifies live mutated window state AND excludes password field!
      const readRes = parseToolJson(await client.callTool({
        name: "ec_call_capability",
        arguments: { packageId: pkgId, capabilityId: "ax-read-window-text", args: {} },
      }));
      expect(readRes.ok).toBe(true);
      const joinedText = (readRes.output.texts as { value: string }[]).map(t => t.value).join("\n");
      expect(joinedText).toContain("count:3");
      expect(joinedText).toContain("hello native");
      expect(joinedText).not.toContain("top-secret-wave12-password");

      // 8. AXTypeText on NSSecureTextField MUST be strictly blocked (AX_SECURE_FIELD_BLOCKED)
      const secretAttempt = await client.callTool({
        name: "ec_call_capability",
        arguments: {
          packageId: pkgId,
          capabilityId: "ax-type-text",
          args: { selector: "AXApplication/AXWindow[@title='Wave 12 Native Control']/AXTextField[@id='secret-field']", text: "nope" },
        },
      });
      expect(secretAttempt.isError).toBe(true);
      expect(JSON.stringify(secretAttempt.content)).toContain("AX_SECURE_FIELD_BLOCKED");
    } finally {
      await client.close();
      await control.close();
    }
  } finally {
    child.kill();
    await exited;
  }
}, 40_000);

it("exposes EverythingConnect itself over stdio (`ec mcp`) and Streamable HTTP Control MCP with dynamic converted tools and guardrails", async context => {
  const root = await scratch(context);
  const stateDir = join(root, "state");

  // Prepare a real executable CLI tool and a sample ASAR archive + SQLite DB
  const toolBin = join(root, process.platform === "win32" ? "greetcli.exe" : "greetcli");
  if (process.platform === "win32") {
    const source = join(root, "Greet.cs");
    await writeFile(source, [
      "using System;",
      "class Greet { static int Main(string[] args) {",
      '  if (args.Length == 1 && args[0] == "--help") Console.WriteLine("Usage: greetcli <command>\\n\\nCommands:\\n  hello    Say hello to a user");',
      '  else if (args.Length == 2 && args[0] == "hello" && args[1] == "--help") Console.WriteLine("Usage: greetcli hello [options]\\n  --who <name>  Person to greet");',
      '  else if (args.Length == 3 && args[0] == "hello" && args[1] == "--who") Console.WriteLine("Hello " + args[2] + "!");',
      "  else return 2; return 0; } }",
    ].join("\n"));
    const compiler = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    await run(compiler, ["/nologo", "/target:exe", "/out:" + toolBin, source], { timeout: 10_000 });
  } else {
    await writeFile(toolBin, [
      "#!/bin/sh",
      'if [ "$1" = "--help" ]; then',
      '  echo "Usage: greetcli <command>"',
      '  echo ""',
      '  echo "Commands:"',
      '  echo "  hello    Say hello to a user"',
      '  exit 0',
      'fi',
      'if [ "$1" = "hello" ] && [ "$2" = "--help" ]; then',
      '  echo "Usage: greetcli hello [options]"',
      '  echo "  --who <name>  Person to greet"',
      '  exit 0',
      'fi',
      'if [ "$1" = "hello" ]; then',
      '  echo "Hello $3!"',
      '  exit 0',
      'fi',
    ].join("\n"), { mode: 0o700 });
  }

  const asarSrc = join(root, "mini-asar");
  await mkdir(asarSrc, { recursive: true });
  await writeFile(join(asarSrc, "preload.js"), "const { contextBridge, ipcRenderer } = require('electron'); contextBridge.exposeInMainWorld('miniApi', { echo: (msg) => ipcRenderer.invoke('mini:echo', msg) });\n");
  const asarFile = join(root, "mini.asar");
  await createPackage(asarSrc, asarFile);

  const dbPath = join(root, "items.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL); INSERT INTO items (title) VALUES ('alpha'), ('beta');");
  db.close();

  // Part A: Real spawned `ec mcp` stdio subprocess
  const stdioTransport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "mcp", "--state-dir", stateDir],
    env: { ...process.env, ECONNECT_HOME: stateDir } as Record<string, string>,
  });
  const stdioClient = new Client({ name: "wave12-stdio-agent", version: "1.0.0" });
  await stdioClient.connect(stdioTransport);
  try {
    const initialTools = (await stdioClient.listTools()).tools.map(t => t.name);
    expect(initialTools).toContain("ec_list_apps");
    expect(initialTools).toContain("ec_convert_software");
    expect(initialTools).toContain("ec_inspect_asar");
    expect(initialTools).toContain("ec_call_capability");
    expect(initialTools).toContain("ec_toggle_protocols");
    expect(initialTools).toContain("ec_export_package");
    expect(initialTools).toContain("ec_recover_toolkit");
    expect(initialTools).toContain("ec_search_capabilities");
    expect(initialTools).toContain("ec_unpack_software");
    expect(initialTools).toContain("ec_generate_toolkit");
    expect(initialTools).toContain("ec_get_receipt");
    expect(initialTools).toContain("ec_import_toolkit");
    expect(initialTools).toContain("ec_list_toolkit_installations");
    expect(initialTools).toContain("ec_uninstall_toolkit");
    expect(initialTools).toContain("ec_upgrade_toolkit");
    expect(initialTools).toContain("ec_rollback_toolkit");
    expect(initialTools).toContain("ec_toolkit_rollback_point");
    expect(initialTools).toContain("ec_verify_toolkit_installation");
    expect(initialTools).toContain("ec_get_installation_repair");
    expect(initialTools).toContain("ec_backup_toolkit_installation");
    expect(initialTools).toContain("ec_recover_task_receipt");
    expect(initialTools).toContain("ec_get_call_audit");
    expect(initialTools).toContain("ec_observe_job");
    expect(initialTools).toContain("ec_list_jobs");
    expect(initialTools.filter(n => n.startsWith("ec_"))).toHaveLength(35);

    // Overview resource + control prompt
    const resources = await stdioClient.listResources();
    expect(resources.resources.some(r => r.uri === "econnect://control/overview")).toBe(true);
    const prompt = await stdioClient.getPrompt({ name: "convert-and-control-app" });
    expect(JSON.stringify(prompt)).toContain("ec_convert_software");

    // Convert CLI tool via Control MCP with MCP exposure enabled
    const convertedCli = parseToolJson(await stdioClient.callTool({
      name: "ec_convert_software",
      arguments: { target: toolBin, id: "greetcli", exposeProtocols: { cli: true, mcp: true }, register: true },
    }));
    expect(convertedCli.detectedKind).toBe("cli");
    expect(convertedCli.package.id).toBe("greetcli");

    // Newly converted tool is IMMEDIATELY merged into tools/list!
    const afterConvertTools = (await stdioClient.listTools()).tools.map(t => t.name);
    expect(afterConvertTools).toContain("greetcli.hello");

    // Invoke converted capability directly as a dynamic MCP tool (mutating/read-only? let's check via dryRun or live)
    const callViaControl = parseToolJson(await stdioClient.callTool({
      name: "ec_call_capability",
      arguments: { packageId: "greetcli", capabilityId: "hello", args: { who: "Antigravity" }, approveDestructive: true },
    }));
    expect(callViaControl.ok).toBe(true);
    expect(String(callViaControl.rawText ?? callViaControl.output)).toContain("Hello Antigravity!");

    // Inspect & unpack ASAR through ec_inspect_asar
    const listed = parseToolJson(await stdioClient.callTool({
      name: "ec_inspect_asar",
      arguments: { target: asarFile, action: "list" },
    }));
    expect(listed.files).toEqual(["preload.js"]);

    const readRes = parseToolJson(await stdioClient.callTool({
      name: "ec_inspect_asar",
      arguments: { target: asarFile, action: "read", file: "preload.js" },
    }));
    expect(readRes.content).toContain("mini:echo");

    const unpackOut = join(root, "mcp-unpacked");
    const unpackedRes = parseToolJson(await stdioClient.callTool({
      name: "ec_inspect_asar",
      arguments: { target: asarFile, action: "unpack", outDir: unpackOut },
    }));
    expect(unpackedRes.extracted).toHaveLength(1);
    expect(await readFile(join(unpackOut, "preload.js"), "utf8")).toContain("miniApi");

    // Toggle MCP off -> dynamic tool disappears from tools/list, then re-enable before MCP export
    await stdioClient.callTool({ name: "ec_toggle_protocols", arguments: { packageId: "greetcli", mcp: false } });
    expect((await stdioClient.listTools()).tools.map(t => t.name)).not.toContain("greetcli.hello");
    await stdioClient.callTool({ name: "ec_toggle_protocols", arguments: { packageId: "greetcli", mcp: true } });
    expect((await stdioClient.listTools()).tools.map(t => t.name)).toContain("greetcli.hello");

    // Verify contracts, doctor, client configs (including controlMcp), and export standalone package
    const verified = parseToolJson(await stdioClient.callTool({ name: "ec_verify_contracts", arguments: { packageId: "greetcli" } }));
    expect(verified.summary.failed).toBe(0);
    const configs = parseToolJson(await stdioClient.callTool({ name: "ec_client_configs", arguments: {} }));
    expect(configs.controlMcp.stdio.mcpServers["everything-connect"].args).toContain("mcp");
    const exportDir = join(root, "exported-greet");
    const exported = parseToolJson(await stdioClient.callTool({
      name: "ec_export_package",
      arguments: { packageId: "greetcli", outDir: exportDir, target: "mcp" },
    }));
    expect(exported.files.length).toBeGreaterThan(0);
  } finally {
    await stdioClient.close();
  }

  // Part B: Loopback Streamable HTTP Control MCP + Host/Origin protection + SQLite live query
  const httpServer = new EverythingConnectControlMcpServer({ stateDir });
  const listener = await httpServer.listen({ port: 0 });
  try {
    const badHost = await fetch(listener.url, { method: "POST", headers: { origin: "https://evil.example" } });
    expect(badHost.status).toBe(403);

    const httpClient = new Client({ name: "wave12-http-agent", version: "1.0.0" });
    await httpClient.connect(new StreamableHTTPClientTransport(new URL(listener.url)));
    try {
      const convertedDb = parseToolJson(await httpClient.callTool({
        name: "ec_convert_software",
        arguments: { target: dbPath, id: "itemsdb", exposeProtocols: { cli: true, mcp: true } },
      }));
      expect(convertedDb.detectedKind).toBe("sqlite");
      // Directly call the dynamically exposed SQLite read tool over HTTP MCP!
      const rows = parseToolJson(await httpClient.callTool({ name: "itemsdb.list_tables", arguments: {} }));
      expect(rows.ok).toBe(true);
      expect(JSON.stringify(rows.output)).toContain("items");
    } finally {
      await httpClient.close();
    }
  } finally {
    await httpServer.close();
  }

  // Part C: Read-only guardrail enforcement
  const roServer = new EverythingConnectControlMcpServer({ stateDir, readOnly: true });
  const [roClientT, roServerT] = InMemoryTransport.createLinkedPair();
  await roServer.connect(roServerT);
  const roClient = new Client({ name: "ro-agent", version: "1.0.0" });
  await roClient.connect(roClientT);
  try {
    const denied = await roClient.callTool({
      name: "ec_inspect_asar",
      arguments: { target: asarFile, action: "unpack", outDir: join(root, "ro-unpack") },
    });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.content)).toContain("read-only");
  } finally {
    await roClient.close();
    await roServer.close();
  }
}, 40_000);
