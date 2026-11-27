import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const workspace = await realpath(fileURLToPath(new URL("../../../", import.meta.url)));
const desktop = join(workspace, "apps/desktop");
const release = join(workspace, "release");
const appName = "EverythingConnect";

function run(file, args, options = {}) {
  return execFileSync(file, args, { cwd: workspace, stdio: "inherit", ...options });
}

function findExecutable(names) {
  for (const name of names) {
    if (!name) continue;
    if (name.includes("/") && existsSync(name)) return name;
    try {
      const found = execFileSync("which", [name], { encoding: "utf8" }).trim();
      if (found) return found;
    } catch { /* ignore */ }
  }
  return undefined;
}

const desktopEntry = (execPath) => [
  "[Desktop Entry]",
  "Type=Application",
  `Name=${appName}`,
  "Comment=Universal deterministic protocol mesh (CLI <-> MCP <-> ACP) and software deconstructor",
  `Exec=${execPath} %U`,
  "Icon=everything-connect",
  "Terminal=false",
  "Categories=Development;Utility;",
  "StartupWMClass=EverythingConnect",
  "",
].join("\n");

async function buildTarball({ bundleDir, outDir, version, arch }) {
  const tarName = `${appName}-${version}-linux-${arch}.tar.gz`;
  const tarPath = join(outDir, tarName);
  const stage = await mkdtemp(join(tmpdir(), "ec-linux-tar-"));
  try {
    const folderName = `${appName}-${version}-linux-${arch}`;
    await cp(bundleDir, join(stage, folderName), { recursive: true });
    await rm(tarPath, { force: true });
    run("tar", ["-czf", tarPath, "-C", stage, folderName]);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return tarPath;
}

async function buildDeb({ bundleDir, outDir, version, arch }) {
  const dpkgDeb = findExecutable(["dpkg-deb"]);
  if (!dpkgDeb) throw new Error("dpkg-deb not found on Linux host");
  const debArch = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : arch;
  const debPath = join(outDir, `${appName}-${version}-linux-${arch}.deb`);
  const stage = await mkdtemp(join(tmpdir(), "ec-linux-deb-"));
  try {
    const optApp = join(stage, "opt/EverythingConnect");
    await mkdir(join(stage, "DEBIAN"), { recursive: true });
    await mkdir(join(stage, "opt"), { recursive: true });
    await mkdir(join(stage, "usr/bin"), { recursive: true });
    await mkdir(join(stage, "usr/share/applications"), { recursive: true });
    await mkdir(join(stage, "usr/share/icons/hicolor/256x256/apps"), { recursive: true });

    await cp(bundleDir, optApp, { recursive: true });
    const sandbox = join(optApp, "chrome-sandbox");
    if (existsSync(sandbox)) await chmod(sandbox, 0o4755);

    await symlink("/opt/EverythingConnect/EverythingConnect", join(stage, "usr/bin/everything-connect"));
    await symlink("/opt/EverythingConnect/resources/bin/ec", join(stage, "usr/bin/econnect"));
    await writeFile(join(stage, "usr/share/applications/everything-connect.desktop"), desktopEntry("/opt/EverythingConnect/EverythingConnect"));
    await cp(join(optApp, "resources/app/icon.png"), join(stage, "usr/share/icons/hicolor/256x256/apps/everything-connect.png"));

    const control = [
      "Package: everything-connect",
      `Version: ${version}`,
      "Section: utils",
      "Priority: optional",
      `Architecture: ${debArch}`,
      "Maintainer: EverythingConnect Contributors <everythingconnect@localhost>",
      "Homepage: https://github.com/jiangxingfan1-coder/EverythingConnect",
      "Depends: libgtk-3-0, libnss3, libxss1, libasound2t64 | libasound2, libgbm1",
      "Description: Universal deterministic protocol mesh (CLI <-> MCP <-> ACP)",
      " Connect local CLI tools, APIs, and desktop apps into unified ConnectIR",
      " and expose them across CLI, MCP, ACP, and OpenAPI.",
      "",
    ].join("\n");
    await writeFile(join(stage, "DEBIAN/control"), control);

    const postinst = [
      "#!/bin/sh",
      "set -e",
      'if [ -f /opt/EverythingConnect/chrome-sandbox ]; then chmod 4755 /opt/EverythingConnect/chrome-sandbox || true; fi',
      'if command -v gtk-update-icon-cache >/dev/null 2>&1; then gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true; fi',
      "",
    ].join("\n");
    await writeFile(join(stage, "DEBIAN/postinst"), postinst, { mode: 0o755 });

    await rm(debPath, { force: true });
    run(dpkgDeb, ["--build", "--root-owner-group", stage, debPath]);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return debPath;
}

async function buildAppImage({ bundleDir, outDir, version, arch }) {
  const appimagetool = findExecutable([process.env.APPIMAGETOOL, "appimagetool", "appimagetool-x86_64.AppImage"]);
  if (!appimagetool) {
    throw new Error("appimagetool not found. Install appimagetool or set APPIMAGETOOL.");
  }
  const appImagePath = join(outDir, `${appName}-${version}-linux-${arch}.AppImage`);
  const stage = await mkdtemp(join(tmpdir(), "ec-linux-appimage-"));
  try {
    const appDir = join(stage, `${appName}.AppDir`);
    const usrApp = join(appDir, "usr/lib/EverythingConnect");
    await mkdir(join(appDir, "usr/lib"), { recursive: true });
    await mkdir(join(appDir, "usr/share/icons/hicolor/256x256/apps"), { recursive: true });

    await cp(bundleDir, usrApp, { recursive: true });
    const iconSrc = join(usrApp, "resources/app/icon.png");
    await cp(iconSrc, join(appDir, "everything-connect.png"));
    await cp(iconSrc, join(appDir, ".DirIcon"));
    await cp(iconSrc, join(appDir, "usr/share/icons/hicolor/256x256/apps/everything-connect.png"));
    await writeFile(join(appDir, "everything-connect.desktop"), desktopEntry("EverythingConnect"));

    const appRun = [
      "#!/bin/sh",
      'HERE=$(dirname "$(readlink -f "$0")")',
      'EXTRA_ARGS=""',
      'if [ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ] && [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)" = "1" ]; then',
      '  EXTRA_ARGS="--no-sandbox"',
      "fi",
      'exec "$HERE/usr/lib/EverythingConnect/EverythingConnect" $EXTRA_ARGS "$@"',
      "",
    ].join("\n");
    await writeFile(join(appDir, "AppRun"), appRun, { mode: 0o755 });

    await rm(appImagePath, { force: true });
    const appImageArch = arch === "arm64" ? "aarch64" : "x86_64";
    run(appimagetool, [appDir, appImagePath], {
      env: { ...process.env, ARCH: appImageArch, APPIMAGE_EXTRACT_AND_RUN: "1" },
    });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return appImagePath;
}

async function main() {
  if (process.platform !== "linux") {
    throw new Error("desktop:package:linux requires Linux");
  }
  const rawArgs = process.argv.slice(2);
  const { values } = parseArgs({
    args: rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs,
    options: {
      "skip-bundle": { type: "boolean" },
      "skip-build": { type: "boolean" },
      arch: { type: "string" },
      "out-dir": { type: "string" },
    },
  });

  const arch = values.arch || process.arch;
  const outDir = values["out-dir"] ? join(workspace, values["out-dir"]) : release;
  const bundleDir = join(release, `${appName}-linux-${arch}`);
  const { version } = JSON.parse(await readFile(join(desktop, "package.json"), "utf8"));

  if (!values["skip-bundle"]) {
    const args = [join(desktop, "scripts/bundle-linux-app.mjs")];
    if (values["skip-build"]) args.push("--skip-build");
    run(process.execPath, args);
  }
  if (!existsSync(join(bundleDir, appName))) {
    throw new Error(`Missing Linux bundle at ${bundleDir}`);
  }

  await mkdir(outDir, { recursive: true });
  const tarPath = await buildTarball({ bundleDir, outDir, version, arch });
  const debPath = await buildDeb({ bundleDir, outDir, version, arch });
  const appImagePath = await buildAppImage({ bundleDir, outDir, version, arch });

  process.stdout.write(`Packaged Linux installers:\n- ${appImagePath}\n- ${debPath}\n- ${tarPath}\n`);
}

await main();
