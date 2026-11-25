import { constants, existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isMachOFile, isPeFile, runFile, type DriverExecutionContext } from "@everything-connect/drivers";

export type ArchiveKind = "zip" | "tar" | "pkg" | "dmg";

export interface UnpackArchiveOptions {
  maxFiles?: number;
  maxTotalBytes?: number;
  signal?: AbortSignal;
}

export interface UnpackedTargetsInventory {
  archiveKind: ArchiveKind;
  archivePath: string;
  outDir: string;
  extractedCount: number;
  apps: string[];
  asars: string[];
  specs: string[];
  scripts: string[];
  databases: string[];
  binaries: string[];
}

export function detectArchiveKind(filePath: string): ArchiveKind | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz") || lower.endsWith(".tar")) return "tar";
  if (lower.endsWith(".pkg")) return "pkg";
  if (lower.endsWith(".dmg")) return "dmg";
  return undefined;
}

function isSafeArchiveMemberPath(entryPath: string): boolean {
  if (!entryPath || entryPath.includes("\0") || entryPath.includes("\\")) return false;
  const trimmed = entryPath.replace(/^\.\//, "");
  if (!trimmed) return true;
  if (trimmed.startsWith("/") || trimmed.startsWith("~")) return false;
  const parts = trimmed.split("/").filter(Boolean);
  return parts.every(part => part !== "." && part !== "..");
}

function isContainedInRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

async function scrubExternalLinks(root: string): Promise<number> {
  let count = 0;
  const walk = async (dir: string, depth: number) => {
    if (depth > 16) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const info = await lstat(full).catch(() => undefined);
      if (!info) continue;
      if (info.isSymbolicLink()) {
        const target = await realpath(full).catch(() => undefined);
        if (!target || !isContainedInRoot(root, target)) {
          await rm(full, { force: true }).catch(() => undefined);
        }
        continue;
      }
      if (info.isDirectory()) {
        await walk(full, depth + 1);
      } else if (info.isFile()) {
        count++;
      }
    }
  };
  await walk(root, 0);
  return count;
}

async function scanInventory(
  archiveKind: ArchiveKind,
  archivePath: string,
  outDir: string,
  extractedCount: number,
): Promise<UnpackedTargetsInventory> {
  const apps: string[] = [];
  const asars: string[] = [];
  const specs: string[] = [];
  const scripts: string[] = [];
  const databases: string[] = [];
  const binaries: string[] = [];

  const visit = async (dir: string, depth: number) => {
    if (depth > 8) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.slice(0, 200)) {
      const full = join(dir, entry.name);
      const info = await lstat(full).catch(() => undefined);
      if (!info || info.isSymbolicLink()) continue;
      const lower = entry.name.toLowerCase();
      if (info.isDirectory() && (lower.endsWith(".app") || lower.endsWith(".utm"))) {
        apps.push(full);
        if (lower.endsWith(".app")) {
          // Also inspect Resources/*.asar inside .app without descending into Frameworks
          const resEntries = await readdir(join(full, "Contents", "Resources"), { withFileTypes: true }).catch(() => []);
          for (const re of resEntries) {
            if (re.isFile() && re.name.toLowerCase().endsWith(".asar")) {
              asars.push(join(full, "Contents", "Resources", re.name));
            }
          }
        }
        continue;
      }
      if (info.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        await visit(full, depth + 1);
        continue;
      }
      if (!info.isFile()) continue;
      const ext = extname(lower);
      if (ext === ".asar") asars.push(full);
      else if (/\.(?:graphql|gql|proto|har)$/i.test(lower) || /^(?:openapi|swagger|asyncapi|openrpc)\.(?:json|ya?ml)$/i.test(lower)) specs.push(full);
      else if (/\.(?:sqlite|sqlite3|db)$/i.test(lower)) databases.push(full);
      else if (/\.(?:sh|py|mjs|js|ps1|bat|cmd|applescript|jxa)$/i.test(lower)) scripts.push(full);
      else if (binaries.length < 8 && ext === ".exe" && await isPeFile(full)) {
        binaries.push(full);
      } else if (process.platform === "darwin" && binaries.length < 8 && (info.mode & constants.S_IXUSR) !== 0 && await isMachOFile(full)) {
        binaries.push(full);
      }
    }
  };
  await visit(outDir, 0);
  return { archiveKind, archivePath, outDir, extractedCount, apps, asars, specs, scripts, databases, binaries };
}

/**
 * Safely unpack `.zip`, `.tar.gz`/`.tgz`/`.tar`, `.pkg`, or `.dmg` archives in read-only / non-executing mode.
 * Blocks Zip-Slip (`..` / absolute paths), rejects symbolic/hard link escapes, and never runs installer scripts.
 */
