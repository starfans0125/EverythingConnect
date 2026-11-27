import { execFile } from "node:child_process";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const codegen = fileURLToPath(new URL("../../../packages/codegen/", import.meta.url));
const tool = "ec-publish-directory-darwin-" + process.arch;
const bundleId = "io.everythingconnect.desktop";
const inspect = path => lstat(path, { bigint: true }).catch(error => { if (error.code !== "ENOENT") throw error; });
const inode = info => info && info.dev + ":" + info.ino;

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

async function commit(candidate, destination, selected, previous, signal) {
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
  if (await tryTool(join(candidate, "Contents/Resources/app/node_modules/@everything-connect/codegen/dist/native", tool))) return;
  // A previously built app can carry an older publisher. Build the current helper inside our private stage.
  await exec(process.execPath, [join(codegen, "scripts/build-publisher.mjs"), stage]);
  if (!await tryTool(join(stage, tool))) throw new Error("The native app directory publisher is unavailable");
}

/** Prepare privately, then publish at the final name in one filesystem operation. */
export async function withMacBundleStage(destination, prefix, prepare, signal) {
  const previous = await macBundleIdentity(destination);
  signal?.throwIfAborted();
  const stage = await mkdtemp(join(dirname(destination), prefix));
  const candidate = join(stage, basename(destination));
  let disposable = true;
  try {
    await prepare(candidate, stage);
    signal?.throwIfAborted();
    const selected = await macBundleIdentity(candidate, "Expected a prepared EverythingConnect bundle at ");
    if (!selected) throw new Error("Prepared app bundle is missing: " + candidate);
    if (await macBundleIdentity(destination) !== previous) throw new Error("App destination changed during preparation: " + destination);
    disposable = false;
    let failure;
    try { await commit(candidate, destination, selected, previous, signal); } catch (error) { failure = error; }
    const displaced = inode(await inspect(candidate));
    if (displaced === selected) {
      disposable = true;
      throw failure ?? new Error("App bundle publication was not committed: " + destination);
    }
    if (displaced !== previous || inode(await inspect(destination)) !== selected ||
        (previous && await macBundleIdentity(candidate, "Unexpected displaced bundle retained at ") !== previous)) {
      throw new Error("Could not confirm app publication; inspect the retained stage at " + stage, { cause: failure });
    }
    disposable = true;
  } finally {
    if (disposable) await rm(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}
