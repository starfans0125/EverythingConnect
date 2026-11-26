import { chmod, chown, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const emptyRequired = "Standalone output must be a new or empty directory";
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

async function inspectOutput(path: string) {
  const info = await lstat(path).catch(error => {
    if (code(error) !== "ENOENT") throw error;
    return undefined;
  });
  if (info?.isSymbolicLink()) throw new Error("Symbolic standalone output paths are not allowed");
  if (info && (!info.isDirectory() || (await readdir(path)).length)) throw new Error(emptyRequired);
  return info;
}

export async function prepareOutputDirectory(requested: string) {
  const absolute = resolve(requested);
  if (absolute === dirname(absolute)) throw new Error(emptyRequired);
  const parent = await realpath(dirname(absolute));
  const outDir = join(parent, basename(absolute));
  const original = await inspectOutput(outDir);

  async function checkDestination() {
    const current = await inspectOutput(outDir);
    if (current?.dev !== original?.dev || current?.ino !== original?.ino || current?.birthtimeMs !== original?.birthtimeMs) {
      throw new Error("Standalone output directory changed during export");
    }
    return current;
  }

  async function publish<T>(write: (stage: string) => Promise<T>): Promise<T> {
    const stage = await mkdtemp(join(parent, ".ec-toolkit-"));
    let published = false;
    try {
      const result = await write(stage);
      const current = await checkDestination();
      if (current && process.platform !== "win32") {
        const info = await lstat(stage);
        if (info.uid !== current.uid || info.gid !== current.gid) await chown(stage, current.uid, current.gid);
        await chmod(stage, current.mode & 0o7777);
      }
      try { await rename(stage, outDir); }
      catch (error) {
        // Windows may require the empty destination to be removed before a directory rename.
        if (!current || process.platform !== "win32" || !["EEXIST", "EPERM", "EACCES"].includes(code(error) ?? "")) throw error;
        await checkDestination();
        await rmdir(outDir);
        try { await rename(stage, outDir); }
        catch (publishError) {
          await mkdir(outDir, { mode: current.mode & 0o777 }).catch(restoreError => {
            if (code(restoreError) !== "EEXIST") throw new AggregateError([publishError, restoreError], "Could not restore empty output directory: " + outDir);
          });
          throw publishError;
        }
      }
      published = true;
      return result;
    } finally {
      if (!published) await rm(stage, { recursive: true, force: true });
    }
  }
  return { outDir, publish };
}