export async function unpackArchiveSafely(
  rawArchivePath: string,
  rawOutDir: string,
  options: UnpackArchiveOptions = {},
): Promise<UnpackedTargetsInventory> {
  const maxFiles = options.maxFiles ?? 4000;
  const maxTotalBytes = options.maxTotalBytes ?? 256 * 1024 * 1024;
  const ctx: DriverExecutionContext = { signal: options.signal, timeoutMs: 45_000 };

  const resolvedArchive = resolve(rawArchivePath);
  const archiveInfo = await lstat(resolvedArchive);
  if (archiveInfo.isSymbolicLink() || !archiveInfo.isFile()) {
    throw new Error("Symbolic or non-regular archive paths are not allowed");
  }
  const actualArchive = await realpath(resolvedArchive);
  if (archiveInfo.size > maxTotalBytes) throw new Error(`Archive exceeds size limit (${maxTotalBytes} bytes)`);

  const kind = detectArchiveKind(actualArchive);
  if (!kind) throw new Error("Unsupported archive extension: " + basename(actualArchive));

  const resolvedOut = resolve(rawOutDir);
  const existingOut = await lstat(resolvedOut).catch(err => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  });
  if (existingOut?.isSymbolicLink()) throw new Error("Symbolic unpack output directory is not allowed");
  await mkdir(resolvedOut, { recursive: true, mode: 0o700 });
  const canonicalOut = await realpath(resolvedOut);

  const resolveTarBinary = () => {
    if (process.platform === "win32") {
      const sysTar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
      return existsSync(sysTar) ? sysTar : "tar.exe";
    }
    return existsSync("/usr/bin/tar") ? "/usr/bin/tar" : "tar";
  };

  if (kind === "zip") {
    if (process.platform !== "win32" && existsSync("/usr/bin/zipinfo") && existsSync("/usr/bin/unzip")) {
      const listing = await runFile("/usr/bin/zipinfo", ["-1", actualArchive], ctx);
      if (!listing.ok) throw new Error("Failed to inspect ZIP header: " + (listing.error ?? "invalid zip"));
      const members = (listing.rawText ?? "").split(/\r?\n/).filter(Boolean);
      if (members.length > maxFiles) throw new Error(`ZIP archive exceeds file count limit (${maxFiles})`);
      for (const m of members) {
        if (!isSafeArchiveMemberPath(m)) throw new Error(`Unsafe ZIP member path rejected: ${m}`);
      }
      const detailListing = await runFile("/usr/bin/zipinfo", ["-l", actualArchive], ctx);
      if (detailListing.ok && detailListing.rawText) {
        for (const line of detailListing.rawText.split(/\r?\n/)) {
          if (/^l[rwx-]{9}\b/.test(line.trim())) {
            throw new Error("ZIP archive containing symbolic links is rejected for safety");
          }
        }
      }
      const extract = await runFile("/usr/bin/unzip", ["-q", "-o", actualArchive, "-d", canonicalOut], ctx);
      if (!extract.ok) throw new Error("ZIP extraction failed: " + (extract.error ?? "unknown error"));
      const count = await scrubExternalLinks(canonicalOut);
      return scanInventory("zip", actualArchive, canonicalOut, count);
    }
    // Cross-platform bsdtar path (built into Windows 10/11 System32\tar.exe and Linux)
    const tarBin = resolveTarBinary();
    const listVerbose = await runFile(tarBin, ["-tvf", actualArchive], ctx);
    if (!listVerbose.ok) throw new Error("Failed to inspect ZIP header: " + (listVerbose.error ?? "invalid zip"));
    const lines = (listVerbose.rawText ?? "").split(/\r?\n/).filter(Boolean);
    if (lines.length > maxFiles) throw new Error(`ZIP archive exceeds file count limit (${maxFiles})`);
    for (const line of lines) {
      if (/^[lhcbps]/.test(line.trim())) {
        throw new Error("ZIP archive containing symbolic links is rejected for safety");
      }
    }
    const listNames = await runFile(tarBin, ["-tf", actualArchive], ctx);
    if (!listNames.ok) throw new Error("Failed to read ZIP member names");
    for (const m of (listNames.rawText ?? "").split(/\r?\n/).filter(Boolean)) {
      if (!isSafeArchiveMemberPath(m.replaceAll("\\", "/"))) throw new Error(`Unsafe ZIP member path rejected: ${m}`);
    }
    const extract = await runFile(tarBin, ["-xf", actualArchive, "-C", canonicalOut], ctx);
    if (!extract.ok) throw new Error("ZIP extraction failed: " + (extract.error ?? "unknown error"));
    const count = await scrubExternalLinks(canonicalOut);
    return scanInventory("zip", actualArchive, canonicalOut, count);
  }

  if (kind === "tar") {
    const tarBin = resolveTarBinary();
    const listVerbose = await runFile(tarBin, ["-tvf", actualArchive], ctx);
    if (!listVerbose.ok) throw new Error("Failed to inspect TAR archive: " + (listVerbose.error ?? "invalid tar"));
    const lines = (listVerbose.rawText ?? "").split(/\r?\n/).filter(Boolean);
    if (lines.length > maxFiles) throw new Error(`TAR archive exceeds file count limit (${maxFiles})`);
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^[lhcbps]/.test(trimmed)) {
        throw new Error("TAR archive contains symbolic/hard links or special device nodes; rejected");
      }
    }
    const listNames = await runFile(tarBin, ["-tf", actualArchive], ctx);
    if (!listNames.ok) throw new Error("Failed to read TAR member names");
    for (const name of (listNames.rawText ?? "").split(/\r?\n/).filter(Boolean)) {
      if (!isSafeArchiveMemberPath(name.replaceAll("\\", "/"))) throw new Error(`Unsafe TAR member path rejected: ${name}`);
    }
    const extractArgs = process.platform === "win32"
      ? ["-xf", actualArchive, "-C", canonicalOut]
      : ["-xf", actualArchive, "-C", canonicalOut, "--no-same-owner", "--no-same-permissions"];
    const extract = await runFile(tarBin, extractArgs, ctx);
    if (!extract.ok) throw new Error("TAR extraction failed: " + (extract.error ?? "unknown error"));
    const count = await scrubExternalLinks(canonicalOut);
    return scanInventory("tar", actualArchive, canonicalOut, count);
  }

  if (kind === "pkg") {
    if (process.platform !== "darwin") throw new Error(".pkg inspection requires macOS");
    // pkgutil --expand requires a non-existent destination directory and NEVER executes preinstall/postinstall scripts.
    const expandedDir = join(canonicalOut, "pkg-expanded");
    await rm(expandedDir, { recursive: true, force: true });
    const expand = await runFile("/usr/sbin/pkgutil", ["--expand", actualArchive, expandedDir], ctx);
    if (!expand.ok) throw new Error("Failed to expand .pkg archive: " + (expand.error ?? "invalid pkg"));

    // Extract regular files from any inner Payload cpio/tar safely without executing scripts
    const entries = await readdir(expandedDir, { withFileTypes: true }).catch(() => []);
    const payloadCandidates = [
      join(expandedDir, "Payload"),
      ...entries.filter(e => e.isDirectory() && e.name.endsWith(".pkg")).map(e => join(expandedDir, e.name, "Payload")),
    ];
    const payloadOut = join(canonicalOut, "payload");
    await mkdir(payloadOut, { recursive: true, mode: 0o700 });
    for (const payloadFile of payloadCandidates) {
      if (!(await stat(payloadFile).catch(() => undefined))?.isFile()) continue;
      const checkPayload = await runFile("/usr/bin/tar", ["-tvf", payloadFile], ctx);
      if (!checkPayload.ok) continue;
      const lines = (checkPayload.rawText ?? "").split(/\r?\n/).filter(Boolean);
      if (lines.length > maxFiles) continue;
      const unsafe = lines.some(l => {
        const parts = l.trim().split(/\s+/);
        const p = parts.at(-1) ?? "";
        return !isSafeArchiveMemberPath(p);
      });
      if (unsafe) throw new Error("Unsafe path inside .pkg Payload");
      await runFile("/usr/bin/tar", ["-xf", payloadFile, "-C", payloadOut, "--no-same-owner", "--no-same-permissions"], ctx);
    }
    const count = await scrubExternalLinks(canonicalOut);
    return scanInventory("pkg", actualArchive, canonicalOut, count);
  }

  // kind === "dmg"
  if (process.platform !== "darwin") throw new Error(".dmg read-only mounting requires macOS");
  const mountRoot = await mkdtemp(join(tmpdir(), "ec-dmg-"));
  let mountedPoint: string | undefined;
  try {
    const attach = await runFile("/usr/bin/hdiutil", [
      "attach", "-readonly", "-nobrowse", "-noautoopen", "-noverify", "-mountrandom", mountRoot, actualArchive,
    ], ctx);
    if (!attach.ok) throw new Error("Failed to mount .dmg read-only: " + (attach.error ?? "hdiutil failed"));
    const mountEntries = await readdir(mountRoot, { withFileTypes: true });
    const mountDir = mountEntries.find(e => e.isDirectory());
    if (!mountDir) throw new Error("No mounted volume found after hdiutil attach");
    mountedPoint = join(mountRoot, mountDir.name);

    const volEntries = await readdir(mountedPoint, { withFileTypes: true });
    for (const entry of volEntries.slice(0, 32)) {
      // Skip common "/Applications" drop-target symlinks inside DMGs!
      const src = join(mountedPoint, entry.name);
      const info = await lstat(src).catch(() => undefined);
      if (!info || info.isSymbolicLink()) continue;
      if (info.isDirectory() && entry.name.toLowerCase().endsWith(".app")) {
        await cp(src, join(canonicalOut, entry.name), { recursive: true, verbatimSymlinks: true });
      } else if (info.isFile() && /\.(?:asar|json|ya?ml|graphql|proto|sqlite|db|plist|sh|py)$/i.test(entry.name)) {
        await cp(src, join(canonicalOut, entry.name));
      }
    }
    const count = await scrubExternalLinks(canonicalOut);
    return scanInventory("dmg", actualArchive, canonicalOut, count);
  } finally {
    if (mountedPoint) {
      await runFile("/usr/bin/hdiutil", ["detach", mountedPoint, "-force"], { timeoutMs: 10_000 }).catch(() => undefined);
    }
    await rm(mountRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}
