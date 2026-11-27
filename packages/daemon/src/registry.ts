import { notifyObservers } from "./notifications.js";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants, existsSync, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { untilAborted } from "@everything-connect/drivers";
import { decodeDocumentBytes, errorMessage, parseConnectPackage, sha256Hex, validateConnectPackage, validatePackageCatalog, type ConnectPackage } from "@everything-connect/ir";
import { ZodError } from "zod";
import { applyImportWrites, hasImportSchema, importedCatalogRevision, importStoreName, importStoreStamp, readImportSnapshot, retryRegistryBusy, transactionRevision, visitImportedPackages, writeImportedPackages, writeImportTransaction, type ImportTransactionOptions, type ImportWrite } from "./registry-imports.js";
import { activeInstallation, installationIdPattern, installationPage, installationSummaries, installationSummary, membershipHeader, parseInstallationPage,
  recordInstallation, recordRemoval, removalState, withdrawalHeader, type InstallationPage, type InstallationPageQuery, type InstallationSource, type ToolkitInstallation } from "./toolkit-installations.js";
import { classifyRemoval, removalDigest, type ToolkitRemoval } from "./toolkit-removal.js";
import { classifyUpgrade, saveUpgrade, storedUpgrade, upgradeDigest, type ToolkitUpgrade } from "./toolkit-upgrade.js";
import { matchesRollback, rollbackHistory, rollbackPointInfo, rollbackTarget, type RollbackTarget, type ToolkitRollback, type ToolkitRollbackPoint } from "./toolkit-rollback.js";
import { checkpointBytes, retainPrevious, retainedDefinitions } from "./toolkit-checkpoint.js";
import { inspectMembership, repairMembership, replayMembershipRepair, type InstallationVerification } from "./toolkit-repair.js";
import { readRepairReceipt, type InstallationRepairReceipt } from "./toolkit-repair-log.js";
import type { MembershipSource } from "./toolkit-repair-source.js";
import { backupHeader, captureMembershipBackup, prepareMembershipBackup, type InstallationMembershipBackup } from "./toolkit-membership-backup.js";
import { publishMembershipBackup, readMembershipBackupFile, type MembershipBackupFileResult } from "./toolkit-backup-file.js";
import { isPackageId } from "./package-id.js";
export { isPackageId } from "./package-id.js";
import { MembershipRowsDigest, scanMembershipRows } from "./toolkit-membership-digest.js";
import { sqliteBusy } from "./receipt-store.js";
import { DaemonRequestError } from "./request-error.js";
export { DaemonRequestError } from "./request-error.js";

const require = createRequire(import.meta.url);

export interface StateOptions { stateDir?: string; workspaceDir?: string }
export type ProtocolExposure = Partial<ConnectPackage["exposedProtocols"]>;
export interface RegisterOptions {
  createOnly?: boolean;
  replace?: boolean;
  /** Local publication boundary for resources referenced by the package. */
  beforePublish?: () => void;
}
export interface UpdateOptions { expectedRevision?: string }
export interface BatchRegisterOptions { preview?: boolean; expectedCatalogRevision?: string; signal?: AbortSignal; source?: InstallationSource }
export interface InstallationChangeOptions { apply?: boolean; expectedPlanRevision?: string; signal?: AbortSignal }
export interface InstallationVerificationOptions {
  repair?: boolean; expectedPlanRevision?: string; signal?: AbortSignal;
  original?: { source: InstallationSource; packages: readonly unknown[] };
  backup?: unknown; backupFile?: string;
}
export interface UpgradeOptions extends InstallationChangeOptions { keepPrevious?: boolean }
export interface RollbackOptions extends UpgradeOptions { expectedToolkitRevision?: string }
export interface BatchRegistration { applied: boolean; beforeRevision: string; revision: string; added: string[]; reused: string[]; installationId?: string }
export const packageRevision = (pkg: ConnectPackage): string => sha256Hex(JSON.stringify(pkg));
function encodeRecord(pkg: ConnectPackage): string {
  const data = JSON.stringify(pkg);
  if (Buffer.byteLength(data) + 1 > 8 * 1024 * 1024) throw new DaemonRequestError(413, "Package exceeds 8 MiB");
  return data;
}
export type CatalogSyncResult =
  | { mode: "full"; revision: string; packages: ConnectPackage[] }
  | { mode: "delta"; baseRevision: string; revision: string; packages: ConnectPackage[]; removed: string[] }
  | { mode: "unchanged"; revision: string };
const hashCatalog = (pairs: [string, string][]) => sha256Hex(JSON.stringify(pairs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
export const catalogRevision = (packages: readonly ConnectPackage[]) => hashCatalog(packages.map(pkg => [pkg.id, packageRevision(pkg)]));
export type RegistryChange = { action: "registered" | "updated" | "removed"; packageId: string; package?: ConnectPackage };
export interface QuarantinedPackage {
  filename: string;
  reason: string;
  quarantinedAt: string;
}
interface RegistryEvents { change: [RegistryChange, invalidateApprovals?: boolean]; catalogChanged: [deferOwnApprovalsFor?: string]; observation: [RegistryObservation] }
export interface RegistryObservation {
  state: "ready" | "unavailable" | "unloaded";
  snapshotAt?: string;
  notificationIssue?: { event: keyof RegistryEvents; count: number; lastAt: string };
}
export interface RegistryOptions extends StateOptions {
  validateSnapshot?: (packages: readonly ConnectPackage[]) => void;
}

export function hasCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && "code" in error && codes.includes(String(error.code));
}

export function resolveStateDir(options: StateOptions = {}): string {
  const explicit = options.stateDir ?? process.env.ECONNECT_HOME;
  if (explicit) return resolve(explicit);
  if (options.workspaceDir) return resolve(options.workspaceDir, ".econnect");
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    if ([".econnect", ".git", "pnpm-workspace.yaml"].some(name => existsSync(join(dir, name)))) return join(dir, ".econnect");
    if (dirname(dir) === dir) return join(homedir(), ".econnect");
  }
}

export async function ensureStateDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await checkStateDirectory(dir);
}

async function checkStateDirectory(dir: string, optional = false) {
  const entry = await lstat(dir, { bigint: true }).catch(error => {
    if (optional && hasCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (!entry) return;
  if (!entry.isDirectory() || (process.getuid && (entry.uid !== BigInt(process.getuid()) || (entry.mode & 0o022n)))) {
    throw new Error("State directory must be owned by the current user and not writable by others: " + dir);
  }
  return entry;
}

const fileStamp = (info: BigIntStats) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

interface CatalogFile { name: string; info: BigIntStats; stamp: string; digest?: string }
interface CatalogInventory { stamp: string; flatStamp: string; files: CatalogFile[]; importStamp?: string; importRevision?: string }
type ParsedFile = { stamp: string; digest?: string; imported?: true } & ({ pkg: ConnectPackage } | { reason: string });
interface CatalogSnapshot { parsed: Map<string, ParsedFile>; packages: Map<string, ConnectPackage>; quarantined: Map<string, QuarantinedPackage> }
class CatalogChangedDuringRead extends Error {}

const readablePackage = (info: BigIntStats) => info.isFile() && info.size <= 8n * 1024n * 1024n;

async function readPackageBytes(path: string, entry: CatalogFile, signal?: AbortSignal): Promise<Buffer> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (fileStamp(await file.stat({ bigint: true })) !== entry.stamp) throw new CatalogChangedDuringRead();
      const bytes = Buffer.allocUnsafe(Number(entry.info.size));
      for (let offset = 0; offset < bytes.length;) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(bytes, offset, Math.min(bytes.length - offset, 256 * 1024), offset);
        if (!bytesRead) throw new CatalogChangedDuringRead();
        offset += bytesRead;
      }
      if (fileStamp(await file.stat({ bigint: true })) !== entry.stamp) throw new CatalogChangedDuringRead();
      return bytes;
    } finally { await file.close(); }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof CatalogChangedDuringRead || hasCode(error, "ENOENT", "ENOTDIR", "ELOOP", "ESTALE")) throw new CatalogChangedDuringRead();
    throw new DaemonRequestError(503, "Cannot read registered file " + entry.name + ": " + errorMessage(error));
  }
}

