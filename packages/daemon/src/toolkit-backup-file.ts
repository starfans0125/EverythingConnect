import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, realpath, unlink, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { renameWithoutReplacement } from "@everything-connect/codegen";
import { DaemonRequestError } from "./request-error.js";
import { backupRevision, checkBackupRows, parseBackupHeader, type InstallationMembershipBackup, type MembershipBackupHeader } from "./toolkit-membership-backup.js";

const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const blockSize = 64 * 1024;
const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const sameRevision = (a: BigIntStats, b: BigIntStats) => sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const linkUnavailable = (error: unknown) => ["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"].includes(code(error) ?? "");
const invalidFile = () => new DaemonRequestError(422, "Invalid or incomplete installation membership backup file");

export interface MembershipBackupFileResult {
  installationId: string; rootId: string; backupRevision: string; packageCount: number; bytes: number; sha256: string; filePath: string; alreadyPresent: boolean;
}

async function withRegularFile<T>(path: string, read: (file: FileHandle, size: bigint) => Promise<T>): Promise<T> {
  const outside = await lstat(path, { bigint: true });
  if (!outside.isFile()) throw invalidFile();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const start = await file.stat({ bigint: true });
    if (!start.isFile() || !sameRevision(start, outside)) throw invalidFile();
    const result = await read(file, start.size);
    if (!sameRevision(start, await file.stat({ bigint: true })) || !sameRevision(start, await lstat(path, { bigint: true }))) throw invalidFile();
    return result;
  } finally { await file.close(); }
}

/** The last line commits the complete logical document. Partial files are never valid repair evidence. */
export async function readMembershipBackupFile(path: string, expected: MembershipBackupHeader, signal?: AbortSignal): Promise<InstallationMembershipBackup> {
  signal?.throwIfAborted();
  try {
    return await withRegularFile(resolve(path), async file => {
      const buffer = Buffer.allocUnsafe(blockSize), decoder = new TextDecoder("utf-8", { fatal: true });
      let header: MembershipBackupHeader | undefined, check: ReturnType<typeof checkBackupRows> | undefined;
      let carry = "", complete = false;
      const members: InstallationMembershipBackup["members"] = [], expectedRevision = backupRevision(expected);
      function line(text: string) {
        if (complete || !text || text.length > blockSize) throw invalidFile();
        const value: unknown = JSON.parse(text);
        if (!header) {
          header = parseBackupHeader(value);
          if (backupRevision(header) !== expectedRevision) throw new DaemonRequestError(409, "Membership backup does not match this installation and its recorded ownership");
          check = checkBackupRows(header);
        } else if (members.length < header.packageCount) members.push(check!.add(value));
        else {
          if (!value || typeof value !== "object" || Object.keys(value).length !== 1 || !("backupRevision" in value) || value.backupRevision !== check!.finish()) throw invalidFile();
          complete = true;
        }
      }
      for (;;) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        const text = carry + decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
        let from = 0;
        for (let next = text.indexOf("\n"); next >= 0; next = text.indexOf("\n", from)) { line(text.slice(from, next)); from = next + 1; }
        carry = text.slice(from);
        if (carry.length > blockSize) throw invalidFile();
      }
      carry += decoder.decode();
      if (carry) line(carry);
      if (!header || !complete) throw invalidFile();
      return { header, members, backupRevision: expectedRevision };
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DaemonRequestError) throw error;
    throw invalidFile();
  }
}

async function encodeBackup(backup: InstallationMembershipBackup, file?: FileHandle, signal?: AbortSignal) {
  const hash = createHash("sha256");
  let buffer = JSON.stringify(backup.header) + "\n", bytes = 0;
  async function flush() {
    signal?.throwIfAborted();
    const chunk = Buffer.from(buffer, "utf8"); buffer = ""; hash.update(chunk); bytes += chunk.length;
    if (file) await file.writeFile(chunk); else await yieldToLoop();
  }
  for (const row of backup.members) {
    buffer += JSON.stringify(row) + "\n";
    if (buffer.length >= blockSize) await flush();
  }
  buffer += JSON.stringify({ backupRevision: backup.backupRevision }) + "\n";
  await flush(); await file?.sync();
  return { bytes, sha256: hash.digest("hex") };
}

