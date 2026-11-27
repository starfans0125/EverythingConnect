import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";

export const fileIdentity = info => info && info.dev + ":" + info.ino;
export const inspectPath = path => lstat(path, { bigint: true }).catch(error => { if (error.code !== "ENOENT") throw error; });
export const privateEntry = info => info && info.uid === BigInt(process.getuid()) && (info.mode & 0o077n) === 0n;

export async function withPinnedBundleName(path, identity, message, work) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    .catch(cause => { throw new Error(message + path, { cause }); });
  try {
    const first = await directory.stat({ bigint: true });
    if (fileIdentity(first) !== identity) throw new Error(message + path);
    const check = async () => {
      const current = await inspectPath(path);
      if (fileIdentity(current) !== identity || current.ctimeNs !== first.ctimeNs) throw new Error(message + path);
    };
    await check();
    return await work(check);
  } finally { await directory.close(); }
}

export async function readStageFile(path, maxBytes) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!privateEntry(info) || !info.isFile() || info.nlink !== 1n || (maxBytes !== undefined && info.size > BigInt(maxBytes))) {
      throw new Error("Invalid private stage file: " + path);
    }
    const bytes = await file.readFile();
    if ((await file.stat({ bigint: true })).ctimeNs !== info.ctimeNs) throw new Error("Stage file changed while reading: " + path);
    return bytes;
  } finally { await file.close(); }
}

export function entryWitness(name, info) {
  return [name, fileIdentity(info), String(info.birthtimeNs), Number(info.mode), Number(info.uid), Number(info.gid),
    String(info.nlink), String(info.size), String(info.mtimeNs), name ? String(info.ctimeNs) : null];
}

// A rename may change the root ctime. Bind the names, inodes and modification metadata of every entry below it.
export async function bundleGeneration(root, identity, signal, collect) {
  const first = await lstat(root, { bigint: true });
  if (!first.isDirectory() || fileIdentity(first) !== identity) throw new Error("App directory changed: " + root);
  const hash = createHash("sha256");
  let entriesSeen = 0, witnessBytes = 0;
  function observe(name, info) {
    const row = entryWitness(name, info), line = JSON.stringify(row) + "\n";
    hash.update(line); entriesSeen++; witnessBytes += Buffer.byteLength(line);
    collect?.(row);
  }
  observe("", first);
  const directories = [{ path: root, relative: "", info: first }];
  async function entries(directory) {
    signal?.throwIfAborted();
    const names = (await readdir(directory.path)).sort(), inspected = [];
    for (let at = 0; at < names.length; at += 32) {
      signal?.throwIfAborted();
      const items = await Promise.all(names.slice(at, at + 32).map(async name => {
        const path = join(directory.path, name), info = await lstat(path, { bigint: true });
        if (info.dev !== first.dev) throw new Error("An app entry is on another volume: " + path);
        return { path, relative: join(directory.relative, name), info };
      }));
      inspected.push(...items);
    }
    const after = await lstat(directory.path, { bigint: true });
    if (fileIdentity(after) !== fileIdentity(directory.info) || after.ctimeNs !== directory.info.ctimeNs) {
      throw new Error("App directory changed during inspection: " + directory.path);
    }
    return inspected;
  }
  for (let at = 0; at < directories.length;) {
    const batch = directories.slice(at, at + 8);
    at += batch.length;
    for (const items of await Promise.all(batch.map(entries))) for (const item of items) {
      observe(item.relative, item.info);
      if (item.info.isDirectory()) directories.push(item);
    }
  }
  return { identity, stamp: hash.digest("hex"), entries: entriesSeen, witnessBytes };
}

export const sameGeneration = (left, right) => left?.identity === right?.identity && left?.stamp === right?.stamp;
