import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ensureStateDirectory, hasCode } from "./registry.js";

const discoverySchema = z.strictObject({
  pid: z.number().int().positive(),
  token: z.string().regex(/^[a-f0-9]{64}$/),
  port: z.number().int().min(1).max(65535).optional(),
  socket: z.boolean().optional(),
});
export type DiscoveryRecord = z.infer<typeof discoverySchema>;
export const newToken = () => randomBytes(32).toString("hex");
export const socketPath = (stateDir: string) => join(stateDir, "daemon.sock");
const recordPath = (stateDir: string) => join(stateDir, "daemon.json");

export async function readDiscovery(stateDir: string): Promise<DiscoveryRecord | undefined> {
  const handle = await open(recordPath(stateDir), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 4096 || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      throw new Error("Unsafe daemon discovery file in " + stateDir);
    }
    return discoverySchema.parse(JSON.parse(await handle.readFile("utf8")));
  } finally { await handle.close(); }
}

export function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (hasCode(error, "ESRCH")) return false;
    if (hasCode(error, "EPERM")) return true;
    throw error;
  }
}

export async function claimDiscovery(stateDir: string): Promise<{
  token: string; publish(port: number, socket: boolean): Promise<void>; close(): Promise<void>;
}> {
  await ensureStateDirectory(stateDir);
  const token = newToken(), record = { pid: process.pid, token }, path = recordPath(stateDir);
  const temporary = join(stateDir, ".daemon-" + newToken());
  const write = (value: DiscoveryRecord) => writeFile(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
  const clean = (file: string) => unlink(file).catch(error => { if (!hasCode(error, "ENOENT")) throw error; });
  await write(record);
  try {
    for (;;) {
      try { await link(temporary, path); break; }
      catch (error) {
        if (process.platform === "win32" && hasCode(error, "EPERM", "ENOTSUP", "EXDEV")) {
          try { await writeFile(path, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 }); break; }
          catch (wxErr) { if (!hasCode(wxErr, "EEXIST")) throw wxErr; }
        } else if (!hasCode(error, "EEXIST")) {
          throw error;
        }
      }
      const before = await lstat(path).catch(error => {
        if (hasCode(error, "ENOENT")) return undefined;
        throw error;
      });
      if (!before) continue;
      const previous = await readDiscovery(stateDir);
      if (!previous) continue;
      if (processExists(previous.pid)) throw new Error("A daemon already owns this state directory (pid " + previous.pid + ")");
      const current = await lstat(path).catch(error => {
        if (hasCode(error, "ENOENT")) return undefined;
        throw error;
      });
      if (current?.ino === before.ino && current.dev === before.dev) await clean(path);
    }
  } finally { await clean(temporary); }

  return {
    token,
    async publish(port, socket) {
      try {
        await write({ ...record, port, socket });
        try {
          await rename(temporary, path);
        } catch (err) {
          if (process.platform === "win32" && hasCode(err, "EPERM", "EACCES")) {
            await writeFile(path, JSON.stringify({ ...record, port, socket }) + "\n", { mode: 0o600 });
          } else {
            throw err;
          }
        }
      } finally { await clean(temporary); }
    },
    async close() {
      if ((await readDiscovery(stateDir))?.token === token) await clean(path);
    },
  };
}
