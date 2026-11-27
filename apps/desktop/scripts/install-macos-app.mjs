import { execFile, spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rename, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const appName = "EverythingConnect.app";
const bundleId = "io.everythingconnect.desktop";
const systemApplications = "/Applications";
const source = fileURLToPath(new URL("../../../release/" + appName, import.meta.url));
const bundler = fileURLToPath(new URL("./bundle-macos-app.mjs", import.meta.url));
const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const statIfPresent = path => lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
const capture = promisify(execFile);

async function run(file, args, signal) {
  signal?.throwIfAborted();
  const child = spawn(file, args, { stdio: "inherit" });
  const interrupt = () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); };
  signal?.addEventListener("abort", interrupt, { once: true });
  let failure;
  child.once("error", error => { failure = error; });
  try {
    // Cleanup may remove the destination only after the OS copy helper has closed.
    const code = await new Promise(resolve => child.once("close", resolve));
    signal?.throwIfAborted();
    if (failure) throw failure;
    if (code !== 0) throw new Error(file + " exited with " + (code ?? child.signalCode));
  } finally { signal?.removeEventListener("abort", interrupt); }
}

function verifySignature(bundle, signal) {
  return run("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle], signal);
}

async function assertBundleIdentity(path, info, message) {
  const contents = join(path, "Contents");
  const plist = join(contents, "Info.plist");
  if (!info?.isDirectory() || !(await statIfPresent(contents))?.isDirectory() || !(await statIfPresent(plist))?.isFile()) {
    throw new Error(message + path);
  }
  let identifier;
  try {
    ({ stdout: identifier } = await capture("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-expect", "string", "-n", "-o", "-", plist]));
  } catch (error) {
    throw new Error(message + path, { cause: error });
  }
  if (identifier !== bundleId) throw new Error(message + path);
}

async function install(signal) {
  if (process.platform !== "darwin") throw new Error("desktop:install requires macOS");
  const { values } = parseArgs({ options: { dir: { type: "string" }, "skip-bundle": { type: "boolean" } } });
  const directory = values.dir ?? process.env.EC_INSTALL_APPLICATIONS_DIR ?? systemApplications;
  if (!directory.trim()) throw new Error("Applications directory must not be empty");
  // Let an independent bundle publication finish its own staging before leaving installation.
  if (!values["skip-bundle"]) await run(process.execPath, [bundler]);
  signal.throwIfAborted();
  await assertBundleIdentity(source, await statIfPresent(source), "Expected a built EverythingConnect bundle at ");
  await verifySignature(source, signal);

  await mkdir(directory, { recursive: true });
  const targetDir = await realpath(directory);
  const destination = join(targetDir, appName);
  async function checkDestination() {
    const info = await statIfPresent(destination);
    if (info) await assertBundleIdentity(destination, info, "Refusing to replace a path that is not an EverythingConnect bundle: ");
    return info;
  }

  await checkDestination();
  signal.throwIfAborted();
  const stage = await mkdtemp(join(targetDir, ".EverythingConnect.install-"));
  const candidate = join(stage, appName);
  const backup = join(stage, "previous.app");
  let preserveBackup = false;
  try {
    await run("/usr/bin/ditto", [source, candidate], signal);
    await verifySignature(candidate, signal);
    const previous = await checkDestination();
    signal.throwIfAborted();
    if (previous) await rename(destination, backup);
    try {
      signal.throwIfAborted();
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
    if (!preserveBackup) await rm(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }

  const now = new Date();
  await utimes(destination, now, now);
  if (targetDir === await realpath(systemApplications)) await run(lsregister, ["-f", join(systemApplications, appName)]);
  process.stdout.write("Installed " + destination + "\n");
}

const stop = new AbortController();
let interruptedCode;
function interrupt(code) { interruptedCode ??= code; stop.abort(new Error("Installation interrupted")); }
const onInterrupt = () => interrupt(130), onTerminate = () => interrupt(143);
process.on("SIGINT", onInterrupt).on("SIGTERM", onTerminate);
try { await install(stop.signal); }
catch (error) {
  if (!stop.signal.aborted || error !== stop.signal.reason) throw error;
  process.exitCode = interruptedCode;
} finally { process.off("SIGINT", onInterrupt).off("SIGTERM", onTerminate); }
