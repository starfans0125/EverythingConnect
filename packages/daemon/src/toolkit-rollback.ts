import type { DatabaseSync } from "node:sqlite";
import { DaemonRequestError } from "./request-error.js";
import { installationSummary, recordedMembership } from "./toolkit-installations.js";
import { storedUpgrade, type ToolkitUpgrade } from "./toolkit-upgrade.js";

export type ToolkitRollback = ToolkitUpgrade & { restoresInstallationId: string };
export interface RollbackTarget {
  installationId: string;
  rootId: string;
  toolkitRevision: string;
  definitionsRevision: string;
  members: { id: string; digest: string }[];
}

/** An installation can restore only the verified predecessor that actually published it. */
export function rollbackTarget(db: DatabaseSync, id: string): RollbackTarget {
  if (!installationSummary(db, id)) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='toolkit_upgrades'").get();
  const links = exists ? db.prepare("SELECT previous_id FROM toolkit_upgrades WHERE successor_id=? LIMIT 2").all(id) : [];
  if (!links.length) throw new DaemonRequestError(404, "Installation has no recorded upgrade predecessor: " + id);
  if (links.length !== 1) throw new DaemonRequestError(503, "Installation has ambiguous upgrade predecessors: " + id);
  const previousId = String(links[0].previous_id), upgrade = storedUpgrade(db, previousId);
  if (!upgrade || upgrade.installationId !== id) throw new DaemonRequestError(503, "Cannot verify the upgrade predecessor for " + id);
  const previous = recordedMembership(db, previousId);
  return { installationId: previousId, rootId: previous.rootId, toolkitRevision: previous.toolkitRevision, definitionsRevision: previous.definitions,
    members: previous.members.map(({ id, digest }) => ({ id, digest })) };
}

export function matchesRollback(result: ToolkitUpgrade, target: RollbackTarget): boolean {
  return result.rootId === target.rootId && result.toolkitRevision === target.toolkitRevision && result.definitionsRevision === target.definitionsRevision;
}
