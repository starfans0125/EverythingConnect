import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rename, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const appName = "EverythingConnect.app";
const bundleId = "io.everythingconnect.desktop";
const systemApplications = "/Applications";
const source = fileURLToPath(new URL("../../../release/" + appName, import.meta.url));
const bundler = fileURLToPath(new URL("./bundle-macos-app.mjs", import.meta.url));
const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const statIfPresent = path => lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });

function run(file, args) {
  execFileSync(file, args, { stdio: "inherit" });
}

function verifySignature(bundle) {
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
}

async function assertBundleIdentity(path, info, message) {
  const contents = join(path, "Contents");
  const plist = join(contents, "Info.plist");
  if (!info?.isDirectory() || !(await statIfPresent(contents))?.isDirectory() || !(await statIfPresent(plist))?.isFile()) {
    throw new Error(message + path);
  }
  let identifier;
  try {
    identifier = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-expect", "string", "-n", "-o", "-", plist], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(message + path, { cause: error });
  }
  if (identifier !== bundleId) throw new Error(message + path);
}

async function install() {
  if (process.platform !== "darwin") throw new Error("desktop:install requires macOS");
  const { values } = parseArgs({ options: { dir: { type: "string" }, "skip-bundle": { type: "boolean" } } });
  const directory = values.dir ?? process.env.EC_INSTALL_APPLICATIONS_DIR ?? systemApplications;
  if (!directory.trim()) throw new Error("Applications directory must not be empty");
  if (!values["skip-bundle"]) run(process.execPath, [bundler]);
  await assertBundleIdentity(source, await statIfPresent(source), "Expected a built EverythingConnect bundle at ");
  verifySignature(source);

  await mkdir(directory, { recursive: true });
  const targetDir = await realpath(directory);
  const destination = join(targetDir, appName);
  async function checkDestination() {
    const info = await statIfPresent(destination);
    if (info) await assertBundleIdentity(destination, info, "Refusing to replace a path that is not an EverythingConnect bundle: ");
    return info;
  }

  await checkDestination();
  const stage = await mkdtemp(join(targetDir, ".EverythingConnect.install-"));
  const candidate = join(stage, appName);
  const backup = join(stage, "previous.app");
  let preserveBackup = false;
  try {
    run("/usr/bin/ditto", [source, candidate]);
    verifySignature(candidate);
    const previous = await checkDestination();
    if (previous) await rename(destination, backup);
    try {
      await rename(candidate, destination);
    } catch (error) {
      if (previous) {
        try { await rename(backup, destination); }
        catch (restore) {
          preserveBackup = true;
          throw new AggregateError([error, restore], "Previous installation retained at " + backup);
        }
      }
      throw error;
    }
  } finally {
    if (!preserveBackup) await rm(stage, { recursive: true, force: true });
  }

  const now = new Date();
  await utimes(destination, now, now);
  if (targetDir === await realpath(systemApplications)) run(lsregister, ["-f", join(systemApplications, appName)]);
  process.stdout.write("Installed " + destination + "\n");
}

await install();
