import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = await realpath(fileURLToPath(new URL("../../../", import.meta.url)));
const desktop = join(workspace, "apps/desktop");
const cli = join(workspace, "apps/cli");
const release = join(workspace, "release");
const appName = "EverythingConnect";
const outBundle = join(release, `${appName}-win32-${process.arch}`);

const manifest = async dir => JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
const statIfPresent = path => lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
const withinWorkspace = path => {
  const local = relative(workspace, path);
  return local !== ".." && !local.startsWith("..") && !isAbsolute(local);
};

async function stageModulesCopied(appRoot) {
  const modules = join(appRoot, "node_modules");
  const visited = new Set();

  async function installFlat(name, from, optional = false) {
    if (visited.has(name)) return;
    const lookup = createRequire(join(from, "package.json")).resolve.paths(name) ?? [];
    let source;
    for (const dir of lookup.filter(withinWorkspace)) {
      const candidate = join(dir, name);
      if (!await statIfPresent(join(candidate, "package.json"))) continue;
      source = await realpath(candidate);
      break;
    }
    if (!source) {
      if (optional) return;
      throw new Error(`Missing local runtime dependency ${name}`);
    }
    visited.add(name);
    const target = join(modules, name);
    const pkg = await manifest(source);
    await mkdir(dirname(target), { recursive: true });
    if (name.startsWith("@everything-connect/")) {
      await mkdir(target, { recursive: true });
      await cp(join(source, "package.json"), join(target, "package.json"));
      await cp(join(source, "dist"), join(target, "dist"), { recursive: true });
    } else {
      await cp(source, target, { recursive: true, dereference: true, filter: p => basename(p) !== "node_modules" });
    }
    const optionalDeps = pkg.optionalDependencies ?? {};
    const deps = { ...pkg.dependencies, ...pkg.peerDependencies, ...optionalDeps };
    for (const dep of Object.keys(deps).sort()) {
      await installFlat(dep, source, Object.hasOwn(optionalDeps, dep) || pkg.peerDependenciesMeta?.[dep]?.optional === true);
    }
  }

  const rootDeps = new Map(Object.keys((await manifest(cli)).dependencies).map(n => [n, cli]));
  rootDeps.set("@everything-connect/daemon", desktop);
  for (const [name, from] of rootDeps) {
    await installFlat(name, from);
  }
}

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

async function buildWindowsBundle() {
  if (process.platform !== "win32") {
    throw new Error("desktop:bundle:win requires a Windows host with the win32 Electron binary installed in node_modules/electron/dist");
  }
  const desktopPackage = await manifest(desktop);
  const electronDist = join(desktop, "node_modules/electron/dist");
  const electronExe = join(electronDist, "electron.exe");
  if (!existsSync(electronExe)) {
    throw new Error("Missing Windows Electron distribution at " + electronExe);
  }
  execFileSync("pnpm.cmd", ["run", "build"], { cwd: workspace, stdio: "inherit", shell: false });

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
    await cp(join(workspace, "THIRD_PARTY_NOTICES.md"), join(appRoot, "THIRD_PARTY_NOTICES.md"));
    await cp(join(workspace, "licenses"), join(appRoot, "licenses"), { recursive: true });
    await cp(join(cli, "dist/index.js"), join(appRoot, "cli/index.js"));
    await stageModulesCopied(appRoot);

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
