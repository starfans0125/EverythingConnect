import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, shell, Tray, type IpcMainInvokeEvent } from "electron";
import type { DaemonClient, DaemonHealth, EverythingConnectDaemon } from "@everything-connect/daemon";
import { channels } from "./bridge.js";

let ownedDaemon: EverythingConnectDaemon | undefined;
let client: DaemonClient | undefined;
let studioOrigin: string | undefined;
let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let refresh: ReturnType<typeof setInterval> | undefined;
let quitting = false;
let quitReady = false;
let startup: Promise<void> | undefined;
let appearanceFile: string | undefined;

function frame(event: IpcMainInvokeEvent): BrowserWindow {
  const sender = event.senderFrame;
  if (!window || event.sender !== window.webContents || sender !== window.webContents.mainFrame ||
    !studioOrigin || sender.url.split(/[?#]/, 1)[0] !== studioOrigin + "/") {
    throw new Error("不受信任的 Studio 窗口");
  }
  return window;
}

ipcMain.handle(channels.pickAppOrFile, async (event, kind?: string) => {
  const result = await dialog.showOpenDialog(frame(event), kind === "membership-backup" ? {
    title: "选择成员归属备份文件", properties: ["openFile", "dontAddToRecent"],
    filters: [{ name: "成员归属备份", extensions: ["jsonl"] }, { name: "所有文件", extensions: ["*"] }],
  } : {
    title: "选择应用、安装包归档、ASAR、协议规范、脚本、Plist 或 SQLite 文件",
    properties: ["openFile", "dontAddToRecent"], // Omitting treatPackageAsDirectory makes .app selectable on macOS.
    filters: [
      {
        name: "应用、归档与协议规范",
        extensions: [
          "app", "exe", "utm", "zip", "tgz", "tar", "pkg", "dmg", "asar", "plist", "json", "yaml", "yml",
          "graphql", "gql", "proto", "har", "curl", "sh", "ps1", "bat", "cmd", "py", "mjs", "js",
          "applescript", "scpt", "jxa", "sqlite", "sqlite3", "db",
        ],
      },
      { name: "所有文件", extensions: ["*"] },
    ],
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
});
ipcMain.handle(channels.pickExportDirectory, async (event, kind?: string) => {
  const result = await dialog.showOpenDialog(frame(event), {
    title: kind === "source" ? "选择工具包原目录" : "选择输出目录",
    properties: kind === "source" ? ["openDirectory", "dontAddToRecent"] : ["openDirectory", "createDirectory", "dontAddToRecent"],
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
});
ipcMain.handle(channels.revealInFinder, (event, path: unknown) => {
  frame(event);
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) throw new Error("需要绝对路径");
  shell.showItemInFolder(path);
});
ipcMain.handle(channels.copyText, (event, text: unknown) => {
  frame(event);
  if (typeof text !== "string" || text.length > 8 * 1024 * 1024) throw new Error("剪贴板文本无效或过长");
  clipboard.writeText(text);
});

const windowGround = () => nativeTheme.shouldUseDarkColors ? "#191919" : "#ece9e1";
ipcMain.handle(channels.setTheme, (event, theme: unknown) => {
  const studio = frame(event);
  if (theme !== "light" && theme !== "dark" && theme !== "system") throw new Error("无效的外观模式");
  const changed = nativeTheme.themeSource !== theme;
  nativeTheme.themeSource = theme;
  studio.setBackgroundColor(windowGround());
  if (changed && appearanceFile) writeFileSync(appearanceFile, theme, { mode: 0o600 });
});
nativeTheme.on("updated", () => window?.setBackgroundColor(windowGround()));

function installApplicationMenu(): void {
  if (process.platform !== "darwin") return;
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "EverythingConnect", submenu: [{ role: "about" }, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" }] },
    { label: "编辑", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
    { label: "视图", submenu: [{ role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }] },
    { label: "窗口", submenu: [{ role: "minimize" }, { role: "close" }, { type: "separator" }, { role: "front" }] },
  ]));
}

function showStudio(): void { window?.show(); window?.focus(); }
function toggleStudio(): void { if (window?.isVisible()) window.hide(); else showStudio(); }

function trayIcon() {
  // Crisp 36x36 (@2x = 18pt) Tangent-Merged Center-Piercing E-C icon.
  // macOS uses an alpha-only template image; Windows/Linux use a high-contrast rounded tile.
  const isMac = process.platform === "darwin";
  const size = 36;
  const pixels = Buffer.alloc(size * size * 4);
  const cy = 18, r = 9.4, halfStroke = 1.45;
  const ex = 6.5, cx = 22.8, yTop = cy - r, yBot = cy + r;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const px = x + 0.5, py = y + 0.5;
    const onSpine = Math.abs(px - ex) <= halfStroke && py >= yTop - halfStroke && py <= yBot + halfStroke;
    const onTop = Math.abs(py - yTop) <= halfStroke && px >= ex && px <= cx;
    const onBot = Math.abs(py - yBot) <= halfStroke && px >= ex && px <= cx;
    const onMid = Math.abs(py - cy) <= halfStroke && px >= ex && px <= cx + 2.6;
    const dc = Math.hypot(px - cx, py - cy);
    const ac = Math.atan2(py - cy, px - cx);
    const inArc = Math.abs(dc - r) <= halfStroke && Math.abs(ac) > 0.68;
    const inGap = px < cx && Math.abs(py - cy) < 3.0;
    const inMark = onSpine || onTop || onBot || onMid || (inArc && !inGap);
    const idx = (y * size + x) * 4;
    if (isMac) {
      if (inMark) pixels[idx + 3] = 255;
    } else {
      const qx = Math.abs(px - 18) - 10, qy = Math.abs(py - 18) - 10;
      const inTile = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) <= 7;
      if (!inTile) continue;
      if (inMark) {
        // Electron nativeImage.createFromBitmap expects BGRA on Windows/Linux? No, RGBA across platforms,
        // and light #EFEFEF on #132220 works regardless of R/B channel order for near-neutral gray!
        pixels[idx] = 239; pixels[idx + 1] = 239; pixels[idx + 2] = 239; pixels[idx + 3] = 255;
      } else {
        pixels[idx] = 24; pixels[idx + 1] = 36; pixels[idx + 2] = 34; pixels[idx + 3] = 255;
      }
    }
  }
  const icon = nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: isMac ? 2 : 1 });
  if (isMac) icon.setTemplateImage(true);
  return icon;
}

