import type { DatabaseSync } from "node:sqlite";
import { DaemonRequestError } from "./request-error.js";
import { installationIdPattern, installationSummary, recordedMembership, type ToolkitInstallation } from "./toolkit-installations.js";
import { storedUpgrade, type ToolkitUpgrade } from "./toolkit-upgrade.js";
import { checkpointBytes } from "./toolkit-checkpoint.js";

export type ToolkitRollback = ToolkitUpgrade & { restoresInstallationId: string };
export interface ToolkitRollbackPoint {
  installationId: string; previousInstallationId: string; rootId: string; status: ToolkitInstallation["status"];
  toolkitRevision: string; definitionsRevision: string; packageCount: number; retained: boolean; definitionBytes: number;
}
interface RollbackLineage {
  installationId: string;
  status: ToolkitInstallation["status"];
  rootId: string;
  toolkitRevision: string;
  definitionsRevision: string;
  packageCount: number;
}
export interface RollbackTarget extends RollbackLineage {
  members: { id: string; digest: string }[];
}

/** The indexed relationship is sufficient for displaying metadata. Mutations also verify its receipt and members. */
function rollbackLineage(db: DatabaseSync, id: string): RollbackLineage {
  const current = installationSummary(db, id);
  if (!current) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='toolkit_upgrades'").get();
  const links = exists ? db.prepare(`SELECT u.previous_id, prior.status,prior.root_id,prior.revision,prior.definitions,prior.package_count
    FROM toolkit_upgrades u LEFT JOIN toolkit_installations prior ON prior.id=u.previous_id WHERE u.successor_id=? LIMIT 2`).all(id) : [];
  if (!links.length) throw new DaemonRequestError(404, "Installation has no recorded upgrade predecessor: " + id);
  if (links.length !== 1) throw new DaemonRequestError(503, "Installation has ambiguous upgrade predecessors: " + id);
  const row = links[0], previousId = String(row.previous_id);
  if (previousId === id || !installationIdPattern.test(previousId) || row.root_id !== current.rootId || row.status !== "superseded" ||
      typeof row.revision !== "string" || !/^[a-f0-9]{64}$/.test(row.revision) || typeof row.definitions !== "string" || !/^[a-f0-9]{64}$/.test(row.definitions) ||
      typeof row.package_count !== "number" || !Number.isSafeInteger(row.package_count) || row.package_count < 1) {
    throw new DaemonRequestError(503, "Invalid upgrade predecessor for " + id);
  }
  return { installationId: previousId, rootId: current.rootId, status: current.status, toolkitRevision: row.revision, definitionsRevision: row.definitions, packageCount: row.package_count };
}

function verifyLink(db: DatabaseSync, id: string): RollbackLineage {
  const lineage = rollbackLineage(db, id), upgrade = storedUpgrade(db, lineage.installationId);
  if (!upgrade || upgrade.installationId !== id) throw new DaemonRequestError(503, "Cannot verify the upgrade predecessor for " + id);
  return lineage;
}

function withMembers(db: DatabaseSync, lineage: RollbackLineage): RollbackTarget {
  const previous = recordedMembership(db, lineage.installationId);
  return { ...lineage, members: previous.members.map(({ id, digest }) => ({ id, digest })) };
}

export function rollbackTarget(db: DatabaseSync, id: string): RollbackTarget {
  return withMembers(db, verifyLink(db, id));
}

export function rollbackHistory(db: DatabaseSync, id: string): { target: RollbackLineage; successor: ToolkitUpgrade } | { target: RollbackTarget; successor?: undefined } {
  const lineage = verifyLink(db, id), successor = storedUpgrade(db, id);
  return successor ? { target: lineage, successor } : { target: withMembers(db, lineage) };
}

export function matchesRollback(result: ToolkitUpgrade, target: RollbackLineage): boolean {
  return (!result.restoresInstallationId || result.restoresInstallationId === target.installationId) && result.rootId === target.rootId &&
    result.toolkitRevision === target.toolkitRevision && result.definitionsRevision === target.definitionsRevision;
}

export function rollbackPointInfo(db: DatabaseSync, id: string, verify = false): ToolkitRollbackPoint {
  const target = verify ? rollbackTarget(db, id) : rollbackLineage(db, id), bytes = checkpointBytes(db, id, target);
  return { installationId: id, previousInstallationId: target.installationId, rootId: target.rootId, status: target.status,
    toolkitRevision: target.toolkitRevision, definitionsRevision: target.definitionsRevision, packageCount: target.packageCount,
    retained: bytes !== undefined, definitionBytes: bytes ?? 0 };
}
