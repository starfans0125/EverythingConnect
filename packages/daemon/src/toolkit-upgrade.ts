import type { DatabaseSync } from "node:sqlite";
import { canonicalJson, sha256Hex, type ConnectPackage } from "@everything-connect/ir";
import { z } from "zod";
import { DaemonRequestError } from "./request-error.js";
import { classifyRemoval, removalSchema, type RemovalMember } from "./toolkit-removal.js";
import { retainedPreviousSchema } from "./toolkit-checkpoint.js";

const delta = z.object({ id: z.string(), fromVersion: z.string(), toVersion: z.string(), addedCapabilities: z.array(z.string()),
  changedCapabilities: z.array(z.string()), removedCapabilities: z.array(z.string()), enabledProtocols: z.array(z.string()), disabledProtocols: z.array(z.string()) });
const upgradeSchema = z.object({
  fromInstallationId: z.uuid(), installationId: z.uuid().optional(), rootId: z.string(), fromToolkitRevision: z.string(), toolkitRevision: z.string(),
  definitionsRevision: z.string(), beforeRevision: z.string(), revision: z.string(), planRevision: z.string(), applied: z.boolean(), alreadyApplied: z.literal(true).optional(),
  restoresInstallationId: z.uuid().optional(), rollbackPoint: retainedPreviousSchema.optional(), added: z.array(z.string()), updated: z.array(delta), reused: z.array(z.string()),
  removed: removalSchema.shape.removed, retained: removalSchema.shape.retained, missing: removalSchema.shape.missing,
});
export type ToolkitUpgrade = z.infer<typeof upgradeSchema>;
export type UpgradePlan = Omit<ToolkitUpgrade, "planRevision" | "applied" | "alreadyApplied" | "installationId">;
export const upgradeDigest = (plan: UpgradePlan): string => sha256Hex(JSON.stringify([
  plan.fromInstallationId, plan.rootId, plan.fromToolkitRevision, plan.toolkitRevision, plan.definitionsRevision, plan.beforeRevision, plan.revision, plan.added,
  plan.updated.map(c => [c.id, c.fromVersion, c.toVersion, c.addedCapabilities, c.changedCapabilities, c.removedCapabilities, c.enabledProtocols, c.disabledProtocols]),
  plan.reused, plan.removed, plan.retained.map(item => [item.id, item.reason, item.requiredBy]), plan.missing,
  ...(plan.rollbackPoint ? [[plan.rollbackPoint.previousInstallationId, plan.rollbackPoint.definitionsRevision, plan.rollbackPoint.packageCount]] : []),
  ...(plan.restoresInstallationId ? [["rollback", plan.restoresInstallationId]] : []),
]));

interface CatalogEntry { imported?: true; pkg?: ConnectPackage }
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const protocols = ["acp", "cli", "mcp", "openapi"] as const;
function capabilityDelta(old: ConnectPackage, next: ConnectPackage): z.infer<typeof delta> {
  const prior = new Map(old.capabilities.map(cap => [cap.id, cap])), ids = new Set(next.capabilities.map(cap => cap.id));
  const changedCapabilities: string[] = [], addedCapabilities: string[] = [];
  const contextChanged = canonicalJson([old.irVersion, old.sessionStrategy, old.sourceType, old.targetApp ?? null, old.metadata ?? null]) !==
    canonicalJson([next.irVersion, next.sessionStrategy, next.sourceType, next.targetApp ?? null, next.metadata ?? null]);
  for (const cap of next.capabilities) {
    const before = prior.get(cap.id);
    if (!before) addedCapabilities.push(cap.id);
    else if (contextChanged || canonicalJson(before) !== canonicalJson(cap)) changedCapabilities.push(cap.id);
  }
  return { id: old.id, fromVersion: old.version, toVersion: next.version,
    addedCapabilities: addedCapabilities.sort(), changedCapabilities: changedCapabilities.sort(), removedCapabilities: [...prior.keys()].filter(id => !ids.has(id)).sort(),
    enabledProtocols: protocols.filter(p => !old.exposedProtocols[p] && next.exposedProtocols[p]),
    disabledProtocols: protocols.filter(p => old.exposedProtocols[p] && !next.exposedProtocols[p]) };
}

/** Follow old call edges backwards: changing an unrelated capability in a referenced package is safe. */
function checkSurvivingWorkflows(files: ReadonlyMap<string, CatalogEntry>, owned: ReadonlySet<string>, updates: ToolkitUpgrade["updated"]): void {
  const pending = updates.flatMap(update => [...update.changedCapabilities, ...update.removedCapabilities].map(cap => update.id + ":" + cap));
  if (!pending.length) return;
  const callers = new Map<string, { owner: string; capability: string }[]>();
  for (const entry of files.values()) {
    const pkg = entry.pkg;
    if (!pkg) continue;
    for (const cap of pkg.capabilities) if (cap.binding.type === "pipeline") {
      for (const step of cap.binding.steps) {
        const key = (step.packageId ?? pkg.id) + ":" + step.capabilityId;
        const list = callers.get(key) ?? [];
        list.push({ owner: pkg.id, capability: pkg.id + ":" + cap.id }); callers.set(key, list);
      }
    }
  }
  const seen = new Set(pending);
  for (let i = 0; i < pending.length; i++) for (const caller of callers.get(pending[i]) ?? []) {
    if (!owned.has(caller.owner)) throw new DaemonRequestError(409, "Upgrade would change a capability used by " + caller.capability + ": " + pending[i]);
    if (!seen.has(caller.capability)) { seen.add(caller.capability); pending.push(caller.capability); }
  }
}