export function assertPackageId(id: string): void {
  if (!isPackageId(id)) throw new DaemonRequestError(400, "Invalid package ID");
}

function validateRevision(expected?: string): void {
  if (expected !== undefined && (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected))) {
    throw new DaemonRequestError(400, "Expected a SHA-256 package revision");
  }
}

function atRevision(id: string, current: ConnectPackage | undefined, expected?: string): ConnectPackage | undefined {
  if (expected !== undefined) {
    if (!current) throw new DaemonRequestError(412, "Package was removed since it was opened: " + id);
    if (packageRevision(current) !== expected) throw new DaemonRequestError(412, "Package changed since it was opened: " + id);
  }
  return current;
}

export function checkPackage(value: unknown): ConnectPackage {
  try {
    const pkg = typeof value === "string" ? parseConnectPackage(value) : validateConnectPackage(value);
    assertPackageId(pkg.id);
    return pkg;
  } catch (error) {
    const message = error instanceof ZodError ? error.issues.map(issue =>
      (issue.path.length ? issue.path.join(".") + ": " : "") + issue.message).join("\n") : errorMessage(error);
    throw new DaemonRequestError(400, message);
  }
}

function checkBatchIdentity(incoming: readonly { id: string }[], toolkit?: InstallationSource): void {
  if (!incoming.length || new Set(incoming.map(pkg => pkg.id.toLowerCase())).size !== incoming.length) {
    throw new DaemonRequestError(400, "Expected a nonempty batch with distinct package IDs");
  }
  if (toolkit && (!/^[a-f0-9]{64}$/.test(toolkit.toolkitRevision) || !incoming.some(pkg => pkg.id === toolkit.rootId))) {
    throw new DaemonRequestError(400, "Invalid toolkit identity for this package group");
  }
}

function checkBatch(values: readonly unknown[], toolkit?: InstallationSource): ConnectPackage[] {
  const incoming = values.map(checkPackage);
  checkBatchIdentity(incoming, toolkit);
  return incoming;
}

async function acquireCatalogWriter(stateDir: string, signal?: AbortSignal) {
  const path = join(stateDir, "registry-lock.sqlite");
  const info = await lstat(path).catch(error => { if (!hasCode(error, "ENOENT")) throw error; });
  if (info && (!info.isFile() || info.nlink !== 1 || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022))))) {
    throw new Error("Expected a regular registry lock file owned by the current user: " + path);
  }
  // SQLite releases the reservation on process exit. This file holds no package data.
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  signal?.throwIfAborted();
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    await retryRegistryBusy(() => db.exec("BEGIN IMMEDIATE"), signal);
    return db;
  } catch (error) {
    db.close();
    if (sqliteBusy(error)) throw new DaemonRequestError(503, "Registry writer is busy; retry the change");
    throw error;
  }
}

export class PackageRegistry extends EventEmitter<RegistryEvents> {
  readonly stateDir: string;
  readonly packagesDir: string;
  private packages = new Map<string, ConnectPackage>();
  private quarantined = new Map<string, QuarantinedPackage>();
  private parsedFiles = new Map<string, ParsedFile>();
  private readonly packageHashes = new WeakMap<ConnectPackage, string>();
  private readonly catalogHashes = new WeakMap<Map<string, ConnectPackage>, string>();
  private readonly history: { from: string; entries: { id: string; previous?: string }[] }[] = [];
  private historyIds = 0;
  private queue = Promise.resolve();
  private pendingRead?: { request: { force: boolean }; result: Promise<Map<string, ConnectPackage>> };
  private loaded = false;
  private failedObservation = false;
  private snapshotAt?: string;
  private notificationIssue?: RegistryObservation["notificationIssue"];
  private version = 0;
  private lastStamp?: string;
  private lastFlatStamp?: string;
  private lastImportStamp?: string;
  private verifiedImportStamp?: string;
  private observedImportRevision = "empty";

  get catalogVersion(): number { return this.version; }
  get needsRefresh(): boolean { return this.failedObservation; }
  get observation(): RegistryObservation {
    return { state: this.failedObservation ? "unavailable" : this.loaded ? "ready" : "unloaded", snapshotAt: this.snapshotAt,
      ...(this.notificationIssue && { notificationIssue: { ...this.notificationIssue } }) };
  }

  private notify<K extends keyof RegistryEvents>(name: K, args: () => RegistryEvents[K]): void {
    notifyObservers(this.rawListeners(name), this, args, () => {
      this.notificationIssue = { event: name, count: (this.notificationIssue?.count ?? 0) + 1, lastAt: new Date().toISOString() };
    });
  }

  private unavailable(): void {
    if (this.failedObservation) return;
    this.failedObservation = true;
    this.notify("observation", () => [this.observation]);
  }

  private hashPackage(pkg: ConnectPackage): string {
    let hash = this.packageHashes.get(pkg);
    if (hash === undefined) { hash = packageRevision(pkg); this.packageHashes.set(pkg, hash); }
    return hash;
  }

  private importRecord(action: "insert" | "update", pkg: ConnectPackage): ImportWrite {
    const data = encodeRecord(pkg);
    const digest = this.packageHashes.get(pkg) ?? sha256Hex(data);
    this.packageHashes.set(pkg, digest);
    return { action, id: pkg.id, data, digest };
  }

  private hashSnapshot(snapshot: Map<string, ConnectPackage>): string {
    let hash = this.catalogHashes.get(snapshot);
    if (hash === undefined) {
      hash = hashCatalog([...snapshot].map(([id, pkg]) => [id, this.hashPackage(pkg)]));
      this.catalogHashes.set(snapshot, hash);
    }
    return hash;
  }

  private rememberChanges(before: Map<string, ConnectPackage>, after: Map<string, ConnectPackage>, changes: RegistryChange[]): void {
    if (!changes.length || this.hashSnapshot(before) === this.hashSnapshot(after)) return;
    const limit = 4096;
    while (this.history.length && (this.history.length >= 64 || this.historyIds + changes.length > limit)) {
      this.historyIds -= this.history.shift()!.entries.length;
    }
    if (changes.length <= limit) {
      const entries = changes.map(({ packageId: id }) => {
        const prior = before.get(id);
        return { id, previous: prior && this.hashPackage(prior) };
      });
      this.history.push({ from: this.hashSnapshot(before), entries });
      this.historyIds += changes.length;
    }
  }

  constructor(private readonly options: RegistryOptions = {}) {
    super();
    this.stateDir = resolveStateDir(options);
    this.packagesDir = join(this.stateDir, "packages");
  }

