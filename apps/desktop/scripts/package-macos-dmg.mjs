import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { access, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const workspace = await realpath(fileURLToPath(new URL("../../../", import.meta.url)));
const desktop = join(workspace, "apps/desktop");
const appName = "EverythingConnect";

function run(file, args, options = {}) {
  return execFileSync(file, args, { cwd: workspace, stdio: "inherit", ...options });
}

async function main() {
  if (process.platform !== "darwin") {
    throw new Error("desktop:package:macos requires macOS");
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
  if (!["arm64", "x64"].includes(arch)) throw new Error("Unsupported macOS installer architecture: " + arch);
  const outDir = values["out-dir"] ? join(workspace, values["out-dir"]) : join(workspace, "release");
  const appBundle = join(workspace, "release", `${appName}.app`);
  const { version } = JSON.parse(await readFile(join(desktop, "package.json"), "utf8"));

  if (!values["skip-bundle"]) {
    const args = [join(desktop, "scripts/bundle-macos-app.mjs")];
    if (values["skip-build"]) args.push("--skip-build");
    run(process.execPath, args);
  }
  await access(join(appBundle, "Contents/MacOS", appName), constants.X_OK);

  await mkdir(outDir, { recursive: true });
  const dmgName = `${appName}-${version}-macOS-${arch}.dmg`;
  const zipName = `${appName}-${version}-macOS-${arch}.zip`;
  const dmgPath = join(outDir, dmgName);
  const zipPath = join(outDir, zipName);

  const stage = await mkdtemp(join(tmpdir(), "ec-macos-dmg-"));
  try {
    const stagedApp = join(stage, `${appName}.app`);
    run("/usr/bin/ditto", [appBundle, stagedApp]);
    const contents = join(stagedApp, "Contents");
    const packagedVersion = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(contents, "Info.plist")],
      { encoding: "utf8" }).trim();
    if (packagedVersion !== version) throw new Error(`Bundled app version ${packagedVersion} does not match ${version}`);
    run("/usr/bin/lipo", [join(contents, "MacOS", appName), "-verify_arch", arch === "x64" ? "x86_64" : arch]);
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", stagedApp]);
    await symlink("/Applications", join(stage, "Applications"));

    await rm(dmgPath, { force: true });
    run("/usr/bin/hdiutil", [
      "create",
      "-volname", appName,
      "-srcfolder", stage,
      "-ov",
      "-format", "UDZO",
      dmgPath,
    ]);
    run("/usr/bin/hdiutil", ["verify", dmgPath]);

    await rm(zipPath, { force: true });
    run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", stagedApp, zipPath]);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }

  process.stdout.write(`Packaged macOS installers:\n- ${dmgPath}\n- ${zipPath}\n`);
}

await main();
