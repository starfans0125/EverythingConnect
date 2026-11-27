import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { writeBrandIconAssets } from "./brand-raster.mjs";
import { stageRuntimeModulesCopied } from "./stage-runtime-modules.mjs";

const workspace = await realpath(fileURLToPath(new URL("../../../", import.meta.url)));
const desktop = join(workspace, "apps/desktop");
const cli = join(workspace, "apps/cli");
const release = join(workspace, "release");
const appName = "EverythingConnect";
const outBundle = join(release, `${appName}-win32-${process.arch}`);

const manifest = async dir => JSON.parse(await readFile(join(dir, "package.json"), "utf8"));

const winCmdLauncher = [
  "@echo off",
  "setlocal",
  'set "BIN_DIR=%~dp0"',
  'if "%ECONNECT_HOME%"=="" set "ECONNECT_HOME=%USERPROFILE%\\.econnect"',
  'if "%EC_AX_PROBE_PATH%"=="" set "EC_AX_PROBE_PATH=%BIN_DIR%ec-win-probe.ps1"',
  'if "%EC_VISION_OCR_PATH%"=="" set "EC_VISION_OCR_PATH=%BIN_DIR%ec-win-probe.ps1"',
  'set "ECONNECT_BUNDLED_CLI=%BIN_DIR%ec.cmd"',
  'set "ELECTRON_RUN_AS_NODE=1"',
  '"%BIN_DIR%..\\..\\EverythingConnect.exe" "%BIN_DIR%..\\app\\cli\\index.js" %*',
  "exit /b %ERRORLEVEL%",
  "",
].join("\r\n");

function runPnpmBuild() {
  const comspec = process.env.ComSpec || "cmd.exe";
  execFileSync(comspec, ["/d", "/s", "/c", "pnpm.cmd", "run", "build"], {
    cwd: workspace,
    stdio: "inherit",
    shell: false,
  });
}

async function buildWindowsBundle() {
  if (process.platform !== "win32") {
    throw new Error("desktop:bundle:win requires a Windows host with the win32 Electron binary installed in node_modules/electron/dist");
  }
  const { values } = parseArgs({ options: { "skip-build": { type: "boolean" } } });
  const desktopPackage = await manifest(desktop);
  const electronDir = join(desktop, "node_modules/electron");
  const electronDist = join(electronDir, "dist");
  const electronExe = join(electronDist, "electron.exe");
  if (!existsSync(electronExe)) {
    throw new Error("Missing Windows Electron distribution at " + electronExe);
  }
  const installedVersion = (await readFile(join(electronDist, "version"), "utf8")).trim().replace(/^v/, "");
  if (installedVersion !== (await manifest(electronDir)).version || installedVersion !== desktopPackage.devDependencies.electron) {
    throw new Error("Local Electron template does not match the locked Electron version");
  }
  if (!values["skip-build"]) {
    runPnpmBuild();
  }

  await mkdir(release, { recursive: true });
  const stage = await mkdtemp(join(release, ".win-bundle-"));
  const candidate = join(stage, appName);
  try {
    await cp(electronDist, candidate, { recursive: true });
    await rename(join(candidate, "electron.exe"), join(candidate, `${appName}.exe`));
    const resources = join(candidate, "resources");
    await rm(join(resources, "default_app.asar"), { force: true });

    const appRoot = join(resources, "app");
    const binDir = join(resources, "bin");
    await mkdir(join(appRoot, "cli"), { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(join(appRoot, "package.json"), JSON.stringify({
      name: "everything-connect",
      productName: appName,
      version: desktopPackage.version,
      private: true,
      type: "module",
      main: desktopPackage.main,
    }, null, 2) + "\n");

    await cp(join(desktop, "dist"), join(appRoot, "dist"), { recursive: true });
    await cp(join(desktop, "dist-electron"), join(appRoot, "dist-electron"), { recursive: true });
    await cp(join(workspace, "LICENSE"), join(appRoot, "LICENSE"));
    await cp(join(workspace, "THIRD_PARTY_NOTICES.md"), join(appRoot, "THIRD_PARTY_NOTICES.md"));
    await cp(join(workspace, "licenses"), join(appRoot, "licenses"), { recursive: true });
    await cp(join(cli, "dist/index.js"), join(appRoot, "cli/index.js"));
    await writeBrandIconAssets({
      pngPath: join(appRoot, "icon.png"),
      icoPath: join(appRoot, `${appName}.ico`),
    });
    await stageRuntimeModulesCopied({ workspace, desktop, cli, appRoot });

    await cp(join(workspace, "native/windows-uia-probe/ec-win-probe.ps1"), join(binDir, "ec-win-probe.ps1"));
    await writeFile(join(binDir, "ec.cmd"), winCmdLauncher);

    await rm(outBundle, { recursive: true, force: true });
    await rename(candidate, outBundle);
    process.stdout.write(`Bundled Windows application: ${outBundle}\n`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

await buildWindowsBundle();