  private serialize<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const previous = this.queue;
    const operation = previous.then(() => { signal?.throwIfAborted(); return work(); });
    this.queue = operation.then(() => undefined, () => undefined);
    // Cancellation can leave the queue immediately. Once admitted, the operation owns its commit boundary.
    return signal ? untilAborted(previous, signal).then(() => operation) : operation;
  }

  private mutate<T>(work: () => Promise<T>, target?: { filename: string; missing?: () => T }, signal?: AbortSignal, verifyContents = false): Promise<T> {
    this.pendingRead = undefined; // A read requested after this writer must wait for its result.
    return this.serialize(async () => {
      if (target?.missing) {
        const file = await lstat(join(this.packagesDir, target.filename)).catch(error => {
          if (!hasCode(error, "ENOENT")) throw error;
        });
        if (!file) {
          await this.read(false);
          const id = target.filename.slice(0, -".json".length);
          if (!this.packages.has(id) && !this.quarantined.has(target.filename)) return target.missing();
        }
      }
      await ensureStateDirectory(this.stateDir);
      const writer = await acquireCatalogWriter(this.stateDir, signal);
      try {
        signal?.throwIfAborted();
        await this.read(false, target?.filename, signal, verifyContents);
        return await work();
      } finally { writer.close(); }
    }, signal);
  }

  private validateSnapshot(packages: Map<string, ConnectPackage>): void {
    const catalog = [...packages.values()];
    try {
      const filenames = new Set<string>();
      for (const { id } of catalog) {
        const key = id.toLowerCase();
        if (filenames.has(key)) throw new Error("Duplicate package ID (case-insensitive): " + id);
        filenames.add(key);
      }
      validatePackageCatalog(catalog);
      this.options.validateSnapshot?.(catalog);
    }
    catch (error) { throw new DaemonRequestError(409, errorMessage(error)); }
  }

  private publishChanges(changes: RegistryChange[], invalidateApprovals?: boolean): void {
    if (!changes.length) return;
    this.version++;
    // Preserve implicit single-package registration's decision-time check. Other changes can settle stale requests now.
    const deferred = changes.length === 1 && invalidateApprovals === false && changes[0].action === "updated" ? changes[0].packageId : undefined;
    this.notify("catalogChanged", () => [deferred]);
    for (const change of changes) {
      this.notify("change", () => [structuredClone(change), invalidateApprovals]);
    }
  }

  private restoreCatalog(files: Map<string, ConnectPackage>, quarantine: (filename: string, error: unknown) => void) {
    let accepted = new Map<string, ConnectPackage>();
    const admit = (group: ConnectPackage[]) => {
      const roots = group.filter(pkg => !accepted.has(pkg.id));
      if (!roots.length) return;
      let candidate = files;
      if (roots.length !== files.size) {
        candidate = new Map(accepted);
        // A group must be tested together with every package its pipelines reference.
        const pending = [...roots].reverse();
        while (pending.length) {
          const pkg = pending.pop()!;
          if (candidate.has(pkg.id)) continue;
          candidate.set(pkg.id, pkg);
          for (const cap of pkg.capabilities) {
            if (cap.binding.type !== "pipeline") continue;
            for (const step of cap.binding.steps) {
              const dep = step.packageId && files.get(step.packageId);
              if (dep && !candidate.has(dep.id)) pending.push(dep);
            }
          }
        }
      }
      try {
        this.validateSnapshot(candidate);
        accepted = candidate;
      } catch (error) {
        if (roots.length === 1) { quarantine(roots[0].id + ".json", error); return; }
        const middle = Math.ceil(roots.length / 2);
        admit(roots.slice(0, middle));
        admit(roots.slice(middle));
      }
    };
    admit([...files.values()]);
    return accepted;
  }

  private async decode(entry: CatalogFile, signal?: AbortSignal): Promise<ParsedFile> {
    const stamp = entry.stamp;
    if (!readablePackage(entry.info)) return { stamp, reason: "Expected a regular package file of at most 8 MiB" };
    const data = await readPackageBytes(join(this.packagesDir, entry.name), entry, signal);
    const digest = sha256Hex(data);
    if (entry.digest !== undefined && entry.digest !== digest) throw new CatalogChangedDuringRead();
    try {
      const pkg = checkPackage(JSON.parse(decodeDocumentBytes(data)));
      if (entry.name !== pkg.id + ".json") throw new Error("Filename does not match the package ID");
      return { stamp, digest, pkg };
    } catch (error) { return { stamp, digest, reason: errorMessage(error) }; }
  }

  private admitFiles(parsed: Map<string, ParsedFile>): CatalogSnapshot {
    const files = new Map<string, ConnectPackage>();
    const nextQuarantined = new Map<string, QuarantinedPackage>();
    const quarantine = (filename: string, error: unknown) => {
      nextQuarantined.set(filename, { filename, reason: errorMessage(error),
        quarantinedAt: this.quarantined.get(filename)?.quarantinedAt ?? new Date().toISOString() });
    };
    for (const [filename, result] of parsed) {
      if ("pkg" in result) files.set(result.pkg.id, result.pkg);
      else quarantine(filename, result.reason);
    }
    const next = this.restoreCatalog(files, quarantine);
    for (const id of next.keys()) nextQuarantined.delete(id + ".json");
    return { packages: next, quarantined: nextQuarantined, parsed };
  }

  private async readCandidate(inventory: CatalogInventory, force: boolean, verifyFile?: string, signal?: AbortSignal, verifyImports = false): Promise<CatalogSnapshot> {
    const parsed = new Map<string, ParsedFile>();
    for (const entry of inventory.files) {
      const cached = !force && entry.name !== verifyFile ? this.parsedFiles.get(entry.name) : undefined;
      parsed.set(entry.name, cached?.stamp === entry.stamp && (!entry.digest || entry.digest === cached.digest) ? cached : await this.decode(entry, signal));
    }
    if (!inventory.importStamp) return this.admitFiles(parsed);
    const flatNames = new Set([...parsed.keys()].map(name => name.toLowerCase()));
    const addImported = (filename: string, entry: ParsedFile) => {
      if (flatNames.has(filename.toLowerCase())) throw new Error("Both the imported catalog and a package file claim " + filename);
      parsed.set(filename, entry);
    };
    try {
      if (!force && !verifyImports && inventory.importStamp === this.lastImportStamp && !(verifyFile && this.parsedFiles.get(verifyFile)?.imported)) {
        for (const [filename, record] of this.parsedFiles) if (record.imported) addImported(filename, record);
      } else visitImportedPackages(join(this.packagesDir, importStoreName), (id, digest, load) => {
        assertPackageId(id);
        const filename = id + ".json";
        const stamp = "import:" + digest;
        const cached = !force && filename !== verifyFile ? this.parsedFiles.get(filename) : undefined;
        if (cached?.stamp === stamp) {
          if (verifyImports) load(); // Recheck the stored bytes before reusing a validated dependency graph for removal.
          addImported(filename, cached); return;
        }
        const pkg = checkPackage(JSON.parse(load()));
        if (pkg.id !== id) throw new Error("Imported package ID does not match its record: " + id);
        addImported(filename, { stamp, imported: true, pkg });
      });
    } catch (error) {
      if (sqliteBusy(error)) throw error;
      throw new DaemonRequestError(503, "Cannot read imported packages: " + errorMessage(error));
    }
    return this.admitFiles(new Map([...parsed].sort(([a], [b]) => a.localeCompare(b))));
  }

  private planChanges(changes: { filename: string; replacement?: ConnectPackage; imported?: true }[]): CatalogSnapshot {
    const parsed = new Map(this.parsedFiles), packages = new Map(this.packages);
    for (const { filename, replacement, imported } of changes) {
      if (replacement) {
        // SQLite commits the digest with the definition. Flat files need a fresh inode observation.
        const managed = imported ?? parsed.get(filename)?.imported;
        parsed.set(filename, { stamp: managed ? "import:" + this.hashPackage(replacement) : "", pkg: replacement, imported: managed });
        packages.set(replacement.id, replacement);
      } else { parsed.delete(filename); packages.delete(filename.slice(0, -5)); }
    }
    if (!this.quarantined.size) {
      this.validateSnapshot(packages);
      return { parsed, packages, quarantined: new Map() };
    }
    const next = this.admitFiles(new Map([...parsed].sort(([left], [right]) => left.localeCompare(right))));
    for (const id of packages.keys()) {
      if (!next.packages.has(id)) throw new DaemonRequestError(409, next.quarantined.get(id + ".json")?.reason ?? "Package would be excluded: " + id);
    }
    return next;
  }

  private installSnapshot({ packages: next, quarantined, parsed }: CatalogSnapshot, inventory?: CatalogInventory,
    mutation?: { id: string; invalidateApprovals: boolean }): void {
    const previous = this.loaded ? this.packages : undefined;
    const recovered = this.failedObservation;
    this.parsedFiles = parsed;
    this.packages = next;
    this.quarantined = quarantined;
    this.lastStamp = inventory?.stamp;
    this.lastFlatStamp = inventory?.flatStamp;
    if (inventory) {
      this.lastImportStamp = inventory.importStamp;
      this.observedImportRevision = inventory.importRevision ?? "empty";
    }
    this.loaded = true;
    this.failedObservation = false;
    this.snapshotAt = new Date().toISOString();
    if (previous) {
      const changes: RegistryChange[] = [];
      for (const [id, pkg] of next) {
        const prior = previous.get(id);
        if (id === mutation?.id || !prior || (prior !== pkg && this.hashPackage(prior) !== this.hashPackage(pkg))) changes.push({
          action: previous.has(id) ? "updated" : "registered", packageId: id, package: pkg,
        });
      }
      for (const id of previous.keys()) if (!next.has(id)) changes.push({ action: "removed", packageId: id });
      this.rememberChanges(previous, next, changes);
      this.publishChanges(changes, mutation?.invalidateApprovals);
    }
    if (recovered) this.notify("observation", () => [this.observation]);
  }

  private async inventory(flatOnly = false, signal?: AbortSignal, verifyFlatContent = false): Promise<CatalogInventory> {
    await checkStateDirectory(this.stateDir, true);
    const dir = await checkStateDirectory(this.packagesDir, true);
    if (!dir) return { stamp: "missing", flatStamp: "missing", files: [] };
    const entries = await readdir(this.packagesDir);
    let importStamp: string | undefined, importRevision: string | undefined;
    if (!flatOnly && entries.some(name => name === importStoreName || name.startsWith(importStoreName + "-"))) {
      const path = join(this.packagesDir, importStoreName);
      try {
        const physical = importStoreStamp(path);
        if (physical) {
          importRevision = await retryRegistryBusy(() => importedCatalogRevision(path), signal);
          importStamp = physical + ":" + importRevision;
        }
      } catch (error) {
        signal?.throwIfAborted();
        throw new DaemonRequestError(503, "Cannot inspect imported packages: " + errorMessage(error));
      }
    }
    const names = entries.filter(name => name.endsWith(".json") && !name.startsWith("."))
      .sort((a, b) => a.localeCompare(b));
    const files: CatalogFile[] = [];
    const parts = [`${dir.dev}:${dir.ino}:${dir.birthtimeNs}`];
    for (let i = 0; i < names.length; i += 32) {
      const batch: CatalogFile[] = await Promise.all(names.slice(i, i + 32).map(async name => {
        const info = await lstat(join(this.packagesDir, name), { bigint: true });
        return { name, info, stamp: fileStamp(info) };
      }));
      for (const entry of batch) {
        files.push(entry); parts.push(entry.name, entry.stamp);
        // A coarse change time can hide a same-size rewrite. Withdrawals always bind the surviving flat files by content.
        if (readablePackage(entry.info) && (verifyFlatContent || entry.info.ctimeNs % 1_000_000n === 0n)) {
          signal?.throwIfAborted();
          entry.digest = sha256Hex(await readPackageBytes(join(this.packagesDir, entry.name), entry, signal));
          parts.push(entry.digest);
        }
      }
    }
    const flatStamp = parts.join("\0");
    return { stamp: importStamp ? flatStamp + "\0imports\0" + importStamp : flatStamp, flatStamp, files, importStamp, importRevision };
  }

  private async read(force: boolean, verifyFile?: string, signal?: AbortSignal, verifyContents = false): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const before = await this.inventory(false, signal, verifyContents);
        const verifyImports = verifyContents && before.importStamp !== this.verifiedImportStamp;
        if (!force && this.loaded && before.stamp === this.lastStamp && !verifyFile && !verifyImports) return;
        const full = force || this.failedObservation;
        const next = await retryRegistryBusy(() => this.readCandidate(before, full, verifyFile, signal, verifyImports), signal);
        if ((await this.inventory(false, signal, verifyContents)).stamp !== before.stamp) throw new CatalogChangedDuringRead();
        if (full || verifyImports || !before.importStamp) this.verifiedImportStamp = before.importStamp;
        this.installSnapshot(next, before);
        return;
      } catch (error) {
        signal?.throwIfAborted();
        this.lastStamp = undefined;
        if (error instanceof CatalogChangedDuringRead || hasCode(error, "ENOENT", "ENOTDIR", "ESTALE")) continue;
        this.unavailable();
        if (error instanceof Error && "code" in error) throw new DaemonRequestError(503, "Cannot inspect package registry: " + errorMessage(error));
        throw error;
      }
    }
    this.unavailable();
    throw new DaemonRequestError(503, "Package registry changed during refresh; retry the operation");
  }

  private requestSnapshot(force: boolean): Promise<Map<string, ConnectPackage>> {
    if (this.pendingRead) {
      this.pendingRead.request.force ||= force;
      return this.pendingRead.result;
    }
    const request = { force };
    const result = this.serialize(async () => {
      // A later arrival needs an observation that starts after it requested the snapshot.
      if (this.pendingRead?.request === request) this.pendingRead = undefined;
      await this.read(request.force);
      return this.packages;
    });
    this.pendingRead = { request, result };
    return result;
  }

  async refresh(force = false): Promise<void> { await this.requestSnapshot(force); }

  async loadAll(): Promise<ConnectPackage[]> {
    return this.copyPackages(await this.requestSnapshot(true));
  }

  async syncCatalog(since?: string): Promise<CatalogSyncResult> {
    if (since !== undefined && (typeof since !== "string" || !/^[a-f0-9]{64}$/.test(since))) throw new DaemonRequestError(400, "Expected a SHA-256 catalog revision");
    const snapshot = await this.requestSnapshot(false), revision = this.hashSnapshot(snapshot);
    if (since === revision) return { mode: "unchanged", revision };
    if (since !== undefined && snapshot === this.packages) {
      for (let i = this.history.length - 1; i >= 0; i--) {
        if (this.history[i].from !== since) continue;
        const baseline = new Map<string, string | undefined>();
        for (const change of this.history.slice(i)) {
          for (const entry of change.entries) if (!baseline.has(entry.id)) baseline.set(entry.id, entry.previous);
        }
        const packages: ConnectPackage[] = [], removed: string[] = [];
        for (const id of [...baseline.keys()].sort()) {
          const pkg = snapshot.get(id);
          if ((pkg && this.hashPackage(pkg)) === baseline.get(id)) continue;
          if (pkg) packages.push(structuredClone(pkg));
          else removed.push(id);
        }
        return { mode: "delta", baseRevision: since, revision, packages, removed };
      }
    }
    return { mode: "full", revision, packages: this.copyPackages(snapshot) };
  }

  private copyPackages(snapshot: Map<string, ConnectPackage>): ConnectPackage[] {
    return [...snapshot.keys()].sort().map(id => structuredClone(snapshot.get(id)!));
  }

  list(): ConnectPackage[] { return this.copyPackages(this.packages); }

  listPackageSummaries() {
    return [...this.packages.keys()].sort().map(id => {
      const pkg = this.packages.get(id)!;
      return { id, name: pkg.name, irVersion: pkg.irVersion, sourceType: pkg.sourceType, pinned: pkg.pinned === true,
        capabilities: pkg.capabilities.length, exposedProtocols: { ...pkg.exposedProtocols } };
    });
  }

  listQuarantined(): QuarantinedPackage[] {
    return [...this.quarantined.values()].sort((a, b) => a.filename.localeCompare(b.filename)).map(item => ({ ...item }));
  }

  async removeQuarantined(filename: string): Promise<boolean> {
    if (!filename || filename !== basename(filename) || !filename.endsWith(".json") || filename.startsWith(".")) {
      throw new DaemonRequestError(400, "Invalid quarantined package filename");
    }
    return this.mutate(async () => {
      if (!this.quarantined.has(filename)) return false;
      const next = this.planChanges([{ filename }]);
      await this.deleteRecord(filename);
      this.installSnapshot(next);
      return true;
    }, { filename, missing: () => false });
  }

  get size(): number { return this.packages.size; }
  get quarantinedCount(): number { return this.quarantined.size; }

  get(id: string): ConnectPackage | undefined {
    const pkg = this.packages.get(id);
    return pkg && structuredClone(pkg);
  }

  private async deleteRecord(filename: string): Promise<void> {
    await checkStateDirectory(this.stateDir, true);
    await checkStateDirectory(this.packagesDir, true);
    if (this.parsedFiles.get(filename)?.imported) {
      await writeImportedPackages(join(this.packagesDir, importStoreName), [{ action: "delete", id: filename.slice(0, -5) }], { expectedRevision: this.observedImportRevision });
    } else await unlink(join(this.packagesDir, filename)).catch(error => { if (!hasCode(error, "ENOENT")) throw error; });
  }

  private async persist(pkg: ConnectPackage, invalidateApprovals = false, beforePublish?: () => void): Promise<ConnectPackage> {
    const filename = pkg.id + ".json";
    const imported = this.parsedFiles.get(filename)?.imported ? this.importRecord("update", pkg) : undefined;
    const next = this.planChanges([{ filename, replacement: pkg }]);
    await ensureStateDirectory(this.stateDir);
    await ensureStateDirectory(this.packagesDir);
    if (imported) {
      beforePublish?.();
      await writeImportedPackages(join(this.packagesDir, importStoreName), [imported], { expectedRevision: this.observedImportRevision });
    } else {
      const temporary = join(this.packagesDir, "." + randomUUID() + ".tmp");
      const data = encodeRecord(pkg);
      try {
        await writeFile(temporary, data + "\n", { flag: "wx", mode: 0o600, flush: true });
        beforePublish?.();
        await rename(temporary, join(this.packagesDir, filename));
      } finally {
        await unlink(temporary).catch(error => { if (!hasCode(error, "ENOENT")) throw error; });
      }
    }
    this.installSnapshot(next, undefined, { id: pkg.id, invalidateApprovals });
    return structuredClone(pkg);
  }

  async register(value: unknown, { createOnly = false, replace, beforePublish }: RegisterOptions = {}): Promise<ConnectPackage> {
    const pkg = checkPackage(value);
    return this.mutate(async () => {
      if ((createOnly || replace === false) && this.packages.has(pkg.id)) {
        throw new DaemonRequestError(409, "Package is already registered: " + pkg.id);
      }
      const filename = pkg.id + ".json";
      for (const existing of this.quarantined.keys()) {
        if (existing.toLowerCase() !== filename.toLowerCase()) continue;
        if (existing !== filename || createOnly || replace !== true) {
          throw new DaemonRequestError(409, "Quarantined file already exists: " + existing + ". Repair it or explicitly replace the matching package ID");
        }
      }
      return this.persist(pkg, replace === true, beforePublish);
    }, { filename: pkg.id + ".json" });
  }

  private async guardedImportTransaction(signal?: AbortSignal, verifyFlatContent = false): Promise<ImportTransactionOptions> {
    await ensureStateDirectory(this.packagesDir);
    const changed = () => new DaemonRequestError(412, "Package files changed during the operation; retry from the current catalog");
    let expected = this.lastFlatStamp;
    if (expected === "missing") {
      const created = await this.inventory(false, signal, verifyFlatContent);
      if (created.files.length || created.importStamp) throw changed();
      expected = created.flatStamp;
    }
    return { expectedRevision: this.observedImportRevision, signal, beforeCommit: async () => {
      try { if ((await this.inventory(true, signal, verifyFlatContent)).flatStamp !== expected) throw changed(); }
      catch (error) {
        if (error instanceof CatalogChangedDuringRead || hasCode(error, "ENOENT", "ENOTDIR", "ESTALE")) throw changed();
        throw error;
      }
    } };
  }

  private async readInstallations<T>(empty: T, work: (db: DatabaseSync) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    await checkStateDirectory(this.stateDir, true);
    if (!await checkStateDirectory(this.packagesDir, true)) return empty;
    const path = join(this.packagesDir, importStoreName);
    try {
      if (!importStoreStamp(path)) return empty;
      return await retryRegistryBusy(() => readImportSnapshot(path, db => hasImportSchema(db) ? work(db) : empty), signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof DaemonRequestError) throw error;
      throw new DaemonRequestError(503, "Cannot read toolkit installations: " + errorMessage(error));
    }
  }

  listToolkitInstallations(history = false, signal?: AbortSignal): Promise<ToolkitInstallation[]> {
    return this.readInstallations([], db => installationSummaries(db, history), signal);
  }

  async pageToolkitInstallations(query: InstallationPageQuery = {}, signal?: AbortSignal): Promise<InstallationPage> {
    const page = parseInstallationPage(query);
    const result = await this.readInstallations(undefined, db => installationPage(db, page), signal);
    if (!result && page.afterId) throw new DaemonRequestError(409, "Installation cursor is unavailable; refresh from the first page");
    return result ?? { items: [] };
  }

  async getToolkitInstallation(id: string, signal?: AbortSignal): Promise<ToolkitInstallation> {
    if (!installationIdPattern.test(id)) throw new DaemonRequestError(400, "Invalid toolkit installation ID");
    const item = await this.readInstallations(undefined, db => installationSummary(db, id), signal);
    if (!item) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
    return item;
  }

  /** Receipt maintenance needs the writer reservation but can run while unrelated package files are unavailable. */
  private writeInstallationData<T>(id: string, signal: AbortSignal | undefined, work: (db: DatabaseSync) => Promise<T>): Promise<T> {
    return this.serialize(async () => {
      await checkStateDirectory(this.stateDir);
      const writer = await acquireCatalogWriter(this.stateDir, signal);
      try {
        const expectedRevision = await this.readInstallations(undefined, transactionRevision, signal);
        if (expectedRevision === undefined) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
        return await writeImportTransaction(join(this.packagesDir, importStoreName), { expectedRevision, signal }, work);
      } finally { writer.close(); }
    }, signal);
  }

  async exportInstallationMembership(id: string, signal?: AbortSignal): Promise<InstallationMembershipBackup> {
    if (!installationIdPattern.test(id)) throw new DaemonRequestError(400, "Invalid toolkit installation ID");
    const result = await this.readInstallations(undefined, db => captureMembershipBackup(db, id, signal), signal);
    if (!result) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
    return result;
  }

  async backupToolkitInstallation(id: string, outDir: string, signal?: AbortSignal): Promise<MembershipBackupFileResult> {
    if (typeof outDir !== "string" || !outDir.trim() || outDir.includes("\0")) throw new DaemonRequestError(400, "Expected a local backup directory");
    const snapshot = await this.exportInstallationMembership(id, signal);
    return publishMembershipBackup(snapshot, outDir, signal);
  }

  async verifyToolkitInstallation(id: string, { repair = false, expectedPlanRevision, signal, original, backup, backupFile }: InstallationVerificationOptions = {}): Promise<InstallationVerification> {
    if (!installationIdPattern.test(id)) throw new DaemonRequestError(400, "Invalid toolkit installation ID");
    signal?.throwIfAborted(); validateRevision(expectedPlanRevision);
    if (backupFile !== undefined && (backup !== undefined || typeof backupFile !== "string" || !backupFile.trim() || backupFile.includes("\0"))) {
      throw new DaemonRequestError(400, "Provide one membership backup or a local backup file");
    }
    let saved: InstallationMembershipBackup | undefined;
    if (backupFile !== undefined) {
      if (repair && expectedPlanRevision) {
        const prior = await this.replayInstallationRepair(id, expectedPlanRevision, signal);
        if (prior) return prior;
      }
      const expected = await this.readInstallations(undefined, db => {
        const header = membershipHeader(db, id);
        return header && backupHeader(id, header);
      }, signal);
      if (!expected) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
      try { saved = await readMembershipBackupFile(backupFile, expected, signal); }
      catch (error) {
        signal?.throwIfAborted();
        if (repair && expectedPlanRevision) {
          const prior = await this.replayInstallationRepair(id, expectedPlanRevision, signal, true);
          if (prior) return prior;
        }
        throw error;
      }
    } else if (backup !== undefined) saved = await prepareMembershipBackup(backup, id, signal);
    let source: MembershipSource | undefined;
    if (original) {
      const identity = { ...original.source }, members: { id: string; digest: string }[] = [];
      await scanMembershipRows(original.packages, value => {
        const pkg = checkPackage(value);
        members.push({ id: pkg.id, digest: this.hashPackage(pkg) });
      }, signal);
      checkBatchIdentity(members, identity);
      members.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      const definitions = new MembershipRowsDigest();
      await scanMembershipRows(members, m => definitions.add([m.id, m.digest]), signal);
      source = { ...identity, members, definitionsRevision: definitions.finish() };
    }
    const evidence = { source, backup: saved };
    const report = await this.readInstallations(undefined, async db => {
      if (repair && expectedPlanRevision) {
        const replay = await replayMembershipRepair(db, id, expectedPlanRevision, signal);
        if (replay) return replay;
      }
      return (await inspectMembership(db, id, signal, evidence)).report;
    }, signal);
    if (!report) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
    if (repair && report.status === "verified") return report; // Repeating a successful repair writes nothing.
    if (expectedPlanRevision !== undefined && report.planRevision !== expectedPlanRevision) throw new DaemonRequestError(412, "Installation membership changed since preview");
    if (!repair) return report;
    if (report.status !== "repairable") throw new DaemonRequestError(409, report.detail ?? "Insufficient evidence to repair installation membership");
    return this.writeInstallationData(id, signal, db => repairMembership(db, id, report.planRevision, signal, evidence));
  }

  async getInstallationRepair(id: string, planRevision?: string, signal?: AbortSignal): Promise<InstallationRepairReceipt> {
    if (!installationIdPattern.test(id)) throw new DaemonRequestError(400, "Invalid toolkit installation ID");
    validateRevision(planRevision);
    const receipt = await this.readInstallations(undefined, db => readRepairReceipt(db, id, planRevision, signal), signal);
    if (!receipt) throw new DaemonRequestError(404, "No matching committed membership repair for " + id);
    return receipt;
  }

  async replayInstallationRepair(id: string, planRevision: string, signal?: AbortSignal, verifyAbsence = false) {
    if (!installationIdPattern.test(id)) throw new DaemonRequestError(400, "Invalid toolkit installation ID");
    validateRevision(planRevision);
    return this.readInstallations(undefined, db => replayMembershipRepair(db, id, planRevision, signal, verifyAbsence), signal);
  }

  private async changeInstallation<T extends object>(id: string, apply: boolean, signal: AbortSignal | undefined,
    plan: (db: DatabaseSync) => { result: T; next?: CatalogSnapshot }, commit: (db: DatabaseSync, result: T) => Promise<T>): Promise<T> {
    if (!apply) return this.serialize(async () => {
      await this.read(false, undefined, signal, true);
      const result = await this.readInstallations(undefined, db => {
        if (transactionRevision(db) !== this.observedImportRevision) throw new DaemonRequestError(412, "Toolkit installations changed during preview");
        return plan(db).result;
      }, signal);
      if (!result) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
      return result;
    }, signal);
    return this.mutate(async () => {
      const options = await this.guardedImportTransaction(signal, true);
      const { result, next } = await writeImportTransaction(join(this.packagesDir, importStoreName), options, async db => {
        const planned = plan(db);
        return { result: await commit(db, planned.result), next: planned.next };
      });
      if (next) this.installSnapshot(next);
      return result;
    }, undefined, signal, true);
  }

  async uninstallToolkit(id: string, { apply = false, expectedPlanRevision, signal }: InstallationChangeOptions = {}): Promise<ToolkitRemoval> {
    signal?.throwIfAborted();
    if (!installationIdPattern.test(id)) throw new DaemonRequestError(400, "Invalid toolkit installation ID");
    validateRevision(expectedPlanRevision);
    const unknown = () => new DaemonRequestError(404, "Unknown toolkit installation: " + id);
    const checkPlan = (result: ToolkitRemoval) => {
      if (expectedPlanRevision !== undefined && result.planRevision !== expectedPlanRevision) throw new DaemonRequestError(412, "Toolkit removal plan changed since preview");
      return result;
    };
    const header = await this.readInstallations(undefined, db => withdrawalHeader(db, id), signal);
    if (!header) throw unknown();
    if ("previous" in header) return checkPlan({ ...header.previous, applied: apply, alreadyRemoved: true });
    const plan = (db: DatabaseSync): { result: ToolkitRemoval; next?: CatalogSnapshot } => {
      const state = removalState(db, id);
      let result: ToolkitRemoval, next: CatalogSnapshot | undefined;
      if ("previous" in state) result = { ...state.previous, applied: apply, alreadyRemoved: true };
      else {
        const decisions = classifyRemoval(state.members, this.parsedFiles, this.quarantined, pkg => this.hashPackage(pkg));
        if (decisions.removed.length) next = this.planChanges(decisions.removed.map(name => ({ filename: name + ".json" })));
        const beforeRevision = this.hashSnapshot(this.packages);
        const details = { installationId: id, rootId: state.rootId, beforeRevision, revision: next ? this.hashSnapshot(next.packages) : beforeRevision, ...decisions };
        result = { ...details, applied: apply, planRevision: removalDigest(details) };
      }
      return { result: checkPlan(result), next };
    };
    return this.changeInstallation(id, apply, signal, plan, async (db, result) => {
      if (!result.alreadyRemoved) {
        await applyImportWrites(db, result.removed.map(packageId => ({ action: "delete", id: packageId })), signal);
        await recordRemoval(db, result, signal);
      }
      return result;
    });
  }

  async findToolkitUpgrade(id: string, signal?: AbortSignal): Promise<ToolkitUpgrade | undefined> {
    if (!installationIdPattern.test(id)) throw new DaemonRequestError(400, "Invalid toolkit installation ID");
    return this.readInstallations(undefined, db => storedUpgrade(db, id), signal);
  }

  async getRollbackPoint(id: string, signal?: AbortSignal): Promise<ToolkitRollbackPoint> {
    if (!installationIdPattern.test(id)) throw new DaemonRequestError(400, "Invalid toolkit installation ID");
    const point = await this.readInstallations(undefined, db => rollbackPointInfo(db, id), signal);
    if (!point) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
    return point;
  }

  async discardRollbackPoint(id: string, signal?: AbortSignal): Promise<ToolkitRollbackPoint & { discarded: boolean }> {
    const before = await this.getRollbackPoint(id, signal);
    if (!before.retained) return { ...before, discarded: false };
    return this.writeInstallationData(id, signal, async db => {
      const point = rollbackPointInfo(db, id, true);
      if (!point.retained) return { ...point, discarded: false };
      if (db.prepare("DELETE FROM toolkit_rollback_points WHERE installation_id=?").run(id).changes !== 1) throw new DaemonRequestError(412, "Rollback point changed before release");
      return { ...point, retained: false, definitionBytes: 0, discarded: true };
    });
  }

  async rollbackToolkit(id: string, original: { source: InstallationSource; packages: readonly unknown[] } | undefined = undefined,
    { apply = false, expectedPlanRevision, expectedToolkitRevision, keepPrevious = false, signal }: RollbackOptions = {}): Promise<ToolkitRollback> {
    signal?.throwIfAborted();
    if (!installationIdPattern.test(id)) throw new DaemonRequestError(400, "Invalid toolkit installation ID");
    validateRevision(expectedPlanRevision); validateRevision(expectedToolkitRevision);
    const history = await this.readInstallations(undefined, db => rollbackHistory(db, id), signal);
    if (!history) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
    const { target, successor } = history;
    if (expectedToolkitRevision !== undefined && expectedToolkitRevision !== target.toolkitRevision) throw new DaemonRequestError(412, "Previous toolkit revision differs from the reviewed version");
    if (original && (original.source.rootId !== target.rootId || original.source.toolkitRevision !== target.toolkitRevision)) {
      throw new DaemonRequestError(409, "Toolkit is not the verified predecessor of this installation");
    }
    const source = { rootId: target.rootId, toolkitRevision: target.toolkitRevision };
    let packages = original && checkBatch(original.packages, source);
    if (packages && catalogRevision(packages) !== target.definitionsRevision) throw new DaemonRequestError(409, "Package definitions differ from the recorded predecessor");
    if (successor) {
      if (!matchesRollback(successor, target)) throw new DaemonRequestError(409, "Installation was superseded by a different version");
      if (expectedPlanRevision !== undefined && expectedPlanRevision !== successor.planRevision) throw new DaemonRequestError(412, "Committed rollback has a different plan revision");
      if (keepPrevious && !successor.rollbackPoint) throw new DaemonRequestError(412, "Committed rollback did not retain the previous definitions");
      return { ...successor, restoresInstallationId: target.installationId };
    }
    if (target.status !== "active") throw new DaemonRequestError(409, "Toolkit installation is " + target.status);
    if (!packages) packages = await this.readInstallations(undefined, db => retainedDefinitions(db, id, target, signal), signal);
    const requiresPoint = !original && packages !== undefined;
    if (!packages) {
      packages = await this.serialize(async () => {
        await this.read(false, undefined, signal, true);
        return target.members.map(item => {
          const current = this.packages.get(item.id);
          if (!current || this.hashPackage(current) !== item.digest) throw new DaemonRequestError(409, "Previous definition unavailable for " + item.id + "; supply the original toolkit directory");
          return current;
        });
      }, signal);
    }
    const result = await this.transitionBatch(id, packages, source, { apply, expectedPlanRevision, keepPrevious, signal }, { target, requiresPoint });
    return { ...result, restoresInstallationId: target.installationId };
  }

  upgradeBatch(id: string, values: readonly unknown[], source: InstallationSource, options: UpgradeOptions = {}): Promise<ToolkitUpgrade> {
    return this.transitionBatch(id, values, source, options);
  }

  private async transitionBatch(id: string, values: readonly unknown[], source: InstallationSource,
    { apply = false, expectedPlanRevision, keepPrevious = false, signal }: UpgradeOptions, rollback?: { target: RollbackTarget; requiresPoint: boolean }): Promise<ToolkitUpgrade> {
    signal?.throwIfAborted();
    validateRevision(expectedPlanRevision);
    const toolkit = { ...source }, incoming = checkBatch(values, toolkit);
    const byId = new Map(incoming.map(pkg => [pkg.id, pkg]));
    const definitions = hashCatalog(incoming.map(pkg => [pkg.id, this.hashPackage(pkg)]));
    const checked = (result: ToolkitUpgrade) => {
      if (result.toolkitRevision !== toolkit.toolkitRevision || result.rootId !== toolkit.rootId || result.definitionsRevision !== definitions) {
        throw new DaemonRequestError(409, "Installation was upgraded to a different toolkit");
      }
      if (expectedPlanRevision !== undefined && result.planRevision !== expectedPlanRevision) throw new DaemonRequestError(412, "Toolkit upgrade plan changed since preview");
      if (result.alreadyApplied && keepPrevious && !result.rollbackPoint) throw new DaemonRequestError(412, "Committed upgrade did not retain the previous definitions");
      return result;
    };
    const prior = await this.findToolkitUpgrade(id, signal);
    if (prior) return checked(prior);
    const current = await this.getToolkitInstallation(id, signal);
    if (current.rootId !== toolkit.rootId) throw new DaemonRequestError(409, "Upgrade root must match the installed package: " + current.rootId);
    if (current.status !== "active") {
      const raced = await this.findToolkitUpgrade(id, signal);
      if (raced) return checked(raced);
      throw new DaemonRequestError(409, "Toolkit installation is " + current.status);
    }
    const previousDefinition = (name: string, digest: string): ConnectPackage => {
      const entry = this.parsedFiles.get(name + ".json");
      if (!entry || !("pkg" in entry) || this.hashPackage(entry.pkg) !== digest) {
        throw new DaemonRequestError(409, "Cannot retain the original definition of " + name + "; the registered version is missing or changed");
      }
      return entry.pkg;
    };
    const plan = (db: DatabaseSync): { result: ToolkitUpgrade; next?: CatalogSnapshot } => {
      const replay = storedUpgrade(db, id);
      if (rollback) {
        const target = rollbackTarget(db, id);
        if (target.installationId !== rollback.target.installationId || target.definitionsRevision !== definitions || target.toolkitRevision !== toolkit.toolkitRevision) {
          throw new DaemonRequestError(412, "Recorded rollback predecessor changed since review");
        }
        if (!replay && rollback.requiresPoint && checkpointBytes(db, id, target) === undefined) {
          throw new DaemonRequestError(412, "Rollback point was released before the operation");
        }
      }
      if (replay) return { result: checked(replay) };
      const old = removalState(db, id);
      if ("previous" in old) throw new DaemonRequestError(409, "Toolkit installation has been removed");
      if (old.rootId !== toolkit.rootId) throw new DaemonRequestError(409, "Upgrade root must match the installed package: " + old.rootId);
      const target = activeInstallation(db, toolkit, definitions);
      if (target && target !== id) throw new DaemonRequestError(409, "Target toolkit is already installed: " + target);
      const changes = classifyUpgrade(old.members, incoming, this.parsedFiles, this.quarantined, pkg => this.hashPackage(pkg));
      const changed = [...changes.added, ...changes.updated.map(item => item.id)];
      const next = changed.length || changes.removed.length ? this.planChanges([
        ...changed.map(name => ({ filename: name + ".json", replacement: byId.get(name)!, imported: true as const })),
        ...changes.removed.map(name => ({ filename: name + ".json" })),
      ]) : undefined;
      if (!apply) for (const name of changed) encodeRecord(byId.get(name)!);
      const beforeRevision = this.hashSnapshot(this.packages);
      const unchanged = target === id && !next;
      let rollbackPoint: ToolkitUpgrade["rollbackPoint"];
      if (keepPrevious && !unchanged) {
        for (const item of old.members) previousDefinition(item.id, item.digest);
        rollbackPoint = { previousInstallationId: id, definitionsRevision: hashCatalog(old.members.map(m => [m.id, m.digest])), packageCount: old.members.length };
      }
      const details = { fromInstallationId: id, rootId: toolkit.rootId, fromToolkitRevision: old.toolkitRevision, toolkitRevision: toolkit.toolkitRevision,
        definitionsRevision: definitions, beforeRevision, revision: next ? this.hashSnapshot(next.packages) : beforeRevision, ...changes,
        ...(rollbackPoint && { rollbackPoint }), ...(rollback && { restoresInstallationId: rollback.target.installationId }) };
      return { result: checked({ ...details, applied: apply, planRevision: upgradeDigest(details), ...(unchanged && { installationId: id }) }), next };
    };
    return this.changeInstallation(id, apply, signal, plan, async (db, result) => {
      if (result.alreadyApplied || result.installationId === id) return result;
      const added = new Set(result.added), updated = new Set(result.updated.map(item => item.id));
      const writes: ImportWrite[] = result.removed.map(name => ({ action: "delete", id: name }));
      const members = incoming.map(pkg => {
        if (added.has(pkg.id) || updated.has(pkg.id)) writes.push(this.importRecord(added.has(pkg.id) ? "insert" : "update", pkg));
        return { id: pkg.id, digest: this.hashPackage(pkg), added: added.has(pkg.id), updated: updated.has(pkg.id) };
      });
      if (db.prepare("UPDATE toolkit_installations SET status='superseded' WHERE id=? AND status='active'").run(id).changes !== 1) {
        throw new DaemonRequestError(412, "Toolkit installation changed before upgrade");
      }
      const successor = await recordInstallation(db, toolkit, definitions, members, writes, false, signal);
      if (result.rollbackPoint) await retainPrevious(db, successor, result.rollbackPoint, previousDefinition, signal);
      return saveUpgrade(db, result, successor);
    });
  }

  async registerBatch(values: readonly unknown[], { preview, expectedCatalogRevision, signal, source }: BatchRegisterOptions = {}): Promise<BatchRegistration> {
    signal?.throwIfAborted();
    validateRevision(expectedCatalogRevision);
    const toolkit = source && { ...source }, incoming = checkBatch(values, toolkit);
    const apply = async () => {
      signal?.throwIfAborted();
      const beforeRevision = this.hashSnapshot(this.packages);
      const staleCatalog = expectedCatalogRevision !== undefined && expectedCatalogRevision !== beforeRevision;
      if (staleCatalog) {
        // A lost success response can be retried with the original preview if it now requires zero writes.
        const alreadyPresent = incoming.every(pkg => {
          const current = this.packages.get(pkg.id);
          return current && this.hashPackage(current) === this.hashPackage(pkg);
        });
        if (preview || !alreadyPresent) throw new DaemonRequestError(412, "Package catalog changed since preview");
      }
      const existing = new Set([...this.parsedFiles.keys()].map(name => name.toLowerCase()));
      const quarantined = new Set([...this.quarantined.keys()].map(name => name.toLowerCase()));
      const additions: ConnectPackage[] = [], reused: string[] = [];
      for (const pkg of incoming) {
        const key = pkg.id.toLowerCase() + ".json";
        if (quarantined.has(key)) throw new DaemonRequestError(409, "Import conflicts with quarantined package: " + pkg.id);
        const current = this.packages.get(pkg.id);
        if (current && this.hashPackage(current) === this.hashPackage(pkg)) { reused.push(pkg.id); continue; }
        if (existing.has(key)) throw new DaemonRequestError(409, "Import conflicts with existing package: " + pkg.id);
        additions.push(pkg);
      }
      const writes: ImportWrite[] = [];
      for (const pkg of additions) {
        const record = this.importRecord("insert", pkg);
        if (!preview) writes.push(record);
      }
      const next = additions.length ? this.planChanges(additions.map(pkg => ({ filename: pkg.id + ".json", replacement: pkg, imported: true }))) : undefined;
      let installationId: string | undefined;
      if (preview && toolkit && !next) {
        const definitions = hashCatalog(incoming.map(pkg => [pkg.id, this.hashPackage(pkg)]));
        installationId = await this.readInstallations(undefined, db => {
          if (transactionRevision(db) !== this.observedImportRevision) throw new DaemonRequestError(412, "Toolkit installations changed during preview");
          return activeInstallation(db, toolkit, definitions);
        }, signal);
      } else if (!preview && (next || toolkit)) {
        const path = join(this.packagesDir, importStoreName), options = await this.guardedImportTransaction(signal);
        if (toolkit) {
          const addedIds = new Set(additions.map(pkg => pkg.id));
          const members = incoming.map(pkg => ({ id: pkg.id, digest: this.hashPackage(pkg), added: addedIds.has(pkg.id) }));
          const definitions = hashCatalog(members.map(item => [item.id, item.digest]));
          installationId = await writeImportTransaction(path, options, db => recordInstallation(db, toolkit, definitions, members, writes, staleCatalog, signal));
        } else await writeImportedPackages(path, writes, options);
        if (next) this.installSnapshot(next);
      }
      return { applied: !preview, beforeRevision, revision: next ? this.hashSnapshot(next.packages) : beforeRevision,
        added: additions.map(pkg => pkg.id).sort(), reused: reused.sort(), ...(installationId && { installationId }) };
    };
    if (!preview) return this.mutate(apply, undefined, signal);
    return this.serialize(async () => { await this.read(false, undefined, signal); return apply(); }, signal);
  }

  async update(id: string, value: unknown, { expectedRevision }: UpdateOptions = {}): Promise<ConnectPackage> {
    assertPackageId(id);
    validateRevision(expectedRevision);
    const missing = (): never => {
      atRevision(id, undefined, expectedRevision);
      throw new DaemonRequestError(404, "Unknown package: " + id);
    };
    return this.mutate(async () => {
      if (!atRevision(id, this.packages.get(id), expectedRevision)) return missing();
      const pkg = checkPackage(value);
      if (pkg.id !== id) throw new DaemonRequestError(400, "Package ID must match " + id);
      return this.persist(pkg, true);
    }, { filename: id + ".json", missing });
  }

  async remove(id: string, { expectedRevision }: UpdateOptions = {}): Promise<boolean> {
    assertPackageId(id);
    validateRevision(expectedRevision);
    return this.mutate(async () => {
      if (!atRevision(id, this.packages.get(id), expectedRevision)) return false;
      const filename = id + ".json";
      const next = this.planChanges([{ filename }]);
      await this.deleteRecord(filename);
      this.installSnapshot(next, undefined, { id, invalidateApprovals: true });
      return true;
    }, { filename: id + ".json", missing: () => { atRevision(id, undefined, expectedRevision); return false; } });
  }

  async setProtocolExposure(id: string, exposure: ProtocolExposure, { expectedRevision }: UpdateOptions = {}): Promise<ConnectPackage | undefined> {
    assertPackageId(id);
    validateRevision(expectedRevision);
    const patch = { ...exposure };
    return this.mutate(async () => {
      const pkg = atRevision(id, this.packages.get(id), expectedRevision);
      if (!pkg) return undefined;
      const protocols = { ...pkg.exposedProtocols };
      for (const protocol of ["cli", "mcp", "acp", "openapi"] as const) {
        const enabled = patch[protocol];
        if (enabled !== undefined) {
          if (typeof enabled !== "boolean") throw new DaemonRequestError(400, "Protocol exposure must be boolean");
          protocols[protocol] = enabled;
        }
      }
      if (Object.keys(protocols).every(key => protocols[key as keyof typeof protocols] === pkg.exposedProtocols[key as keyof typeof protocols])) {
        return structuredClone(pkg);
      }
      return this.persist({ ...pkg, exposedProtocols: protocols }, true);
    }, { filename: id + ".json", missing: () => atRevision(id, undefined, expectedRevision) });
  }
}