async function targetState(path: string, bytes: number, sha256: string, signal?: AbortSignal): Promise<"identical" | "occupied" | "absent"> {
  try {
    const equal = await withRegularFile(path, async (file, size) => {
      if (size !== BigInt(bytes)) return false;
      const buffer = Buffer.allocUnsafe(blockSize), hash = createHash("sha256");
      for (;;) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        hash.update(buffer.subarray(0, bytesRead));
      }
      return hash.digest("hex") === sha256;
    });
    return equal ? "identical" : "occupied";
  } catch (error) {
    signal?.throwIfAborted();
    if (code(error) === "ENOENT") return "absent";
    if (error instanceof DaemonRequestError || ["ELOOP", "EACCES", "EPERM"].includes(code(error) ?? "")) return "occupied";
    throw error;
  }
}

async function syncDirectory(path: string) {
  if (process.platform === "win32") return;
  const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await file.sync(); }
  catch (error) { if (!["EINVAL", "ENOTSUP", "EOPNOTSUPP"].includes(code(error) ?? "")) throw error; }
  finally { await file.close(); }
}

/** The caller selects a directory. Existing different files get a different neighbor, including interrupted portable copies. */
export async function publishMembershipBackup(backup: InstallationMembershipBackup, outDir: string, signal?: AbortSignal): Promise<MembershipBackupFileResult> {
  signal?.throwIfAborted();
  const requested = resolve(outDir);
  await mkdir(requested, { recursive: true, mode: 0o700 });
  const dir = await realpath(requested), directory = await lstat(dir, { bigint: true });
  const { bytes, sha256 } = await encodeBackup(backup, undefined, signal);
  const stage = join(dir, ".ec-membership-" + randomUUID() + ".tmp");
  let staged: BigIntStats | undefined, hardLinked = false;
  async function checkDirectory() {
    if (await realpath(requested) !== dir || !sameFile(directory, await lstat(dir, { bigint: true }))) throw new DaemonRequestError(409, "Backup destination directory changed");
  }
  try {
    const { installationId, rootId, packageCount } = backup.header, revision = backup.backupRevision;
    const base = "membership-" + installationId + "-" + revision.slice(0, 12);
    for (let suffix = 0; ; ) {
      signal?.throwIfAborted(); await checkDirectory();
      const filePath = join(dir, base + (suffix ? "-" + suffix : "") + ".jsonl");
      const result = { installationId, rootId, packageCount, backupRevision: revision, filePath, bytes, sha256 };
      const state = await targetState(filePath, bytes, sha256, signal);
      if (state === "identical") { await checkDirectory(); return { ...result, alreadyPresent: true }; }
      if (state === "occupied") { suffix++; continue; }
      if (!staged) {
        const file = await open(stage, "wx", 0o600);
        try { await encodeBackup(backup, file, signal); }
        finally {
          try { staged = await file.stat({ bigint: true }); } finally { await file.close(); }
        }
      }
      await checkDirectory();
      if (!sameRevision(staged, await lstat(stage, { bigint: true }))) throw new DaemonRequestError(409, "Staged membership backup changed");
      const moved = await renameWithoutReplacement(stage, filePath, signal);
      if (moved === "occupied") continue;
      if (moved === "published") staged = undefined;
      else {
        try { await link(stage, filePath); hardLinked = true; }
        catch (error) {
          if (code(error) === "EEXIST") continue;
          if (!linkUnavailable(error)) throw error;
          let copy: FileHandle;
          try { copy = await open(filePath, "wx", 0o600); }
          catch (occupied) {
            if (code(occupied) !== "EEXIST") throw occupied;
            continue;
          }
          try { await encodeBackup(backup, copy, signal); } finally { await copy.close(); }
        }
      }
      await checkDirectory();
      if (await targetState(filePath, bytes, sha256) !== "identical") throw new DaemonRequestError(409, "Published membership backup changed before verification");
      await syncDirectory(dir);
      return { ...result, alreadyPresent: false };
    }
  } finally {
    if (staged) {
      const current = await lstat(stage, { bigint: true }).catch(error => { if (code(error) !== "ENOENT") throw error; });
      if (current && (sameRevision(staged, current) || (hardLinked && sameFile(staged, current) && await targetState(stage, bytes, sha256) === "identical"))) await unlink(stage);
    }
  }
}
