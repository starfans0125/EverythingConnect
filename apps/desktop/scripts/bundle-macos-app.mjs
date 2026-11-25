import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = await realpath(fileURLToPath(new URL("../../../", import.meta.url)));
const desktop = join(workspace, "apps/desktop");
const cli = join(workspace, "apps/cli");
const release = join(workspace, "release");
const bundle = join(release, "EverythingConnect.app");
const appName = "EverythingConnect";
const bundleId = "io.everythingconnect.desktop";
const manifest = async dir => JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
const statIfPresent = path => lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
const withinWorkspace = path => {
  const local = relative(workspace, path);
  return local !== ".." && !local.startsWith("../") && !isAbsolute(local);
};

function run(file, args, options = {}) {
  return execFileSync(file, args, { cwd: workspace, stdio: "inherit", ...options });
}

async function stageModules(appRoot) {
  const modules = join(appRoot, "node_modules");
  const copied = new Map();

  // Keep each installed package instance and wire its own dependencies using only relative links.
  async function install(name, from, optional = false) {
    const lookup = createRequire(join(from, "package.json")).resolve.paths(name) ?? [];
    let source;
    for (const dir of lookup.filter(withinWorkspace)) {
      const path = join(dir, name);
      if (!await statIfPresent(join(path, "package.json"))) continue;
      source = await realpath(path);
      break;
    }
    if (!source) {
      if (optional) return undefined;
      throw new Error("Missing local runtime dependency " + name + " (required by " + relative(workspace, from) + ")");
    }
    if (!withinWorkspace(source)) throw new Error("Runtime dependency is outside the workspace: " + name);
    if (copied.has(source)) return copied.get(source);
    const parent = join(modules, ".runtime", String(copied.size), "node_modules");
    const target = join(parent, name);
    copied.set(source, target);
    const pkg = await manifest(source);
    if (name.startsWith("@everything-connect/")) {
      await mkdir(target, { recursive: true });
      await cp(join(source, "package.json"), join(target, "package.json"));
      await cp(join(source, "dist"), join(target, "dist"), { recursive: true });
    } else {
      await cp(source, target, { recursive: true, dereference: true, filter: path => basename(path) !== "node_modules" });
    }
    const optionalDeps = pkg.optionalDependencies ?? {};
    const dependencies = { ...pkg.dependencies, ...pkg.peerDependencies, ...optionalDeps };
    for (const dependency of Object.keys(dependencies).sort()) {
      const resolved = await install(dependency, source,
        Object.hasOwn(optionalDeps, dependency) || pkg.peerDependenciesMeta?.[dependency]?.optional === true);
      if (resolved) await link(join(target, "node_modules", dependency), resolved);
    }
    return target;
  }

  async function link(path, target) {
    await mkdir(dirname(path), { recursive: true });
    await symlink(relative(dirname(path), target), path, "dir");
  }

  const entries = new Map(Object.keys((await manifest(cli)).dependencies).map(name => [name, cli]));
  entries.set("@everything-connect/daemon", desktop);
  for (const [name, from] of [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    await link(join(modules, name), await install(name, from));
  }
}

const launcher = [
  "#!/bin/sh",
  'src="$0"',
  'while [ -L "$src" ]; do',
  '  dir=$(CDPATH= cd -- "$(dirname -- "$src")" && pwd) || exit 1',
  '  target=$(readlink "$src") || exit 1',
  '  case "$target" in /*) src="$target" ;; *) src="$dir/$target" ;; esac',
  "done",
  'bin=$(CDPATH= cd -- "$(dirname -- "$src")" && pwd -P) || exit 1',
  'export ECONNECT_HOME="${ECONNECT_HOME:-$HOME/.econnect}"',
  'export EC_AX_PROBE_PATH="${EC_AX_PROBE_PATH:-$bin/ec-ax-probe}"',
  'export EC_VISION_OCR_PATH="${EC_VISION_OCR_PATH:-$bin/ec-vision-ocr}"',
  'export ECONNECT_BUNDLED_CLI="$bin/ec"',
  'export ELECTRON_RUN_AS_NODE=1',
  'exec "$bin/../../MacOS/EverythingConnect" "$bin/../app/cli/index.js" "$@"',
  "",
].join("\n");

async function build() {
  if (process.platform !== "darwin") throw new Error("desktop:bundle requires macOS");
  const desktopPackage = await manifest(desktop);
  const electron = join(desktop, "node_modules/electron");
  const template = join(electron, "dist/Electron.app");
  const templateBinary = join(template, "Contents/MacOS/Electron");
  const missing = "Missing local Electron template at " + template + "; install the locked Electron distribution before bundling.";
  await access(templateBinary, constants.X_OK).catch(() => { throw new Error(missing); });
  const installedVersion = (await readFile(join(electron, "dist/version"), "utf8")).trim().replace(/^v/, "");
  if (installedVersion !== (await manifest(electron)).version || installedVersion !== desktopPackage.devDependencies.electron) {
    throw new Error("Local Electron template does not match the locked Electron version");
  }
  run("/usr/bin/lipo", ["-verify_arch", process.arch, templateBinary]);
  await mkdir(release, { recursive: true });
  if (!withinWorkspace(await realpath(release))) throw new Error("Release directory is outside the workspace");
  const stage = await mkdtemp(join(release, ".bundle-"));
  const candidate = join(stage, appName + ".app");
  const backup = join(stage, "previous.app");
  let keepStage = false;
  try {
    run("pnpm", ["run", "build"], {
      // Use a relative temporary path only for Swift: its frontend rejects non-ASCII TMPDIR paths.
      env: { ...process.env, TMPDIR: stage, ECONNECT_SWIFT_TMPDIR: relative(workspace, stage) + "/", NODE_DISABLE_COMPILE_CACHE: "1",
        COREPACK_ENABLE_NETWORK: "0", npm_config_offline: "true" },
    });
    run("/bin/cp", ["-R", template, candidate]);
    const contents = join(candidate, "Contents");
    const plist = join(contents, "Info.plist");
    await rename(join(contents, "MacOS/Electron"), join(contents, "MacOS", appName));
    for (const [key, value] of Object.entries({
      CFBundleName: appName,
      CFBundleDisplayName: appName,
      CFBundleIdentifier: bundleId,
      CFBundleExecutable: appName,
      CFBundleShortVersionString: desktopPackage.version,
      CFBundleVersion: desktopPackage.version,
      CFBundleIconFile: appName,
      NSAccessibilityUsageDescription: "EverythingConnect uses Accessibility to inspect and run approved local app actions.",
      NSAppleEventsUsageDescription: "EverythingConnect uses Apple Events to run requested actions in connected apps.",
    })) run("/usr/bin/plutil", ["-replace", key, "-string", value, plist]);

    const resources = join(contents, "Resources");
    run("/usr/bin/swift", ["apps/desktop/scripts/generate-icns.swift",
      join(desktop, "assets", appName + ".appicon.svg"), join(resources, appName + ".icns")]);
    await rm(join(resources, "electron.icns"), { force: true });
    const appRoot = join(resources, "app");
    const bin = join(resources, "bin");
    await mkdir(join(appRoot, "cli"), { recursive: true });
    await mkdir(bin);
    await writeFile(join(appRoot, "package.json"), JSON.stringify({
      name: "everything-connect", productName: appName, version: desktopPackage.version, private: true, type: "module", main: desktopPackage.main,
    }, null, 2) + "\n");
    await cp(join(desktop, "dist"), join(appRoot, "dist"), { recursive: true });
    await cp(join(desktop, "dist-electron"), join(appRoot, "dist-electron"), { recursive: true });
    await cp(join(workspace, "THIRD_PARTY_NOTICES.md"), join(appRoot, "THIRD_PARTY_NOTICES.md"));
    await cp(join(workspace, "licenses"), join(appRoot, "licenses"), { recursive: true });
    await cp(join(cli, "dist/index.js"), join(appRoot, "cli/index.js"));
    await stageModules(appRoot);
    const probe = join(bin, "ec-ax-probe");
    await cp(join(workspace, "native/macos-ax-probe/.build/release/ec-ax-probe"), probe);
    await chmod(probe, 0o755);
    const visionOcr = join(bin, "ec-vision-ocr");
    await cp(join(workspace, "native/macos-vision-ocr/.build/release/ec-vision-ocr"), visionOcr);
    await chmod(visionOcr, 0o755);
    await cp(join(workspace, "native/windows-uia-probe/ec-win-probe.ps1"), join(bin, "ec-win-probe.ps1"));
    await writeFile(join(bin, "ec"), launcher, { mode: 0o755 });
    await rm(join(resources, "default_app.asar"), { force: true });

    run("/usr/bin/codesign", ["--force", "--sign", "-", probe]);
    run("/usr/bin/codesign", ["--force", "--sign", "-", visionOcr]);
    run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", candidate]);
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", candidate]);
    if (await statIfPresent(bundle)) {
      const previous = await lstat(bundle);
      if (!previous.isDirectory() || run("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(bundle, "Contents/Info.plist")],
        { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim() !== bundleId) {
        throw new Error("Refusing to replace an existing path that is not an EverythingConnect bundle: " + bundle);
      }
      await rename(bundle, backup);
    }
    try { await rename(candidate, bundle); }
    catch (error) {
      if (await statIfPresent(backup)) {
        try { await rename(backup, bundle); }
        catch (restore) { keepStage = true; throw new AggregateError([error, restore], "Previous bundle retained at " + backup); }
      }
      throw error;
    }
  } finally {
    if (!keepStage) await rm(stage, { recursive: true, force: true });
  }
  process.stdout.write("Bundled " + bundle + "\n");
}

await build();
