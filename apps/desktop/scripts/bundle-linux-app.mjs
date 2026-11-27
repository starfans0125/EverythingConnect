import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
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
const outBundle = join(release, `${appName}-linux-${process.arch}`);

const manifest = async dir => JSON.parse(await readFile(join(dir, "package.json"), "utf8"));

const linuxLauncher = [
  "#!/bin/sh",
  'src="$0"',
  'while [ -L "$src" ]; do',
  '  dir=$(CDPATH= cd -- "$(dirname -- "$src")" && pwd) || exit 1',
  '  target=$(readlink "$src") || exit 1',
  '  case "$target" in /*) src="$target" ;; *) src="$dir/$target" ;; esac',
  "done",
  'bin=$(CDPATH= cd -- "$(dirname -- "$src")" && pwd -P) || exit 1',
  'export ECONNECT_HOME="${ECONNECT_HOME:-$HOME/.econnect}"',
  'export ECONNECT_BUNDLED_CLI="$bin/ec"',
  'export ELECTRON_RUN_AS_NODE=1',
  'exec "$bin/../../EverythingConnect" "$bin/../app/cli/index.js" "$@"',
  "",
].join("\n");

async function buildLinuxBundle() {
  if (process.platform !== "linux") {
    throw new Error("desktop:bundle:linux requires a Linux host with the linux Electron binary installed in node_modules/electron/dist");
  }
  const { values } = parseArgs({ options: { "skip-build": { type: "boolean" } } });
  const desktopPackage = await manifest(desktop);
  const electronDir = join(desktop, "node_modules/electron");
  const electronDist = join(electronDir, "dist");
  const electronBin = join(electronDist, "electron");
  if (!existsSync(electronBin)) {
    throw new Error("Missing Linux Electron distribution at " + electronBin);
  }
  const installedVersion = (await readFile(join(electronDist, "version"), "utf8")).trim().replace(/^v/, "");
  if (installedVersion !== (await manifest(electronDir)).version || installedVersion !== desktopPackage.devDependencies.electron) {
    throw new Error("Local Electron template does not match the locked Electron version");
  }
  if (!values["skip-build"]) {
    execFileSync("pnpm", ["run", "build"], { cwd: workspace, stdio: "inherit" });
  }

  await mkdir(release, { recursive: true });
  const stage = await mkdtemp(join(release, ".linux-bundle-"));
  const candidate = join(stage, appName);
  try {
    await cp(electronDist, candidate, { recursive: true });
    await rename(join(candidate, "electron"), join(candidate, appName));
    await chmod(join(candidate, appName), 0o755);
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
    await writeBrandIconAssets({ pngPath: join(appRoot, "icon.png") });
    await stageRuntimeModulesCopied({ workspace, desktop, cli, appRoot });

    await writeFile(join(binDir, "ec"), linuxLauncher, { mode: 0o755 });

    await rm(outBundle, { recursive: true, force: true });
    await rename(candidate, outBundle);
    process.stdout.write(`Bundled Linux application: ${outBundle}\n`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

await buildLinuxBundle();
