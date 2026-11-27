import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { bundleGeneration, fileIdentity as inode, inspectPath as inspect, sameGeneration } from "./macos-bundle-generation.mjs";
import { listMacBundleStages, lockStage, readPublicationState, recordPublication, stageNameMatches } from "./macos-publication-record.mjs";

const exec = promisify(execFile);
const codegen = fileURLToPath(new URL("../../../packages/codegen/", import.meta.url));
const tool = "ec-publish-directory-darwin-" + process.arch;
const bundleId = "io.everythingconnect.desktop";

export async function macBundleIdentity(path, message = "Refusing to replace a path that is not an EverythingConnect bundle: ") {
  const info = await inspect(path);
  if (!info) return;
  const contents = join(path, "Contents"), plist = join(contents, "Info.plist");
  if (!info.isDirectory() || !(await inspect(contents))?.isDirectory() || !(await inspect(plist))?.isFile()) throw new Error(message + path);
  const { stdout } = await exec("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-expect", "string", "-n", "-o", "-", plist])
    .catch(cause => { throw new Error(message + path, { cause }); });
  if (stdout !== bundleId || inode(await inspect(path)) !== inode(info)) throw new Error(message + path);
  return inode(info);
}

async function snapshot(path, message, signal) {
  const identity = await macBundleIdentity(path, message);
  return identity && bundleGeneration(path, identity, signal);
}

