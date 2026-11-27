import { createHash } from "node:crypto";
import { open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { bundleGeneration, fileIdentity, inspectPath, privateEntry, readStageFile, sameGeneration } from "./macos-bundle-generation.mjs";
import { inspectRetirement, inventoryLimit, retirementName } from "./macos-bundle-retirement.mjs";

export const leaseName = ".ec-app-lock", recordName = ".ec-app-publication.json";
const format = "ec-app-publication/1";
export const stageNameMatches = (name, prefix) => typeof name === "string" && name.startsWith(prefix) && /^[a-zA-Z0-9]{6}$/.test(name.slice(prefix.length));
export const finishedName = (base, parent, stage) => base + ".done-" + (parent + ":" + stage).replaceAll(":", "-");
export function finishedBase(name, prefix) {
  const match = typeof name === "string" && /^(.+)\.done-\d+-\d+-\d+-\d+$/.exec(name);
  if (match && stageNameMatches(match[1], prefix)) return match[1];
}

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
  return record;
}

const validGeneration = value => value && typeof value.identity === "string" && /^\d+:\d+$/.test(value.identity) &&
  typeof value.stamp === "string" && /^[a-f0-9]{64}$/.test(value.stamp);

export async function readRecord(stage, destination) {
  const record = JSON.parse(await readStageFile(join(stage, recordName), 4096));
  if (record?.format !== format || record.target !== basename(destination) || typeof record.preparedAt !== "string" ||
      record.stage !== fileIdentity(await inspectPath(stage)) || record.parent !== fileIdentity(await inspectPath(dirname(destination))) ||
      !validGeneration(record.selected) || (record.previous !== null && !validGeneration(record.previous)) ||
      record.selected.identity === record.previous?.identity) throw new Error("Publication record does not match this stage and destination");
  return record;
}

/** The caller holds the stage lease for the entire observation. */
export async function readPublicationState(stage, destination, signal) {
  const record = await readRecord(stage, destination);
  const names = await readdir(stage), plan = names.find(name => retirementName.test(name));
  const allowed = new Set([leaseName, recordName, record.target, plan]);
  const unexpected = names.find(name => !allowed.has(name));
  if (unexpected) return { state: "changed", detail: "Unrecognized stage entry: " + unexpected, record };
  if (plan) {
    try {
      const pruning = await inspectRetirement(stage, destination, record, plan, signal);
      return { state: "pruning", record, pruning };
    } catch (error) {
      signal?.throwIfAborted();
      return { state: "changed", detail: error.message, record };
    }
  }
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

// Once the app slot is empty the directory itself carries the completion witness.
// This remains recognizable even if a process stops between the last unlink and rmdir.
export async function checkFinishedStage(stage, destination, prefix) {
  const name = basename(stage), base = finishedBase(name, prefix), directory = await inspectPath(stage);
  if (!base || !privateEntry(directory) || !directory.isDirectory() ||
      name !== finishedName(base, fileIdentity(await inspectPath(dirname(destination))), fileIdentity(directory))) throw new Error("Unrecognized finished stage");
  const names = await readdir(stage), plan = names.find(entry => retirementName.test(entry));
  if (names.some(entry => entry !== plan && entry !== recordName && entry !== leaseName)) throw new Error("Finished stage contains an unrecognized entry");
  const ordered = [plan, recordName, leaseName].filter(entry => entry && names.includes(entry));
  const witnesses = await Promise.all(ordered.map(async name => ({ name, info: await inspectPath(join(stage, name)) })));
  if (names.includes(recordName)) {
    if (!names.includes(leaseName)) throw new Error("Finished stage lease is missing");
    const record = await readRecord(stage, destination);
    if (plan) {
      const [, phase, digest] = retirementName.exec(plan), removed = phase === "published" ? record.previous : record.selected;
      const data = await readStageFile(join(stage, plan), inventoryLimit(removed));
      if (createHash("sha256").update(data).digest("hex") !== digest || JSON.parse(data).stage !== record.stage) throw new Error("Changed final retirement record");
    }
  } else if (plan) throw new Error("Finished stage publication record is missing");
  if (names.includes(leaseName)) {
    const lease = await inspectPath(join(stage, leaseName));
    if (!privateEntry(lease) || !lease.isFile() || lease.nlink !== 1n || lease.size !== 0n) throw new Error("Invalid final stage lease");
  }
  return witnesses;
}

export async function listMacBundleStages(destination, prefix, signal) {
  const requested = dirname(resolve(destination));
  const parent = await realpath(requested).catch(error => { if (error.code !== "ENOENT") throw error; });
  destination = join(parent ?? requested, basename(destination));
  const stages = [];
  if (parent) for (const name of (await readdir(parent)).filter(name => stageNameMatches(name, prefix) || finishedBase(name, prefix)).sort()) {
    signal?.throwIfAborted();
    const stage = join(parent, name);
    let lease;
    try {
      const finishing = finishedBase(name, prefix);
      if (finishing && !(await checkFinishedStage(stage, destination, prefix)).some(entry => entry.name === leaseName)) {
        stages.push({ name, state: "finishing" }); continue;
      }
      lease = await lockStage(stage);
      if (!lease) { stages.push({ name, state: "active" }); continue; }
      if (finishing) { stages.push({ name, state: "finishing" }); continue; }
      const { state, detail, record, pruning } = await readPublicationState(stage, destination, signal);
      stages.push({ name, state, preparedAt: record.preparedAt, ...(detail && { detail }),
        ...(pruning && { from: pruning.phase, remainingEntries: pruning.remaining?.length }) });
    } catch (error) {
      signal?.throwIfAborted();
      // Another owner may have finished between enumeration and opening its lease.
      if (error.code !== "ENOENT" || await inspectPath(stage)) stages.push({ name, state: "unverified", detail: error.message });
    } finally { lease?.close(); }
  }
  return { destination, stages };
}
