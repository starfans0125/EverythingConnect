import { renameWithoutReplacement } from "@everything-connect/codegen";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { access, link, lstat, open, readlink, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const absent = (error: NodeJS.ErrnoException): undefined => { if (error.code !== "ENOENT") throw error; return undefined; };

function sameFileVersion(before: BigIntStats | undefined, after: BigIntStats | undefined): boolean {
  return before?.dev === after?.dev && before?.ino === after?.ino && before?.size === after?.size &&
    before?.ctimeNs === after?.ctimeNs && before?.mtimeNs === after?.mtimeNs;
}

export async function readCompileInput(path: string) {
  const file = await open(path, "r");
  try {
    const before = await file.stat({ bigint: true });
    const verify = async () => {
      if (before.isFile() && !sameFileVersion(before, await stat(path, { bigint: true }).catch(absent))) {
        throw new Error("Compilation input changed; retry with the current file");
      }
    };
    const bytes = await file.readFile();
    await verify();
    return { bytes, verify };
  } finally { await file.close(); }
}

/** Compare the canonical bytes without loading an arbitrarily large destination into memory. */
export async function checkCompileOutput(path: string, expected: Buffer): Promise<"current" | "outdated" | "missing"> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) return "missing";
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new Error("Expected a regular compiled output file");
    if (before.size !== BigInt(expected.length)) return "outdated";
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, expected.length));
    for (let offset = 0; offset < expected.length;) {
      const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, expected.length - offset), offset);
      if (!bytesRead || !chunk.subarray(0, bytesRead).equals(expected.subarray(offset, offset + bytesRead))) return "outdated";
      offset += bytesRead;
    }
    const after = await stat(path, { bigint: true });
    if (!sameFileVersion(before, after)) throw new Error("Compiled output changed during comparison");
    return "current";
  } finally { await file.close(); }
}

async function outputTarget(path: string): Promise<string> {
  for (let depth = 0; depth < 40; depth++) {
    const parent = await realpath(dirname(path));
    const target = join(parent, basename(path));
    const info = await lstat(target).catch(absent);
    if (!info?.isSymbolicLink()) return target;
    path = resolve(parent, await readlink(target));
  }
  throw new Error("Too many links in compiled output path");
}

/** Publish a complete generation while leaving an existing file intact on a failed write or sync. */
export async function writeCompileOutput(path: string, content: string, verifyInput: () => Promise<void>, createOnly = false): Promise<void> {
  const target = await outputTarget(path);
  const prior = await lstat(target, { bigint: true }).catch(absent);
  if (createOnly && prior) throw new Error("Compiled output already exists");
  if (prior && !prior.isFile()) {
    await verifyInput();
    await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
    return;
  }
  if (prior) await access(target, constants.W_OK);
  const temporary = join(dirname(target), ".ec-compile-" + randomUUID() + ".tmp");
  const file = await open(temporary, "wx", 0o600);
  let renamed = false;
  try {
    try {
      await file.writeFile(content, "utf8");
      if (prior && process.getuid) {
        const staged = await file.stat({ bigint: true });
        if (prior.uid !== staged.uid || prior.gid !== staged.gid) await file.chown(Number(prior.uid), Number(prior.gid));
        await file.chmod(Number(prior.mode & 0o777n));
      }
      await file.sync();
    } finally { await file.close(); }
    for (let attempt = 0; ; attempt++) {
      const current = await lstat(target, { bigint: true }).catch(absent);
      await verifyInput();
      if (await outputTarget(path) !== target || !sameFileVersion(prior, current)) {
        throw new Error("Compiled output changed before publication");
      }
      if (!prior) {
        try { await link(temporary, target); return; }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "EEXIST") throw new Error("Compiled output already exists");
          if (!["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"].includes(code ?? "")) throw error;
        }
        const result = await renameWithoutReplacement(temporary, target);
        if (result === "occupied") throw new Error("Compiled output already exists");
        if (result === "unsupported") throw new Error("This filesystem cannot publish a new compiled file exclusively");
        renamed = true;
        return;
      }
      try { await rename(temporary, target); break; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const busy = code === "EBUSY" || (process.platform === "win32" && (code === "EACCES" || code === "EPERM"));
        if (!busy || attempt >= 6) throw error;
        await delay(10 * 2 ** attempt);
      }
    }
    renamed = true;
  } finally { if (!renamed) await unlink(temporary).catch(absent); }
}
