import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export const fileIdentity = info => info && info.dev + ":" + info.ino;
export const inspectPath = path => lstat(path, { bigint: true }).catch(error => { if (error.code !== "ENOENT") throw error; });

// A rename may change the root ctime. Bind the names, inodes and modification metadata of every entry below it.
export async function bundleGeneration(root, identity, signal) {
  const first = await lstat(root, { bigint: true });
  if (!first.isDirectory() || fileIdentity(first) !== identity) throw new Error("App directory changed: " + root);
  const hash = createHash("sha256");
  function observe(name, info) {
    hash.update(JSON.stringify([name, fileIdentity(info), String(info.birthtimeNs), Number(info.mode), Number(info.uid), Number(info.gid),
      String(info.nlink), String(info.size), String(info.mtimeNs), name ? String(info.ctimeNs) : null]) + "\n");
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
  return { identity, stamp: hash.digest("hex") };
}

export const sameGeneration = (left, right) => left?.identity === right?.identity && left?.stamp === right?.stamp;
