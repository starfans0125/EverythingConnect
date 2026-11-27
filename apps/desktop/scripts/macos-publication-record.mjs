import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { bundleGeneration, fileIdentity, inspectPath, sameGeneration } from "./macos-bundle-generation.mjs";

const leaseName = ".ec-app-lock", recordName = ".ec-app-publication.json", format = "ec-app-publication/1";
const privateEntry = info => info && info.uid === BigInt(process.getuid()) && (info.mode & 0o077n) === 0n;
export const stageNameMatches = (name, prefix) => typeof name === "string" && name.startsWith(prefix) && /^[a-zA-Z0-9]{6}$/.test(name.slice(prefix.length));

/** A reserved SQLite lock expires with its owner. No table or copy data is stored in the lease. */
export async function lockStage(stage, create = false) {
  const directory = await inspectPath(stage);
  if (!privateEntry(directory) || !directory.isDirectory()) throw new Error("Expected a private stage directory");
  const path = join(stage, leaseName);
  if (create) await (await open(path, "wx", 0o600)).close();
  const info = await inspectPath(path);
  if (!privateEntry(info) || !info.isFile() || info.nlink !== 1n || info.size !== 0n) throw new Error("Stage has no valid publication lease");
  for (const suffix of ["-journal", "-wal", "-shm"]) if (await inspectPath(path + suffix)) throw new Error("Unexpected publication lease sidecar");
  const url = pathToFileURL(path);
  url.searchParams.set("mode", "rw");
  const db = new DatabaseSync(url.href, { timeout: 0 });
  try { db.exec("PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE"); return db; }
  catch (error) {
    db.close();
    if ((error.errcode & 255) === 5 || (error.errcode & 255) === 6) return undefined;
    throw error;
  }
}

export async function recordPublication(stage, destination, selected, previous) {
  const record = {
    format, target: basename(destination), parent: fileIdentity(await inspectPath(dirname(destination))),
    stage: fileIdentity(await inspectPath(stage)), preparedAt: new Date().toISOString(), selected, previous: previous ?? null,
  };
  const file = await open(join(stage, recordName), "wx", 0o600);
  try { await file.writeFile(JSON.stringify(record) + "\n"); await file.sync(); } finally { await file.close(); }
}

const validGeneration = value => value && typeof value.identity === "string" && /^\d+:\d+$/.test(value.identity) &&
  typeof value.stamp === "string" && /^[a-f0-9]{64}$/.test(value.stamp);

async function readRecord(stage, destination) {
  const file = await open(join(stage, recordName), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!privateEntry(info) || !info.isFile() || info.nlink !== 1n || info.size > 4096n) throw new Error("Invalid publication record file");
    const record = JSON.parse(await file.readFile("utf8"));
    if (record?.format !== format || record.target !== basename(destination) || typeof record.preparedAt !== "string" ||
        record.stage !== fileIdentity(await inspectPath(stage)) || record.parent !== fileIdentity(await inspectPath(dirname(destination))) ||
        !validGeneration(record.selected) || (record.previous !== null && !validGeneration(record.previous)) ||
        record.selected.identity === record.previous?.identity) throw new Error("Publication record does not match this stage and destination");
    return record;
  } finally { await file.close(); }
}

/** The caller holds the stage lease for the entire observation. */
export async function readPublicationState(stage, destination, signal) {
  const record = await readRecord(stage, destination);
  const allowed = new Set([leaseName, recordName, record.target]);
  const unexpected = (await readdir(stage)).find(name => !allowed.has(name));
  if (unexpected) return { state: "changed", detail: "Unrecognized stage entry: " + unexpected, record };
  const candidate = join(stage, record.target);
  const slot = fileIdentity(await inspectPath(candidate)), visible = fileIdentity(await inspectPath(destination));
  const before = record.previous?.identity, next = record.selected.identity;
  const ready = slot === next && visible === before;
  if (!ready && !(slot === before && visible === next)) return { state: "changed", detail: "Bundle locations differ from the recorded publication", record };
  const matches = async (path, expected) => !expected || sameGeneration(await bundleGeneration(path, expected.identity, signal), expected);
  if (!await matches(candidate, ready ? record.selected : record.previous) || !await matches(destination, ready ? record.previous : record.selected) ||
      slot !== fileIdentity(await inspectPath(candidate)) || visible !== fileIdentity(await inspectPath(destination))) {
    return { state: "changed", detail: "A recorded app generation was edited", record };
  }
  return { state: ready ? "ready" : "published", record };
}

export async function listMacBundleStages(destination, prefix, signal) {
  const requested = dirname(resolve(destination));
  const parent = await realpath(requested).catch(error => { if (error.code !== "ENOENT") throw error; });
  destination = join(parent ?? requested, basename(destination));
  const stages = [];
  if (parent) for (const name of (await readdir(parent)).filter(name => stageNameMatches(name, prefix)).sort()) {
    signal?.throwIfAborted();
    const stage = join(parent, name);
    let lease;
    try {
      lease = await lockStage(stage);
      if (!lease) { stages.push({ name, state: "active" }); continue; }
      const { state, detail, record } = await readPublicationState(stage, destination, signal);
      stages.push({ name, state, preparedAt: record.preparedAt, ...(detail && { detail }) });
    } catch (error) {
      signal?.throwIfAborted();
      // Another owner may have finished between enumeration and opening its lease.
      if (error.code !== "ENOENT" || await inspectPath(stage)) stages.push({ name, state: "unverified", detail: error.message });
    } finally { lease?.close(); }
  }
  return { destination, stages };
}
