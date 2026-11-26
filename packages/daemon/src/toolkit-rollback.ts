import type { DatabaseSync } from "node:sqlite";
import { DaemonRequestError } from "./request-error.js";
import { installationSummary, recordedMembership, type ToolkitInstallation } from "./toolkit-installations.js";
import { storedUpgrade, type ToolkitUpgrade } from "./toolkit-upgrade.js";
import { checkpointBytes } from "./toolkit-checkpoint.js";

export type ToolkitRollback = ToolkitUpgrade & { restoresInstallationId: string };
export interface ToolkitRollbackPoint {
  installationId: string; previousInstallationId: string; rootId: string; status: ToolkitInstallation["status"];
  toolkitRevision: string; definitionsRevision: string; packageCount: number; retained: boolean; definitionBytes: number;
}
export interface RollbackTarget {
  installationId: string;
  status: ToolkitInstallation["status"];
  rootId: string;
  toolkitRevision: string;
  definitionsRevision: string;
  members: { id: string; digest: string }[];
}

/** An installation can restore only the verified predecessor that actually published it. */
export function rollbackTarget(db: DatabaseSync, id: string): RollbackTarget {
  const current = installationSummary(db, id);
  if (!current) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='toolkit_upgrades'").get();
  const links = exists ? db.prepare("SELECT previous_id FROM toolkit_upgrades WHERE successor_id=? LIMIT 2").all(id) : [];
  if (!links.length) throw new DaemonRequestError(404, "Installation has no recorded upgrade predecessor: " + id);
  if (links.length !== 1) throw new DaemonRequestError(503, "Installation has ambiguous upgrade predecessors: " + id);
  const previousId = String(links[0].previous_id), upgrade = storedUpgrade(db, previousId);
  if (!upgrade || upgrade.installationId !== id) throw new DaemonRequestError(503, "Cannot verify the upgrade predecessor for " + id);
  const previous = recordedMembership(db, previousId);
  return { installationId: previousId, status: current.status, rootId: previous.rootId, toolkitRevision: previous.toolkitRevision, definitionsRevision: previous.definitions,
    members: previous.members.map(({ id, digest }) => ({ id, digest })) };
}

export function matchesRollback(result: ToolkitUpgrade, target: RollbackTarget): boolean {
  return result.rootId === target.rootId && result.toolkitRevision === target.toolkitRevision && result.definitionsRevision === target.definitionsRevision;
}

export function rollbackPointInfo(db: DatabaseSync, id: string): ToolkitRollbackPoint {
  const target = rollbackTarget(db, id), bytes = checkpointBytes(db, id, target);
  return { installationId: id, previousInstallationId: target.installationId, rootId: target.rootId, status: target.status,
    toolkitRevision: target.toolkitRevision, definitionsRevision: target.definitionsRevision, packageCount: target.members.length,
    retained: bytes !== undefined, definitionBytes: bytes ?? 0 };
}
