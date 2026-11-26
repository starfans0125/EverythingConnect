import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { StandaloneExport } from "./index.js";
import { checkStandaloneIntegrity, inspectStandaloneIntegrity, readStandaloneManifest, relocatedSnapshot, stageVerifiedToolkit, type StandaloneIntegrityManifest, type StandaloneIntegrityResult } from "./standalone.js";

const require = createRequire(import.meta.url);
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
const signature = (m: StandaloneIntegrityManifest) => createHash("sha256").update(JSON.stringify([m.packageId, m.configFingerprint, m.files])).digest("hex");
const verify = (dir: string) => checkStandaloneIntegrity(pathToFileURL(join(dir, "connect.ir.json")));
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

async function pendingReceipt(dir: string, expectedRoot: BigIntStats): Promise<{ signature: string; delivery: Delivery }> {
  const pending = join(dir, pendingName);
  const info = await infoAt(pending);
  const marker = await infoAt(join(pending, receiptName));
  if (!info?.isDirectory() || !marker?.isFile() || marker.nlink !== 1n || marker.size > 1024n ||
      (process.getuid && (info.uid !== BigInt(process.getuid()) || (info.mode & 0o077n) !== 0n))) throw new Error(emptyRequired);
  const receipt = JSON.parse(await readFile(join(pending, receiptName), "utf8"));
  const delivery = receipt?.format === "ec-toolkit-publication/1" ? "legacy" :
    receipt?.format === "ec-toolkit-publication/2" && ["links", "copy"].includes(receipt.delivery) ? receipt.delivery as Delivery : undefined;
  if (!delivery || receipt.root !== identity(expectedRoot) ||
      typeof receipt.signature !== "string" || !/^[a-f0-9]{64}$/.test(receipt.signature)) throw new Error(emptyRequired);
  return { signature: receipt.signature, delivery };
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

async function digestFile(path: string, limit?: number): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Expected a regular toolkit file: " + path);
    const hash = createHash("sha256");
    if (limit !== 0) for await (const chunk of file.createReadStream({ autoClose: false, end: limit === undefined ? undefined : limit - 1 })) hash.update(chunk);
    return hash.digest("hex");
  } finally { await file.close(); }
}

const copyTicket = (file: string) => ".ec-copy-" + createHash("sha256").update(file).digest("hex");
const linkUnsupported = (error: unknown) => ["ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV", "ENOSYS", "EMLINK"].includes(code(error) ?? "");

