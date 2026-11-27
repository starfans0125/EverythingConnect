import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, rename, unlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { parseJsonDocument } from "@everything-connect/ir";
import { z } from "zod";
import { lockDiscovery } from "./discovery-lock.js";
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
  const path = recordPath(stateDir);
  for (let attempt = 0; attempt < 3; attempt++) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (!hasCode(error, "ENOENT")) throw error;
    });
    if (!handle) return undefined;
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile() || info.size > 4096n || (process.getuid && (info.uid !== BigInt(process.getuid()) || (info.mode & 0o077n)))) {
        throw new Error("Unsafe daemon discovery file in " + stateDir);
      }
      const bytes = Buffer.allocUnsafe(Number(info.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const named = await lstat(path, { bigint: true }).catch(error => { if (!hasCode(error, "ENOENT")) throw error; });
      if (!named || offset !== bytes.length || info.dev !== named.dev || info.ino !== named.ino ||
          info.ctimeNs !== named.ctimeNs || info.mtimeNs !== named.mtimeNs || info.size !== named.size) continue;
      try { return discoverySchema.parse(parseJsonDocument(bytes)); }
      catch { throw new Error("Invalid daemon discovery record in " + stateDir); }
    } finally { await handle.close(); }
  }
  throw new Error("Daemon discovery changed during reading; retry the operation");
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
  token: string; publish(port: number, socket: boolean, signal?: AbortSignal): Promise<void>; close(): Promise<void>;
}> {
  await ensureStateDirectory(stateDir);
  const lock = lockDiscovery(stateDir);
  try {
    const record = await claimRecord(lock.directory);
    let closing: Promise<void> | undefined;
    return {
      token: record.token,
      async publish(port, socket, signal) {
        if (closing) throw new Error("Daemon ownership has been released");
        lock.verify();
        await record.publish(port, socket, signal);
      },
      close() {
        return closing ??= (async () => {
          try { await record.close(); } finally { lock.close(); }
        })();
      },
    };
  } catch (error) { lock.close(); throw error; }
}

async function claimRecord(stateDir: string) {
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
    async publish(port: number, socket: boolean, signal?: AbortSignal) {
      try {
        await write({ ...record, port, socket });
        for (let attempt = 0; ; attempt++) {
          signal?.throwIfAborted();
          if ((await readDiscovery(stateDir))?.token !== token) throw new Error("Daemon discovery ownership changed before publication");
          signal?.throwIfAborted();
          try { await rename(temporary, path); return; }
          catch (error) {
            if (attempt >= 6 || !hasCode(error, "EBUSY", "EPERM", "EACCES")) throw error;
            await delay(10 * 2 ** attempt, undefined, { signal });
          }
        }
      } finally { await clean(temporary); }
    },
    async close() {
      if ((await readDiscovery(stateDir))?.token === token) await clean(path);
    },
  };
}