function windowIcon(appRoot: string, resources?: string): Electron.NativeImage | undefined {
  if (process.platform === "darwin") return undefined;
  const candidates = [
    resources ? join(resources, "app", "icon.png") : "",
    join(appRoot, "assets", "EverythingConnect.png"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const img = nativeImage.createFromPath(candidate);
      if (!img.isEmpty()) return img;
    }
  }
  return trayIcon();
}

function setTray(health: DaemonHealth | null): void {
  if (!tray) return;
  const status = health ? `守护进程在线 · ${health.packageCount} 个连接包` : "守护进程离线";
  tray.setToolTip(`EverythingConnect · ${status}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: status, enabled: false },
    { label: health?.mcpEndpoint ? `MCP · ${health.mcpEndpoint}` : "MCP HTTP 未启用", enabled: false },
    { label: health?.openapiEndpoint ? `OpenAPI · ${health.openapiEndpoint}/openapi.json` : "OpenAPI 未启用", enabled: false },
    { type: "separator" }, { label: "显示或隐藏工作台", click: toggleStudio },
    { label: "退出 EverythingConnect", click: () => app.quit() },
  ]));
}

async function existing(client: DaemonClient): Promise<DaemonHealth | null> {
  for (let attempt = 0; ; attempt++) {
    try { return await client.health(); }
    catch (error) {
      if (!(error instanceof Error && "status" in error && error.status === 503) || attempt >= 15) throw error;
      await wait(150);
    }
  }
}

async function launch(): Promise<void> {
  // The daemon and its workspace dependencies publish ESM; keep this import native in the CJS bundle.
  const { DaemonClient, EverythingConnectDaemon, resolveStateDir, studioReceiptFragment, isStudioView } = await import("@everything-connect/daemon");
  const receiptId = app.commandLine.hasSwitch("receipt") ? app.commandLine.getSwitchValue("receipt") : undefined;
  if (receiptId !== undefined) studioReceiptFragment(receiptId);
  const appRoot = app.getAppPath();
  const workspace = join(appRoot, "../..");
  const resources = app.isPackaged ? process.resourcesPath : undefined;
  const isWin = process.platform === "win32";
  if (resources && !process.env.EC_VISION_OCR_PATH) {
    process.env.EC_VISION_OCR_PATH = join(resources, "bin", isWin ? "ec-win-probe.ps1" : "ec-vision-ocr");
  }
  const stateDir = resolveStateDir(resources
    ? { stateDir: process.env.ECONNECT_HOME || join(app.getPath("home"), ".econnect") }
    : { workspaceDir: workspace });
  client = new DaemonClient({ stateDir, fallback: false, requestTimeoutMs: 2_500 });
  if (!await existing(client) && !quitting) {
    const cli = join(workspace, "apps/cli/dist/index.js");
    const node = resources ? undefined : spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8", timeout: 1_500 }).stdout?.trim();
    const embedded = new EverythingConnectDaemon({
      stateDir, port: 0, studioDistDir: resources ? join(resources, "app", "dist") : join(appRoot, "dist"),
      mcp: { port: 0 }, openapi: { port: 0 }, interactive: true,
      driverContext: resources ? {
        axProbeBinaryPath: join(resources, "bin", isWin ? "ec-win-probe.ps1" : "ec-ax-probe"),
        visionOcrBinaryPath: join(resources, "bin", isWin ? "ec-win-probe.ps1" : "ec-vision-ocr"),
      } : undefined,
      cliLaunch: resources ? { command: join(resources, "bin", isWin ? "ec.cmd" : "ec") } :
        node && isAbsolute(node) && existsSync(cli) ? { command: node, args: [cli] } : undefined,
    });
    try { ownedDaemon = await embedded.start(); }
    catch (error) {
      if (!await existing(client)) throw error;
    }
  }
  if (quitting) return;
  const url = ownedDaemon?.createStudioLaunchUrl(receiptId) ?? await client.createStudioLaunchUrl(receiptId);
  const launchUrl = new URL(url);
  if (launchUrl.protocol !== "http:" || launchUrl.hostname !== "127.0.0.1" || launchUrl.pathname !== "/api/studio/connect") {
    throw new Error("守护进程返回了无效的本地 Studio 地址");
  }
  studioOrigin = launchUrl.origin;
  // A new daemon port is a new localStorage origin. Keep appearance across native restarts.
  appearanceFile = join(stateDir, "studio-theme");
  try {
    const saved = readFileSync(appearanceFile, "utf8");
    if (saved === "light" || saved === "dark" || saved === "system") nativeTheme.themeSource = saved;
  } catch { /* No preference yet, or storage is unavailable. */ }
  const icon = windowIcon(appRoot, resources);
  window = new BrowserWindow({
    title: "EverythingConnect", width: 1440, height: 960, minWidth: 720, minHeight: 600,
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 18 } }
      : { autoHideMenuBar: true, ...(icon ? { icon } : {}) }),
    backgroundColor: windowGround(), show: false,
    webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false,
      additionalArguments: [`--ec-theme=${nativeTheme.themeSource}`] },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-frame-navigate", event => {
    if (!event.isMainFrame || !isStudioView(event.url, launchUrl.origin)) event.preventDefault();
  });
  window.webContents.on("will-redirect", event => {
    if (!isStudioView(event.url, launchUrl.origin)) event.preventDefault();
  });
  window.on("close", event => { if (!quitting) { event.preventDefault(); window?.hide(); } });
  window.on("closed", () => { window = undefined; });
  await window.loadURL(url).catch(() => { throw new Error("无法加载本地 Studio，请检查守护进程是否可用。"); });
  if (quitting) return;
  showStudio();
  tray = new Tray(trayIcon());
  const update = async () => {
    const health = ownedDaemon?.health() ?? await client?.health().catch(() => null) ?? null;
    setTray(health);
  };
  void update();
  refresh = setInterval(() => void update(), 5_000);
  ownedDaemon?.registry.on("catalogChanged", () => void update());
}

app.setName("EverythingConnect");
app.on("activate", showStudio);
app.on("before-quit", event => {
  if (quitReady) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  void (async () => {
    await startup?.catch(() => undefined);
    clearInterval(refresh);
    tray?.destroy();
    tray = undefined;
    await Promise.allSettled([ownedDaemon?.close(), client?.close()]);
    quitReady = true;
    app.quit();
  })();
});
startup = app.whenReady().then(() => {
  if (quitting) return;
  installApplicationMenu();
  return launch();
});
void startup.catch(error => {
  if (quitting) return;
  dialog.showErrorBox("无法启动 EverythingConnect", error instanceof Error ? error.message : "启动失败");
  app.quit();
});
