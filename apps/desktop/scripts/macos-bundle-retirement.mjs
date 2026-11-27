import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readlink, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { bundleGeneration, entryWitness, fileIdentity, inspectPath, readStageFile, sameGeneration } from "./macos-bundle-generation.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
export const retirementName = /^\.ec-app-prune-(ready|published)-([a-f0-9]{64})\.json$/;
const kind = row => row[3] & constants.S_IFMT;
export const inventoryLimit = removed => !removed ? 2048 :
  removed.witnessBytes === undefined ? undefined : removed.witnessBytes + 128 * removed.entries + 2048;

function generations(record, phase) {
  const kept = phase === "published" ? record.selected : record.previous;
  if (!kept) throw new Error("No visible app to retain; resume the first installation before pruning");
  return { kept, removed: phase === "published" ? record.previous : record.selected };
}

async function linkDigest(path, row, signal) {
  if (kind(row) === constants.S_IFLNK) return sha(await readlink(path, { encoding: "buffer" }));
  if (kind(row) !== constants.S_IFREG) return;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || fileIdentity(before) !== row[1]) throw new Error("Hard-linked app entry changed: " + path);
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false, signal })) hash.update(chunk);
    if ((await file.stat({ bigint: true })).mtimeNs !== before.mtimeNs) throw new Error("Hard-linked app file changed during inspection: " + path);
    return hash.digest("hex");
  } finally { await file.close(); }
}

async function makePlan(stage, record, phase, signal) {
  const { removed } = generations(record, phase), root = join(stage, record.target), rows = [], links = {};
  if (removed) {
    const observed = await bundleGeneration(root, removed.identity, signal, row => rows.push(row));
    if (!sameGeneration(observed, removed)) throw new Error("Cannot retire an edited app generation");
    for (const row of rows) if (kind(row) !== constants.S_IFDIR && BigInt(row[6]) > 1n && !Object.hasOwn(links, row[1])) {
      links[row[1]] = await linkDigest(join(root, row[0]), row, signal);
    }
  }
  return Buffer.from(JSON.stringify({ stage: record.stage, phase, removed: removed?.stamp ?? null, rows, links }) + "\n");
}

export async function prepareRetirement(stage, record, phase, existing, signal) {
  const data = await makePlan(stage, record, phase, signal), name = ".ec-app-prune-" + phase + "-" + sha(data) + ".json";
  if (existing && existing !== name) throw new Error("Interrupted retirement plan changed");
  const path = join(stage, name), prefix = existing && await readStageFile(path, data.length);
  if (prefix && !prefix.equals(data.subarray(0, prefix.length))) throw new Error("Edited retirement plan retained: " + path);
  const file = await open(path, existing ? constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW : "wx", 0o600);
  try { await file.writeFile(data.subarray(prefix?.length ?? 0)); await file.sync(); } finally { await file.close(); }
  return name;
}

async function matchesRow(path, original, current, links, signal) {
  if (!original || !original.slice(0, 6).every((value, i) => value === current[i])) return false;
  if (kind(current) === constants.S_IFDIR || original.every((value, i) => value === current[i])) return true;
  // Unlinking an alias changes nlink and ctime of its siblings. Check their original bytes as well.
  return BigInt(current[6]) < BigInt(original[6]) && original[7] === current[7] && original[8] === current[8] &&
    typeof links[original[1]] === "string" && await linkDigest(path, current, signal) === links[original[1]];
}

export async function inspectRetirement(stage, destination, record, name, signal) {
  const [, phase, digest] = retirementName.exec(name);
  const { kept, removed } = generations(record, phase), root = join(stage, record.target);
  if (!sameGeneration(await bundleGeneration(destination, kept.identity, signal), kept)) throw new Error("Visible app changed during stage retirement");
  const bytes = await readStageFile(join(stage, name), inventoryLimit(removed));
  if (sha(bytes) !== digest) {
    const full = await makePlan(stage, record, phase, signal);
    if (sha(full) !== digest || bytes.length >= full.length || !bytes.equals(full.subarray(0, bytes.length))) throw new Error("Retirement plan failed verification");
    return { name, phase, partial: true };
  }
  const plan = JSON.parse(bytes), hash = createHash("sha256");
  if (plan.stage !== record.stage || plan.phase !== phase || plan.removed !== (removed?.stamp ?? null) || !Array.isArray(plan.rows) ||
      !plan.links || typeof plan.links !== "object") throw new Error("Retirement plan belongs to a different publication");
  for (const row of plan.rows) hash.update(JSON.stringify(row) + "\n");
  if (removed ? hash.digest("hex") !== removed.stamp : plan.rows.length !== 0) throw new Error("Retirement inventory does not match the reviewed app");
  const expected = new Map(plan.rows.map(row => [row[0], row])), remaining = [];
  const present = await inspectPath(root);
  if (present) {
    if (fileIdentity(present) !== removed?.identity) throw new Error("A different app occupies the staged location");
    await bundleGeneration(root, removed.identity, signal, row => remaining.push(row));
    for (const row of remaining) {
      signal?.throwIfAborted();
      if (!await matchesRow(join(root, row[0]), expected.get(row[0]), row, plan.links, signal)) throw new Error("Changed stage entry retained: " + row[0]);
    }
  }
  return { name, phase, expected, remaining, links: plan.links };
}

/** Only unlink observed, matching entries. rmdir keeps any late arrivals in place. */
export async function removeRetiredEntries(stage, record, plan, signal, checkVisible) {
  const root = join(stage, record.target), depths = [];
  for (const row of plan.remaining) {
    const depth = row[0] ? row[0].split("/").length : 0;
    (depths[depth] ??= []).push(row);
  }
  async function removeOne(row) {
    signal?.throwIfAborted();
    const path = join(root, row[0]), info = await inspectPath(path);
    if (!info) return;
    const parent = row[0] && dirname(row[0]), parentIdentity = row[0] ? plan.expected.get(parent === "." ? "" : parent)[1] : record.stage;
    if (fileIdentity(await inspectPath(dirname(path))) !== parentIdentity ||
        !await matchesRow(path, plan.expected.get(row[0]), entryWitness(row[0], info), plan.links, signal)) {
      throw new Error("Changed stage entry retained: " + (row[0] || basename(path)));
    }
    if (info.isDirectory()) await rmdir(path); else await unlink(path);
  }
  for (const level of depths.reverse()) for (let at = 0; at < level.length; at += 24) {
    await checkVisible();
    const settled = await Promise.allSettled(level.slice(at, at + 24).map(removeOne));
    const failure = settled.find(item => item.status === "rejected");
    if (failure) throw failure.reason;
  }
}