async function prepareDelivery(stage: string, files: string[]): Promise<Delivery> {
  const probe = join(stage, ".ec-link-probe");
  try { await link(join(stage, "connect.ir.json"), probe); }
  catch (error) { if (linkUnsupported(error)) return "copy"; throw error; }
  await unlink(probe);
  const delivery = join(stage, deliveryName);
  await mkdir(delivery, { mode: 0o700 });
  // A linked output can be edited before recovery. Keep the verified source inode private.
  for (const file of files) await copyFile(join(stage, file), join(delivery, copyTicket(file)), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  return "links";
}

async function appendFrom(source: string, target: FileHandle, start: number) {
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { for await (const chunk of input.createReadStream({ start, autoClose: false })) await target.writeFile(chunk); }
  finally { await input.close(); }
}

async function installFile(pending: string, outDir: string, file: string, expectedHash: string, recovery: boolean, delivery: Delivery): Promise<void> {
  const source = join(pending, file), target = join(outDir, file);
  const copyRecord = join(pending, copyTicket(file));
  try {
    if (!recovery || !await infoAt(target)) {
      if (delivery === "links") {
        const dir = join(pending, deliveryName), ready = join(dir, copyTicket(file));
        if (!(await infoAt(dir))?.isDirectory()) throw new Error("Staging installation directory changed");
        if (!recovery || ((await infoAt(ready))?.isFile() && await digestFile(ready) === expectedHash)) {
          try { await link(ready, target); return; }
          catch (error) { if (!linkUnsupported(error)) throw error; }
        }
      }
      const info = await lstat(source);
      const output = await open(target, constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_WRONLY, info.mode & 0o777);
      try {
        await writeFile(copyRecord, identity(await output.stat({ bigint: true })), { flag: "wx", mode: 0o600, flush: true });
        await appendFrom(source, output, 0);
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
    if (prior.size === prepared.size && await digestFile(target) === expectedHash) return;
    const record = await infoAt(copyRecord);
    const ticket = record?.isFile() && record.nlink === 1n && record.size <= 128n ? await readFile(copyRecord, "utf8") : undefined;
    if (ticket === identity(prior) && prior.size < prepared.size &&
        await digestFile(target) === await digestFile(source, Number(prior.size))) {
      const output = await open(target, constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW);
      try {
        const now = await output.stat({ bigint: true });
        if (identity(now) === ticket && now.size === prior.size && now.ctimeNs === prior.ctimeNs) {
          await appendFrom(source, output, Number(now.size));
          return;
        }
      } finally { await output.close(); }
    }
  }
  throw new Error("Output changed during the interrupted export; preserved file: " + target);
}

// Delete only transaction files we know. Extra files in a recovered staging area stay available.
async function retire(pending: string, outDir: string, root: BigIntStats, files: string[], dirs: string[], delivery: Delivery) {
  const retired = join(outDir, buildPrefix(root) + randomUUID());
  try {
    await rename(pending, retired);
    for (const dir of dirs) if (!(await infoAt(join(retired, dir)))?.isDirectory()) throw new Error("Staging directory changed: " + dir);
    if (delivery === "links") {
      const dir = join(retired, deliveryName);
      if (!(await infoAt(dir))?.isDirectory()) throw new Error("Staging installation directory changed");
      for (const file of files) await unlink(join(dir, copyTicket(file))).catch(error => { if (code(error) !== "ENOENT") throw error; });
      await rmdir(dir);
    }
    for (const file of [...files, receiptName, lockName]) await unlink(join(retired, file));
    for (const file of files) await unlink(join(retired, copyTicket(file))).catch(error => { if (code(error) !== "ENOENT") throw error; });
    for (const dir of [...dirs].reverse()) await rmdir(join(retired, dir));
    await rmdir(retired);
  } catch (error) {
    const moved = await infoAt(retired);
    if (code(error) === "ENOENT" && !moved && !await infoAt(pending)) return;
    return "Staging cleanup requires attention at " + (moved ? retired : pending) + ": " + String(error);
  }
}

async function finishPending(outDir: string, original: BigIntStats, recovery: boolean, expected?: StandaloneIntegrityManifest): Promise<StandaloneExport> {
  const pending = join(outDir, pendingName);
  const lockPath = join(pending, lockName);
  const lockInfo = await infoAt(lockPath);
  if (!lockInfo?.isFile() || lockInfo.size !== 0n || lockInfo.nlink !== 1n) throw new Error("Invalid toolkit publication lock");
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(lockPath, { timeout: 0 });
  let committed: StandaloneIntegrityResult;
  let manifest: StandaloneIntegrityManifest;
  let delivery: Delivery;
  let files: string[], dirs: string[];
  try {
    try { db.exec("BEGIN IMMEDIATE"); }
    catch (error) {
      if (error instanceof Error && "errcode" in error && error.errcode === 5) throw new Error("Another writer is publishing this toolkit");
      throw error;
    }
    const record = await pendingReceipt(outDir, original);
    const key = record.signature;
    delivery = record.delivery;
    manifest = expected && !recovery ? expected : (await inspectStandaloneIntegrity(pathToFileURL(join(pending, "connect.ir.json")))).manifest;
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
      const path = join(outDir, dir);
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if (!recovery || code(error) !== "EEXIST" || !(await infoAt(path))?.isDirectory()) throw error; }
    }
    for (const file of files) await installFile(pending, outDir, file, manifest.files[file]?.sha256 ?? await digestFile(join(pending, file)), recovery, delivery);
    committed = await verify(outDir);
  } finally { db.close(); }

  const cleanupWarning = await retire(pending, outDir, original, files, dirs, delivery);
  return { ...exportResult(outDir, manifest, committed), ...(cleanupWarning && { cleanupWarning }) };
}

async function resumePublication(outDir: string, original: BigIntStats, expectedKey?: string, expected?: StandaloneIntegrityManifest): Promise<StandaloneExport> {
  const root = await infoAt(outDir);
  if (!root?.isDirectory() || identity(root) !== identity(original)) throw new Error("Standalone output changed during recovery");
  const pending = join(outDir, pendingName);
  if (await infoAt(pending)) {
    try {
      const { signature: key } = await pendingReceipt(outDir, original);
      if (expectedKey && expectedKey !== key) throw new Error("Output contains an interrupted export with different contents");
      expectedKey = key;
      return await finishPending(outDir, original, true, expected);
    } catch (error) {
      if (await infoAt(pending)) throw error;
    }
  }
  const current = await infoAt(outDir);
  if (!current?.isDirectory() || identity(current) !== identity(original) || !await infoAt(join(outDir, "package-integrity.json"))) {
    throw new Error("No interrupted toolkit publication at " + outDir);
  }
  const { manifest, integrity } = await inspectStandaloneIntegrity(pathToFileURL(join(outDir, "connect.ir.json")));
  if (expectedKey && signature(manifest) !== expectedKey) throw new Error("Completed toolkit differs from the interrupted export");
  return { ...exportResult(outDir, manifest, integrity), alreadyPublished: true };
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

export async function recoverStandaloneToolkit(requested: string, options: { outDir?: string; exact?: boolean } = {}): Promise<StandaloneExport> {
  if (options.exact && options.outDir === undefined) throw new Error("--exact requires a separate recovery destination");
  const outDir = await outputPath(requested);
  const original = await infoAt(outDir);
  if (!original?.isDirectory()) throw new Error("No interrupted toolkit publication at " + outDir);
  if (options.outDir === undefined) return resumePublication(outDir, original);

  const target = await outputPath(options.outDir);
  const targetInfo = await infoAt(target);
  if (await containsDirectory(original, dirname(target)) || (targetInfo?.isDirectory() && await containsDirectory(targetInfo, outDir))) {
    throw new Error("Recovery source and destination must be separate directories");
  }
  const pending = join(outDir, pendingName);
  const source = await infoAt(pending) ? pending : outDir;
  const key = source === pending ? (await pendingReceipt(outDir, original)).signature : undefined;
  const location = pathToFileURL(join(source, "connect.ir.json"));
  const manifest = await readStandaloneManifest(location), expected = signature(manifest);
  if (key && key !== expected) throw new Error("Interrupted toolkit manifest changed");
  const copyPlan = options.exact ? { manifest, replacements: undefined } : await relocatedSnapshot(location, manifest, target);
  const checkSource = async () => {
    if (signature((await inspectStandaloneIntegrity(location)).manifest) !== expected) throw new Error("Recovery source changed");
  };
  if (targetInfo?.isDirectory() && !await infoAt(join(target, pendingName)) && await infoAt(join(target, "package-integrity.json"))) {
    await checkSource();
    return resumePublication(target, targetInfo, signature(copyPlan.manifest));
  }
  const { publish, wasPending } = await prepareOutputDirectory(target);
  if (wasPending) await checkSource();
  return publish(async stage => {
    const copy = await stageVerifiedToolkit(location, stage, copyPlan.replacements);
    if (signature(copy.manifest) !== expected) throw new Error("Recovery source changed");
    return verify(stage);
  }, copyPlan.manifest);
}

export async function prepareOutputDirectory(requested: string) {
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
    if (original && wasPending) return resumePublication(outDir, original, signature(manifest), manifest);
    const stage = await stageFor(parent, outDir, original);
    const pending = join(outDir, pendingName);
    let ownsStage = true;
    try {
      const prepared = await write(stage);
      const current = await infoAt(outDir);
      if (original ? !current || identity(current) !== identity(original) : !!current) throw new Error("Standalone output changed during export");
      if (!original) {
        await rename(stage, outDir);
        ownsStage = false;
        return exportResult(outDir, manifest, prepared);
      }

      const key = signature(manifest);
      const names = await contents(outDir, original);
      if (names.includes(pendingName)) throw new Error("Another writer is publishing this toolkit");
      if (names.length) throw new Error(emptyRequired);
      const paths = [...Object.keys(manifest.files), "package-integrity.json"];
      const delivery = await prepareDelivery(stage, paths);
      await writeFile(join(stage, receiptName), JSON.stringify({ format: "ec-toolkit-publication/2", root: identity(original), signature: key, delivery }), { flag: "wx", mode: 0o600 });
      await writeFile(join(stage, lockName), "", { flag: "wx", mode: 0o600 });
      const destination = await infoAt(outDir);
      if (!destination?.isDirectory() || identity(destination) !== identity(original)) throw new Error("Standalone output changed during export");
      await rename(stage, pending);
      ownsStage = false;

      try { return await finishPending(outDir, original, false, manifest); }
      catch (error) {
        if (error instanceof DestinationOccupied) {
          const warning = await retire(pending, outDir, original, paths, directories(paths), delivery);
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
