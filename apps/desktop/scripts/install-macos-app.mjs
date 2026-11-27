import { spawn } from "node:child_process";
import { mkdir, realpath, utimes } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { macBundleIdentity, macPublicationHelp, manageMacBundleStage, stageOptions, withMacBundleStage } from "./macos-bundle-publication.mjs";
import { bundleGeneration, fileIdentity, inspectPath, sameGeneration, withPinnedBundleName } from "./macos-bundle-generation.mjs";

const appName = "EverythingConnect.app";
const systemApplications = "/Applications";
const releaseApp = fileURLToPath(new URL("../../../release/" + appName, import.meta.url));
const bundler = fileURLToPath(new URL("./bundle-macos-app.mjs", import.meta.url));
const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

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

async function physicalPath(requested) {
  const suffix = [];
  let path = resolve(requested);
  while (!await inspectPath(path)) {
    suffix.push(basename(path)); path = dirname(path);
  }
  return join(await realpath(path), ...suffix.reverse());
}

async function encloses(root, child) {
  const part = relative(root, child);
  if (part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part)) return true;
  const rootId = fileIdentity(await inspectPath(root));
  if (rootId) for (let dir = child; dir !== dirname(dir); dir = dirname(dir)) {
    if (fileIdentity(await inspectPath(dir)) === rootId) return true;
  }
  return false;
}

async function installDestination(requested, source) {
  const [directory, input] = await Promise.all([physicalPath(requested), physicalPath(source)]);
  const output = join(directory, appName), sourceId = fileIdentity(await inspectPath(input));
  if (output === input || (sourceId && fileIdentity(await inspectPath(output)) === sourceId)) return { directory, same: true };
  if (await encloses(input, directory) || await encloses(output, input)) throw new Error("Install destination overlaps the source app: " + output);
  return { directory, same: false };
}

async function withVerifiedSource(source, signal, installFrom) {
  const identity = await macBundleIdentity(source, "Expected an EverythingConnect bundle at ");
  if (!identity) throw new Error("Missing app: " + source);
  const message = "Source app changed during installation: ";
  return withPinnedBundleName(source, identity, message, async checkName => {
    const original = await bundleGeneration(source, identity, signal);
    await verifySignature(source, signal);
    await checkName();
    return await installFrom(async () => {
      await checkName();
      if (!sameGeneration(await bundleGeneration(source, identity, signal), original)) throw new Error(message + source);
      await checkName();
    });
  });
}

async function install(signal) {
  const { values } = parseArgs({ options: { dir: { type: "string" }, "skip-bundle": { type: "boolean" }, "restore-copy": { type: "string" },
    help: { type: "boolean", short: "h" }, ...stageOptions } });
  if (values.help) { process.stdout.write(macPublicationHelp("install")); return; }
  if (process.platform !== "darwin") throw new Error("desktop:install requires macOS");
  const directory = values.dir ?? process.env.EC_INSTALL_APPLICATIONS_DIR ?? systemApplications;
  if (!directory.trim()) throw new Error("Applications directory must not be empty");
  const backup = values["restore-copy"];
  if (backup !== undefined && (!backup.trim() || Object.keys(stageOptions).some(key => values[key] !== undefined))) {
    throw new Error("--restore-copy requires a signed app path and a separate invocation from stage operations");
  }
  const managed = await manageMacBundleStage(join(resolve(directory), appName), ".EverythingConnect.install-", values, signal);
  if (managed) {
    if (managed.visibleIdentity && await realpath(directory) === await realpath(systemApplications)) await run(lsregister, ["-f", managed.destination]);
    process.stdout.write(JSON.stringify(managed, null, 2) + "\n");
    return;
  }
  const source = backup === undefined ? releaseApp : resolve(backup);
  const proposed = await installDestination(directory, source);
  if (backup !== undefined && await inspectPath(join(proposed.directory, appName))) throw new Error("Recovery destination is already occupied: " + join(proposed.directory, appName));
  // Let an independent bundle publication finish its own staging before leaving installation.
  if (!values["skip-bundle"] && backup === undefined) await run(process.execPath, [bundler]);
  signal.throwIfAborted();
  const target = await withVerifiedSource(source, signal, async recheck => {
    const checked = await installDestination(directory, source);
    if (!checked.same) await mkdir(checked.directory, { recursive: true });
    const current = await installDestination(checked.directory, source);
    if (current.same) {
      if (backup !== undefined) throw new Error("Recovery destination is already occupied: " + join(current.directory, appName));
      await recheck(); return current;
    }
    await withMacBundleStage(join(current.directory, appName), ".EverythingConnect.install-", async candidate => {
      await run("/usr/bin/ditto", [source, candidate], signal);
      await recheck(); await verifySignature(candidate, signal);
      const now = new Date(); await utimes(candidate, now, now);
    }, signal, { onlyIfMissing: backup !== undefined });
    return current;
  });
  const destination = join(target.directory, appName);
  if (target.directory === await realpath(systemApplications)) await run(lsregister, ["-f", join(systemApplications, appName)]);
  process.stdout.write((target.same ? "Verified existing app at " : "Installed ") + destination + "\n");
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