async function commit(candidate, destination, selected, previous, signal, toolBundle = candidate) {
  const stage = dirname(candidate);
  const args = ["--publish-app", dirname(destination), basename(stage), basename(destination), selected, previous ?? "-"];
  async function tryTool(binary) {
    signal?.throwIfAborted();
    try { await exec(binary, args); return true; }
    catch (failure) {
      let error = failure;
      if (error.code === 64 && previous === undefined) {
        // Older bundled helpers already support exclusive publication for a first installation.
        signal?.throwIfAborted();
        try { await exec(binary, [candidate, destination]); return true; } catch (legacy) { error = legacy; }
      }
      if (["ENOENT", "ENOEXEC", 64].includes(error.code)) return false;
      if (error.code === 2) throw new Error("App destination or candidate changed before publication: " + destination, { cause: error });
      if (error.code === 3) throw new Error("Volume cannot atomically publish the app bundle at " + destination, { cause: error });
      if (error.code === 4) throw new Error("Another publication is committing in " + dirname(destination), { cause: error });
      throw error;
    }
  }
  if (await tryTool(join(codegen, "dist/native", tool))) return;
  if (await tryTool(join(toolBundle, "Contents/Resources/app/node_modules/@everything-connect/codegen/dist/native", tool))) return;
  const scratch = await mkdtemp(join(tmpdir(), "ec-app-publisher-"));
  try {
    await exec(process.execPath, [join(codegen, "scripts/build-publisher.mjs"), scratch]);
    if (!await tryTool(join(scratch, tool))) throw new Error("The native app directory publisher is unavailable");
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

// A known rejection leaves the prepared app intact. An uncertain disposition throws and keeps both locations.
async function commitAndConfirm(candidate, destination, selected, previous, signal, toolBundle = candidate) {
  let failure;
  try { await commit(candidate, destination, selected.identity, previous?.identity, signal, toolBundle); } catch (error) { failure = error; }
  const displaced = inode(await inspect(candidate));
  if (displaced === selected.identity) {
    if (!sameGeneration(await snapshot(candidate), selected)) throw new Error("Changed candidate retained at " + dirname(candidate), { cause: failure });
    return failure ?? new Error("App bundle publication was not committed: " + destination);
  }
  if (displaced !== previous?.identity || inode(await inspect(destination)) !== selected.identity ||
      !sameGeneration(await snapshot(destination, "Unexpected published app at "), selected)) {
    throw new Error("Could not confirm app publication; inspect the retained stage at " + dirname(candidate), { cause: failure });
  }
  if (previous) {
    let observed;
    try { observed = await bundleGeneration(candidate, previous.identity); } catch (error) { failure = error; }
    if (!sameGeneration(observed, previous)) {
      // The original was edited after the last check. Return that same directory to its name.
      try { await commit(candidate, destination, previous.identity, selected.identity, undefined, destination); }
      catch (error) { failure = error; }
      if (inode(await inspect(destination)) === previous.identity && sameGeneration(await snapshot(candidate), selected)) {
        return new Error("App changed during publication; its original directory was restored: " + destination, { cause: failure });
      }
      throw new Error("Could not confirm restoration; inspect the retained stage at " + dirname(candidate), { cause: failure });
    }
  }
}

/** Prepare privately, then publish at the final name in one filesystem operation. */
export async function withMacBundleStage(destination, prefix, prepare, signal) {
  const previous = await snapshot(destination, undefined, signal);
  signal?.throwIfAborted();
  const stage = await mkdtemp(join(dirname(destination), prefix));
  const candidate = join(stage, basename(destination));
  let disposable = true;
  let lease;
  try {
    lease = await lockStage(stage, true);
    if (!lease) throw new Error("New app stage is already in use");
    const scratch = join(stage, "work");
    await mkdir(scratch, { mode: 0o700 });
    await prepare(candidate, scratch);
    await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    signal?.throwIfAborted();
    const selected = await snapshot(candidate, "Expected a prepared EverythingConnect bundle at ", signal);
    if (!selected) throw new Error("Prepared app bundle is missing: " + candidate);
    if (!sameGeneration(await snapshot(destination, undefined, signal), previous)) throw new Error("App destination changed during preparation: " + destination);
    await recordPublication(stage, destination, selected, previous);
    disposable = false;
    const rejection = await commitAndConfirm(candidate, destination, selected, previous, signal);
    disposable = true;
    if (rejection) throw rejection;
  } finally {
    try { if (disposable) await rm(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    finally { lease?.close(); }
  }
}

/** Explicit recovery retains the other generation so the reviewed switch can be reversed. */
export async function recoverMacBundleStage(destination, prefix, name, restorePrevious, signal) {
  if (!stageNameMatches(name, prefix)) throw new Error("Expected a stage name returned by --list-stages");
  const parent = await realpath(dirname(destination)), stage = join(parent, name);
  destination = join(parent, basename(destination));
  const candidate = join(stage, basename(destination));
  const lease = await lockStage(stage);
  if (!lease) throw new Error("This publication stage is still active: " + name);
  try {
    const { state, record, detail } = await readPublicationState(stage, destination, signal);
    if (state !== "ready" && state !== "published") throw new Error("Cannot recover the changed stage " + name + ": " + detail);
    if (restorePrevious && !record.previous) throw new Error("This publication has no previous app to restore");
    const desired = restorePrevious ? "ready" : "published", changed = state !== desired;
    const selected = restorePrevious ? record.previous : record.selected, other = restorePrevious ? record.selected : record.previous;
    const selectedPath = changed ? candidate : destination;
    await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", selectedPath]);
    signal?.throwIfAborted();
    if (!sameGeneration(await snapshot(selectedPath, undefined, signal), selected) ||
        !sameGeneration(await snapshot(changed ? destination : candidate, undefined, signal), other)) {
      throw new Error("An app changed while verifying the recovery");
    }
    if (changed) {
      const rejection = await commitAndConfirm(candidate, destination, selected, other, signal,
        state === "ready" ? candidate : destination);
      if (rejection) throw rejection;
    }
    return { destination, stage: name, state: desired, changed, visibleIdentity: selected.identity };
  } finally { lease.close(); }
}

export const stageOptions = { "list-stages": { type: "boolean" }, "resume-stage": { type: "string" }, "restore-previous": { type: "string" } };

export function manageMacBundleStage(destination, prefix, values, signal) {
  const actions = Object.keys(stageOptions).filter(key => values[key] !== undefined);
  if (!actions.length) return;
  if (actions.length > 1) throw new Error("Choose one publication stage operation");
  const [action] = actions;
  if (action === "list-stages") return listMacBundleStages(destination, prefix, signal);
  return recoverMacBundleStage(destination, prefix, values[action], action === "restore-previous", signal);
}
