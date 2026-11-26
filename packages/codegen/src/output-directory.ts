import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { constants, type BigIntStats } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { StandaloneExport } from "./index.js";
import { checkStandaloneIntegrity, inspectStandaloneIntegrity, readStandaloneManifest, relocatedSnapshot, stageVerifiedToolkit, type StandaloneIntegrityManifest, type StandaloneIntegrityResult } from "./standalone.js";

const require = createRequire(import.meta.url);
const run = promisify(execFile);
const publisher = fileURLToPath(new URL(`./native/ec-publish-directory-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));

export async function renameWithoutReplacement(stage: string, destination: string, signal?: AbortSignal): Promise<"published" | "occupied" | "unsupported"> {
  signal?.throwIfAborted();
  try { await run(publisher, [stage, destination], { windowsHide: true }); return "published"; }
  catch (error) {
    const status = (error as { code?: number | string }).code;
    if (status === 2) return "occupied";
    if (status === 3 || status === "ENOENT" || status === "ENOEXEC" || status === "EACCES" || status === "EPERM") return "unsupported";
    throw error;
  }
}
const emptyRequired = "Standalone output must be a new or empty directory";
class DestinationOccupied extends Error { constructor() { super(emptyRequired); } }
const pendingName = ".ec-toolkit-pending";
const receiptName = ".ec-publication.json";
const lockName = ".ec-publication.sqlite";
const deliveryName = ".ec-install";
type Delivery = "legacy" | "links" | "copy";
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const identity = (info: BigIntStats) => [info.dev, info.ino].join("-");
const buildPrefix = (info: BigIntStats) => ".ec-toolkit-build-" + identity(info) + "-";
const retiredPrefix = (root: BigIntStats) => ".ec-toolkit-retired-" + identity(root) + "-";
const retiredName = (root: BigIntStats, stage: BigIntStats, key: string) => retiredPrefix(root) + identity(stage) + "-" + key;
const signature = (m: StandaloneIntegrityManifest) => createHash("sha256").update(JSON.stringify([m.packageId, m.configFingerprint, m.files])).digest("hex");
const verify = (dir: string, signal?: AbortSignal) => checkStandaloneIntegrity(pathToFileURL(join(dir, "connect.ir.json")), signal);
function exportResult(outDir: string, manifest: StandaloneIntegrityManifest, integrity: StandaloneIntegrityResult): StandaloneExport {
  return { outDir, files: [...Object.keys(manifest.files), "package-integrity.json"], configFingerprint: integrity.configFingerprint, integrity };
}

function directories(files: string[]): string[] {
  const result = new Set<string>();
  for (const file of files) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) result.add(parts.slice(0, i).join("/"));
  }
  return [...result].sort();
}

async function infoAt(path: string) {
  return lstat(path, { bigint: true }).catch(error => { if (code(error) !== "ENOENT") throw error; return undefined; });
}

async function publicationReceipt(pending: string, expectedRoot: BigIntStats): Promise<{ signature: string; delivery: Delivery; stage: string }> {
  const info = await infoAt(pending);
  const marker = await infoAt(join(pending, receiptName));
  if (!info?.isDirectory() || !marker?.isFile() || marker.nlink !== 1n || marker.size > 1024n ||
      (process.getuid && (info.uid !== BigInt(process.getuid()) || (info.mode & 0o077n) !== 0n))) throw new Error(emptyRequired);
  const receipt = JSON.parse(await readFile(join(pending, receiptName), "utf8"));
  const delivery = receipt?.format === "ec-toolkit-publication/1" ? "legacy" :
    receipt?.format === "ec-toolkit-publication/2" && ["links", "copy"].includes(receipt.delivery) ? receipt.delivery as Delivery : undefined;
  if (!delivery || receipt.root !== identity(expectedRoot) || (receipt.stage !== undefined && receipt.stage !== identity(info)) ||
      typeof receipt.signature !== "string" || !/^[a-f0-9]{64}$/.test(receipt.signature)) throw new Error(emptyRequired);
  return { signature: receipt.signature, delivery, stage: identity(info) };
}

async function contents(dir: string, info: BigIntStats) {
  // Staging on the destination volume also supports mount points and read-only parents.
  const prefix = buildPrefix(info);
  return (await readdir(dir, { withFileTypes: true }))
    .filter(entry => !(entry.isDirectory() && entry.name.startsWith(prefix))).map(entry => entry.name);
}

async function stageFor(parent: string, outDir: string, original?: BigIntStats) {
  if (!original || (await lstat(parent, { bigint: true })).dev === original.dev) {
    try { return await mkdtemp(join(parent, ".ec-toolkit-")); }
    catch (error) { if (!original || !["EACCES", "EPERM", "EROFS"].includes(code(error) ?? "")) throw error; }
  }
  return mkdtemp(join(outDir, buildPrefix(original)));
}

async function digestFile(path: string, signal?: AbortSignal, limit?: number): Promise<string> {
  signal?.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Expected a regular toolkit file: " + path);
    const hash = createHash("sha256");
    if (limit !== 0) for await (const chunk of file.createReadStream({ autoClose: false, end: limit === undefined ? undefined : limit - 1, signal })) hash.update(chunk);
    return hash.digest("hex");
  } finally { await file.close(); }
}

const copyTicket = (file: string) => ".ec-copy-" + createHash("sha256").update(file).digest("hex");
const linkUnsupported = (error: unknown) => ["ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV", "ENOSYS", "EMLINK"].includes(code(error) ?? "");

async function prepareDelivery(stage: string, files: string[], signal?: AbortSignal): Promise<Delivery> {
  signal?.throwIfAborted();
  const probe = join(stage, ".ec-link-probe");
  try { await link(join(stage, "connect.ir.json"), probe); }
  catch (error) { if (linkUnsupported(error)) return "copy"; throw error; }
  await unlink(probe);
  const delivery = join(stage, deliveryName);
  await mkdir(delivery, { mode: 0o700 });
  // A linked output can be edited before recovery. Keep the verified source inode private.
  for (const file of files) {
    signal?.throwIfAborted();
    await copyFile(join(stage, file), join(delivery, copyTicket(file)), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  }
  return "links";
}

async function appendFrom(source: string, target: FileHandle, start: number, signal?: AbortSignal) {
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { for await (const chunk of input.createReadStream({ start, autoClose: false, signal })) await target.writeFile(chunk); }
  finally { await input.close(); }
}

async function installFile(pending: string, outDir: string, file: string, expectedHash: string, recovery: boolean, delivery: Delivery, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const source = join(pending, file), target = join(outDir, file);
  const copyRecord = join(pending, copyTicket(file));
  try {
    if (!recovery || !await infoAt(target)) {
      if (delivery === "links") {
        const dir = join(pending, deliveryName), ready = join(dir, copyTicket(file));
        if (!(await infoAt(dir))?.isDirectory()) throw new Error("Staging installation directory changed");
        if (!recovery || ((await infoAt(ready))?.isFile() && await digestFile(ready, signal) === expectedHash)) {
          signal?.throwIfAborted();
          try { await link(ready, target); return; }
          catch (error) { if (!linkUnsupported(error)) throw error; }
        }
      }
      const info = await lstat(source);
      signal?.throwIfAborted();
      const output = await open(target, constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_WRONLY, info.mode & 0o777);
      try {
        await writeFile(copyRecord, identity(await output.stat({ bigint: true })), { flag: "wx", mode: 0o600, flush: true });
        await appendFrom(source, output, 0, signal);
      } finally { await output.close(); }
      return;
    }
  } catch (error) {
    if (!recovery || code(error) !== "EEXIST") throw error;
  }
  const prior = await infoAt(target);
  const prepared = await infoAt(source);
  if (prior?.isFile() && prepared?.isFile()) {
    if (prior.dev === prepared.dev && prior.ino === prepared.ino) return;
    if (prior.size === prepared.size && await digestFile(target, signal) === expectedHash) return;
    const record = await infoAt(copyRecord);
    const ticket = record?.isFile() && record.nlink === 1n && record.size <= 128n ? await readFile(copyRecord, "utf8") : undefined;
    if (ticket === identity(prior) && prior.size < prepared.size &&
        await digestFile(target, signal) === await digestFile(source, signal, Number(prior.size))) {
      const output = await open(target, constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW);
      try {
        const now = await output.stat({ bigint: true });
        if (identity(now) === ticket && now.size === prior.size && now.ctimeNs === prior.ctimeNs) {
          await appendFrom(source, output, Number(now.size), signal);
          return;
        }
      } finally { await output.close(); }
    }
  }
  throw new Error("Output changed during the interrupted export; preserved file: " + target);
}

async function ignoreMissing(work: Promise<unknown>): Promise<void> {
  try { await work; } catch (error) { if (code(error) !== "ENOENT") throw error; }
}

// Keep the publication receipt until only an empty directory remains. A later process can resume every unlink.
async function discardStage(dir: string, files: string[], dirs: string[], delivery: Delivery,
  checked?: { manifest: StandaloneIntegrityManifest; manifestHash: string; outDir: string }): Promise<void> {
  async function remove(path: string, file?: string) {
    const info = await infoAt(path);
    if (!info) return;
    if (!info.isFile()) throw new Error("Changed staging file preserved: " + path);
    if (checked && file) {
      const expected = checked.manifest.files[file]?.sha256 ?? checked.manifestHash;
      const visible = await infoAt(join(checked.outDir, file));
      if (!visible?.isFile() || identity(visible) !== identity(info)) {
        try {
          if (await digestFile(path) !== expected) throw new Error("Changed staging file preserved: " + path);
        } catch (error) { if (code(error) === "ENOENT" && !await infoAt(path)) return; throw error; }
      }
      const now = await infoAt(path);
      if (!now) return;
      if (identity(now) !== identity(info) || now.mtimeNs !== info.mtimeNs || now.size !== info.size) throw new Error("Changed staging file preserved: " + path);
    }
    await ignoreMissing(unlink(path));
  }
  for (const relative of dirs) {
    const info = await infoAt(join(dir, relative));
    if (info && !info.isDirectory()) throw new Error("Changed staging directory preserved: " + relative);
  }
  if (delivery === "links") {
    const copies = join(dir, deliveryName), info = await infoAt(copies);
    if (info) {
      if (!info.isDirectory()) throw new Error("Staging installation directory changed");
      for (const file of files) await remove(join(copies, copyTicket(file)), file);
      await ignoreMissing(rmdir(copies));
    }
  }
  for (const file of files) {
    await remove(join(dir, file), file);
    const path = join(dir, copyTicket(file)), ticket = await infoAt(path);
    if (ticket) {
      if (!ticket.isFile() || ticket.nlink !== 1n || ticket.size > 128n || !/^\d+-\d+$/.test(await readFile(path, "utf8"))) {
        throw new Error("Changed copy record preserved: " + path);
      }
      await remove(path);
    }
  }
  for (const relative of [...dirs].reverse()) await ignoreMissing(rmdir(join(dir, relative)));
  const extra = (await readdir(dir)).find(name => name !== receiptName && name !== lockName);
  if (extra) throw new Error("Unrelated staging entry preserved: " + extra);
  const lock = await infoAt(join(dir, lockName));
  if (lock && (!lock.isFile() || lock.nlink !== 1n || lock.size !== 0n)) throw new Error("Changed publication lock preserved");
  await remove(join(dir, lockName));
  await remove(join(dir, receiptName));
  await ignoreMissing(rmdir(dir));
}

async function retire(pending: string, outDir: string, root: BigIntStats, files: string[], dirs: string[], delivery: Delivery,
  expectedStage: string, manifest?: StandaloneIntegrityManifest) {
  let path = pending;
  try {
    const stage = await infoAt(pending);
    if (!stage) return;
    if (!stage.isDirectory() || identity(stage) !== expectedStage) throw new Error("Staging directory changed");
    const name = manifest ? retiredName(root, stage, signature(manifest)) : buildPrefix(root) + randomUUID();
    const retired = join(outDir, name);
    await rename(pending, retired);
    path = retired;
    const checked = manifest && { manifest, manifestHash: await digestFile(join(outDir, "package-integrity.json")), outDir };
    await discardStage(retired, files, dirs, delivery, checked);
  } catch (error) {
    if (code(error) === "ENOENT" && !await infoAt(path)) return;
    return "Staging cleanup requires attention at " + path + ": " + String(error);
  }
}

async function finishRetired(outDir: string, root: BigIntStats, manifest: StandaloneIntegrityManifest): Promise<string | undefined> {
  const key = signature(manifest), warnings: string[] = [];
  const files = [...Object.keys(manifest.files), "package-integrity.json"];
  for (const entry of await readdir(outDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(retiredPrefix(root))) continue;
    const path = join(outDir, entry.name);
    try {
      const info = await infoAt(path);
      if (!info?.isDirectory() || entry.name !== retiredName(root, info, key) ||
          (process.getuid && (info.uid !== BigInt(process.getuid()) || (info.mode & 0o077n) !== 0n))) continue;
      if (!(await readdir(path)).length) { await ignoreMissing(rmdir(path)); continue; }
      const record = await publicationReceipt(path, root);
      if (record.signature !== key) throw new Error("Retired publication identity changed");
      const manifestHash = await digestFile(join(outDir, "package-integrity.json"));
      await discardStage(path, files, directories(files), record.delivery, { manifest, manifestHash, outDir });
    } catch (error) {
      if (code(error) !== "ENOENT" || await infoAt(path)) warnings.push("Staging cleanup requires attention at " + path + ": " + String(error));
    }
  }
  return warnings.length ? warnings.join("\n") : undefined;
}

async function finishPending(outDir: string, original: BigIntStats, recovery: boolean, expected?: StandaloneIntegrityManifest, signal?: AbortSignal): Promise<StandaloneExport> {
  signal?.throwIfAborted();
  const pending = join(outDir, pendingName);
  const lockPath = join(pending, lockName);
  const lockInfo = await infoAt(lockPath);
  if (!lockInfo?.isFile() || lockInfo.size !== 0n || lockInfo.nlink !== 1n) throw new Error("Invalid toolkit publication lock");
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const lockUrl = pathToFileURL(lockPath);
  lockUrl.searchParams.set("mode", "rw");
  const db = new DatabaseSync(lockUrl.href, { timeout: 0 });
  let committed: StandaloneIntegrityResult;
  let manifest: StandaloneIntegrityManifest;
  let delivery: Delivery;
  let stageId: string;
  let files: string[], dirs: string[];
  try {
    try { db.exec("BEGIN IMMEDIATE"); }
    catch (error) {
      if (error instanceof Error && "errcode" in error && error.errcode === 5) throw new Error("Another writer is publishing this toolkit");
      throw error;
    }
    const record = await publicationReceipt(pending, original);
    const key = record.signature;
    delivery = record.delivery;
    stageId = record.stage;
    manifest = expected && !recovery ? expected : (await inspectStandaloneIntegrity(pathToFileURL(join(pending, "connect.ir.json")), signal)).manifest;
    if (signature(manifest) !== key || (expected && signature(expected) !== key)) throw new Error("Interrupted toolkit manifest changed");
    if (Object.keys(manifest.files).some(path => path.startsWith(".ec-") || path === "package-integrity.json")) {
      throw new Error("Interrupted toolkit includes a reserved publication path");
    }
    files = Object.keys(manifest.files).filter(path => path !== "connect.ir.json");
    // All normal entry points need the main IR, so install it last.
    files.push("package-integrity.json", "connect.ir.json");
    dirs = directories(files);
    if (recovery) {
      const allowed = new Set([...files, ...dirs, pendingName]);
      for (const dir of ["", ...dirs]) {
        signal?.throwIfAborted();
        if (dir) {
          const info = await infoAt(join(outDir, dir));
          if (!info) continue;
          if (!info.isDirectory()) throw new Error("Output directory changed during recovery: " + dir);
        }
        const names = dir ? await readdir(join(outDir, dir)) : await contents(outDir, original);
        for (const name of names) {
          const relative = dir ? dir + "/" + name : name;
          if (!allowed.has(relative)) throw new Error("Unrelated output entry preserved during recovery: " + relative);
        }
      }
    } else if ((await contents(outDir, original)).some(name => name !== pendingName)) {
      throw new DestinationOccupied();
    }
    for (const dir of dirs) {
      signal?.throwIfAborted();
      const path = join(outDir, dir);
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if (!recovery || code(error) !== "EEXIST" || !(await infoAt(path))?.isDirectory()) throw error; }
    }
    for (const file of files) await installFile(pending, outDir, file, manifest.files[file]?.sha256 ?? await digestFile(join(pending, file), signal), recovery, delivery, signal);
    committed = await verify(outDir, signal);
  } finally { db.close(); }

  const cleanupWarning = await retire(pending, outDir, original, files, dirs, delivery, stageId, manifest);
  return { ...exportResult(outDir, manifest, committed), ...(cleanupWarning && { cleanupWarning }) };
}

async function resumePublication(outDir: string, original: BigIntStats, options: { expectedKey?: string; expected?: StandaloneIntegrityManifest; signal?: AbortSignal }): Promise<StandaloneExport> {
  const { expected, signal } = options;
  let { expectedKey } = options;
  signal?.throwIfAborted();
  const root = await infoAt(outDir);
  if (!root?.isDirectory() || identity(root) !== identity(original)) throw new Error("Standalone output changed during recovery");
  const pending = join(outDir, pendingName);
  if (await infoAt(pending)) {
    try {
      const { signature: key } = await publicationReceipt(pending, original);
      if (expectedKey && expectedKey !== key) throw new Error("Output contains an interrupted export with different contents");
      expectedKey = key;
      return await finishPending(outDir, original, true, expected, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (await infoAt(pending)) throw error;
    }
  }
  const current = await infoAt(outDir);
  if (!current?.isDirectory() || identity(current) !== identity(original) || !await infoAt(join(outDir, "package-integrity.json"))) {
    throw new Error("No interrupted toolkit publication at " + outDir);
  }
  const { manifest, integrity } = await inspectStandaloneIntegrity(pathToFileURL(join(outDir, "connect.ir.json")), signal);
  if (expectedKey && signature(manifest) !== expectedKey) throw new Error("Completed toolkit differs from the interrupted export");
  const cleanupWarning = await finishRetired(outDir, original, manifest);
  return { ...exportResult(outDir, manifest, integrity), alreadyPublished: true, ...(cleanupWarning && { cleanupWarning }) };
}

async function outputPath(requested: string): Promise<string> {
  const absolute = resolve(requested);
  return join(await realpath(dirname(absolute)), basename(absolute));
}

async function containsDirectory(root: BigIntStats, path: string): Promise<boolean> {
  for (let current = await realpath(path);; current = dirname(current)) {
    if (identity(await lstat(current, { bigint: true })) === identity(root)) return true;
    if (dirname(current) === current) return false;
  }
}

export async function recoverStandaloneToolkit(requested: string, options: { outDir?: string; exact?: boolean; signal?: AbortSignal } = {}): Promise<StandaloneExport> {
  const { signal } = options;
  signal?.throwIfAborted();
  if (options.exact && options.outDir === undefined) throw new Error("--exact requires a separate recovery destination");
  const outDir = await outputPath(requested);
  const original = await infoAt(outDir);
  if (!original?.isDirectory()) throw new Error("No interrupted toolkit publication at " + outDir);
  if (options.outDir === undefined) return resumePublication(outDir, original, { signal });

  const target = await outputPath(options.outDir);
  const targetInfo = await infoAt(target);
  if (await containsDirectory(original, dirname(target)) || (targetInfo?.isDirectory() && await containsDirectory(targetInfo, outDir))) {
    throw new Error("Recovery source and destination must be separate directories");
  }
  const pending = join(outDir, pendingName);
  const source = await infoAt(pending) ? pending : outDir;
  const key = source === pending ? (await publicationReceipt(pending, original)).signature : undefined;
  const location = pathToFileURL(join(source, "connect.ir.json"));
  const manifest = await readStandaloneManifest(location, signal), expected = signature(manifest);
  if (key && key !== expected) throw new Error("Interrupted toolkit manifest changed");
  const copyPlan = options.exact ? { manifest, replacements: undefined } : await relocatedSnapshot(location, manifest, target, signal);
  const checkSource = async () => {
    if (signature((await inspectStandaloneIntegrity(location, signal)).manifest) !== expected) throw new Error("Recovery source changed");
  };
  if (targetInfo?.isDirectory() && !await infoAt(join(target, pendingName)) && await infoAt(join(target, "package-integrity.json"))) {
    await checkSource();
    return resumePublication(target, targetInfo, { expectedKey: signature(copyPlan.manifest), signal });
  }
  const { publish, wasPending } = await prepareOutputDirectory(target, signal);
  if (wasPending) await checkSource();
  return publish(async stage => {
    const copy = await stageVerifiedToolkit(location, stage, copyPlan.replacements, signal);
    if (signature(copy.manifest) !== expected) throw new Error("Recovery source changed");
    return verify(stage, signal);
  }, copyPlan.manifest);
}

export async function prepareOutputDirectory(requested: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const absolute = resolve(requested);
  if (absolute === dirname(absolute)) throw new Error(emptyRequired);
  const parent = await realpath(dirname(absolute));
  const outDir = join(parent, basename(absolute));
  const original = await infoAt(outDir);
  if (original?.isSymbolicLink()) throw new Error("Symbolic standalone output paths are not allowed");
  if (original && !original.isDirectory()) throw new Error(emptyRequired);
  const entries = original ? await contents(outDir, original) : [];
  const wasPending = entries.includes(pendingName);
  if (entries.length && !wasPending) throw new Error(emptyRequired);

  async function publish(write: (stage: string) => Promise<StandaloneIntegrityResult>, manifest: StandaloneIntegrityManifest) {
    signal?.throwIfAborted();
    if (original && wasPending) return resumePublication(outDir, original, { expectedKey: signature(manifest), expected: manifest, signal });
    const stage = await stageFor(parent, outDir, original);
    const pending = join(outDir, pendingName);
    let ownsStage = true;
    try {
      const prepared = await write(stage);
      const current = await infoAt(outDir);
      signal?.throwIfAborted();
      if (original ? !current || identity(current) !== identity(original) : !!current) throw new Error("Standalone output changed during export");
      let root = original;
      if (!root) {
        const published = await renameWithoutReplacement(stage, outDir, signal);
        if (published === "occupied") throw new Error("Standalone output changed during export: " + outDir);
        if (published === "published") {
          ownsStage = false;
          return exportResult(outDir, manifest, prepared);
        }
        signal?.throwIfAborted();
        try { await mkdir(outDir, { mode: 0o700 }); }
        catch (error) { if (code(error) === "EEXIST") throw new Error("Standalone output changed during export: " + outDir); throw error; }
        root = await lstat(outDir, { bigint: true });
        if (!root.isDirectory()) throw new Error("Standalone output changed during export");
      }

      const key = signature(manifest);
      const names = await contents(outDir, root);
      if (names.includes(pendingName)) throw new Error("Another writer is publishing this toolkit");
      if (names.length) throw new Error(emptyRequired);
      const paths = [...Object.keys(manifest.files), "package-integrity.json"];
      const delivery = await prepareDelivery(stage, paths, signal);
      const stageId = identity(await lstat(stage, { bigint: true }));
      await writeFile(join(stage, receiptName), JSON.stringify({ format: "ec-toolkit-publication/2", root: identity(root), stage: stageId, signature: key, delivery }), { flag: "wx", mode: 0o600 });
      await writeFile(join(stage, lockName), "", { flag: "wx", mode: 0o600 });
      const destination = await infoAt(outDir);
      if (!destination?.isDirectory() || identity(destination) !== identity(root)) throw new Error("Standalone output changed during export");
      signal?.throwIfAborted();
      await rename(stage, pending);
      ownsStage = false;

      try { return await finishPending(outDir, root, false, manifest, signal); }
      catch (error) {
        if (error instanceof DestinationOccupied) {
          const warning = await retire(pending, outDir, root, paths, directories(paths), delivery, stageId);
          if (warning) throw new Error(emptyRequired + ". " + warning);
        }
        throw error;
      }
    } finally {
      if (ownsStage) await rm(stage, { recursive: true, force: true });
    }
  }
  return { outDir, publish, wasPending };
}