export function classifyUpgrade(members: RemovalMember[], incoming: readonly ConnectPackage[], files: ReadonlyMap<string, CatalogEntry>,
  quarantine: ReadonlyMap<string, unknown>, revisionOf: (pkg: ConnectPackage) => string) {
  const owned = new Set<string>(), original = new Map(members.map(member => [member.id, member]));
  for (const member of members) {
    const record = files.get(member.id + ".json");
    if (record?.imported && record.pkg && !quarantine.has(member.id + ".json") && member.origin && member.origin === member.currentOrigin &&
        !member.sharedWith && member.digest === revisionOf(record.pkg)) owned.add(member.id);
  }
  const projected = new Map(files), occupied = new Set([...files.keys()].map(name => name.toLowerCase()));
  const quarantined = new Set([...quarantine.keys()].map(name => name.toLowerCase()));
  const added: string[] = [], reused: string[] = [], updated: ToolkitUpgrade["updated"] = [];
  for (const pkg of incoming) {
    const filename = pkg.id + ".json", entry = files.get(filename);
    if (quarantined.has(filename.toLowerCase()) || (!entry && occupied.has(filename.toLowerCase()))) throw new DaemonRequestError(409, "Upgrade conflicts with a registered file: " + pkg.id);
    if (!entry) added.push(pkg.id);
    else if (entry.pkg && revisionOf(entry.pkg) === revisionOf(pkg)) reused.push(pkg.id);
    else {
      const shared = original.get(pkg.id)?.sharedWith;
      if (shared) throw new DaemonRequestError(409, "Package is shared with installation " + shared + ": " + pkg.id);
      if (!owned.has(pkg.id) || !entry.pkg) throw new DaemonRequestError(409, "Upgrade would replace an existing or edited package: " + pkg.id);
      updated.push(capabilityDelta(entry.pkg, pkg));
    }
    projected.set(filename, { ...entry, pkg });
  }
  updated.sort(byId);
  checkSurvivingWorkflows(files, owned, updated);
  const incomingIds = new Set(incoming.map(pkg => pkg.id));
  const retired = classifyRemoval(members.filter(item => !incomingIds.has(item.id)), projected, quarantine, revisionOf);
  return { added: added.sort(), reused: reused.sort(), updated, ...retired };
}

export function storedUpgrade(db: DatabaseSync, id: string): ToolkitUpgrade | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='toolkit_upgrades'").get()) return;
  const row = db.prepare(`SELECT u.outcome,u.successor_id, old.root_id, old.revision AS prior, old.status, old.definitions AS prior_definitions,
    old.package_count AS prior_count, next.revision, next.root_id AS next_root, next.definitions
    FROM toolkit_upgrades u LEFT JOIN toolkit_installations old ON old.id=u.previous_id
    LEFT JOIN toolkit_installations next ON next.id=u.successor_id WHERE u.previous_id=?`).get(id);
  if (!row) return;
  try {
    const saved = upgradeSchema.parse(JSON.parse(String(row.outcome)));
    if (saved.restoresInstallationId && !db.prepare(`SELECT 1 FROM toolkit_upgrades link JOIN toolkit_installations prior ON prior.id=link.previous_id
      WHERE link.previous_id=? AND link.successor_id=? AND prior.root_id=? AND prior.revision=? AND prior.definitions=?`)
      .get(saved.restoresInstallationId, id, saved.rootId, saved.toolkitRevision, saved.definitionsRevision)) throw new Error();
    if (saved.rollbackPoint && (saved.rollbackPoint.previousInstallationId !== id || saved.rollbackPoint.definitionsRevision !== row.prior_definitions ||
        saved.rollbackPoint.packageCount !== row.prior_count)) throw new Error();
    if (!saved.applied || !saved.installationId || saved.installationId === id || saved.fromInstallationId !== id || saved.installationId !== row.successor_id ||
        row.status !== "superseded" || saved.rootId !== row.root_id || saved.rootId !== row.next_root || saved.fromToolkitRevision !== row.prior ||
        saved.toolkitRevision !== row.revision || saved.definitionsRevision !== row.definitions || saved.planRevision !== upgradeDigest(saved)) throw new Error();
    return { ...saved, alreadyApplied: true };
  } catch { throw new DaemonRequestError(503, "Cannot read the committed upgrade receipt for " + id); }
}

export function saveUpgrade(db: DatabaseSync, result: ToolkitUpgrade, successor: string): ToolkitUpgrade {
  db.exec("CREATE TABLE IF NOT EXISTS toolkit_upgrades (previous_id TEXT PRIMARY KEY, successor_id TEXT NOT NULL, outcome TEXT NOT NULL)");
  db.exec("CREATE INDEX IF NOT EXISTS toolkit_upgrade_successors ON toolkit_upgrades(successor_id,previous_id)");
  const outcome = { ...result, installationId: successor, applied: true };
  const inserted = db.prepare(`INSERT INTO toolkit_upgrades (previous_id,successor_id,outcome)
    SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM toolkit_upgrades WHERE successor_id=?)`).run(result.fromInstallationId, successor, JSON.stringify(outcome), successor);
  if (inserted.changes !== 1) throw new DaemonRequestError(503, "Successor installation already has a recorded predecessor");
  return outcome;
}
