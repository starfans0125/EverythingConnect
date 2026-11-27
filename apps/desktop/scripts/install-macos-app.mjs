import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, open, realpath, utimes } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { macBundleIdentity, manageMacBundleStage, stageOptions, withMacBundleStage } from "./macos-bundle-publication.mjs";
import { bundleGeneration, fileIdentity, inspectPath, sameGeneration } from "./macos-bundle-generation.mjs";

const appName = "EverythingConnect.app";
const systemApplications = "/Applications";
const source = fileURLToPath(new URL("../../../release/" + appName, import.meta.url));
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

async function installDestination(requested) {
  const [directory, input] = await Promise.all([physicalPath(requested), physicalPath(source)]);
  const output = join(directory, appName), sourceId = fileIdentity(await inspectPath(input));
  if (output === input || (sourceId && fileIdentity(await inspectPath(output)) === sourceId)) return { directory, same: true };
  if (await encloses(input, directory) || await encloses(output, input)) throw new Error("Install destination overlaps the source app: " + output);
  return { directory, same: false };
}

async function withVerifiedSource(signal, installFrom) {
  const identity = await macBundleIdentity(source, "Expected a built EverythingConnect bundle at ");
  if (!identity) throw new Error("Missing built app: " + source);
  const directory = await open(source, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const first = await directory.stat({ bigint: true });
    const changed = () => new Error("Source app changed during installation: " + source);
    if (fileIdentity(first) !== identity) throw changed();
    const original = await bundleGeneration(source, identity, signal);
    await verifySignature(source, signal);
    async function checkName() {
      if (fileIdentity(await inspectPath(source)) !== identity || (await directory.stat({ bigint: true })).ctimeNs !== first.ctimeNs) throw changed();
    }
    await checkName();
    return await installFrom(async () => {
      await checkName();
      if (!sameGeneration(await bundleGeneration(source, identity, signal), original)) throw changed();
      await checkName();
    });
  } finally { await directory.close(); }
}

async function install(signal) {
  if (process.platform !== "darwin") throw new Error("desktop:install requires macOS");
  const { values } = parseArgs({ options: { dir: { type: "string" }, "skip-bundle": { type: "boolean" }, ...stageOptions } });
  const directory = values.dir ?? process.env.EC_INSTALL_APPLICATIONS_DIR ?? systemApplications;
  if (!directory.trim()) throw new Error("Applications directory must not be empty");
  const managed = await manageMacBundleStage(join(resolve(directory), appName), ".EverythingConnect.install-", values, signal);
  if (managed) {
    if (managed.visibleIdentity && await realpath(directory) === await realpath(systemApplications)) await run(lsregister, ["-f", managed.destination]);
    process.stdout.write(JSON.stringify(managed, null, 2) + "\n");
    return;
  }
  await installDestination(directory);
  // Let an independent bundle publication finish its own staging before leaving installation.
  if (!values["skip-bundle"]) await run(process.execPath, [bundler]);
  signal.throwIfAborted();
  const target = await withVerifiedSource(signal, async recheck => {
    const proposed = await installDestination(directory);
    if (!proposed.same) await mkdir(proposed.directory, { recursive: true });
    const current = await installDestination(proposed.directory);
    if (current.same) { await recheck(); return current; }
    await withMacBundleStage(join(current.directory, appName), ".EverythingConnect.install-", async candidate => {
      await run("/usr/bin/ditto", [source, candidate], signal);
      await recheck(); await verifySignature(candidate, signal);
      const now = new Date(); await utimes(candidate, now, now);
    }, signal);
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
