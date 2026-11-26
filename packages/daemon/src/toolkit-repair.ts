import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { sha256Hex } from "@everything-connect/ir";
import { DaemonRequestError } from "./request-error.js";
import { membershipEvidence, verifyMembership, type RecordedMember, type ToolkitInstallation } from "./toolkit-installations.js";
import { observedMemberEdits } from "./toolkit-membership-observation.js";

interface MemberCorrection { packageId: string; action: "restore" | "correct" | "remove" }
export interface InstallationVerification {
  installationId: string;
  rootId: string;
  installationStatus: ToolkitInstallation["status"];
  verification: "ownership-digest" | "legacy-membership";
  status: "verified" | "repairable" | "unrecoverable";
  expectedCount: number;
  observedCount: number;
  changes: MemberCorrection[];
  planRevision: string;
  repaired: boolean;
  detail?: string;
}
interface Edit extends MemberCorrection { before?: RecordedMember }
type Evidence = NonNullable<ReturnType<typeof membershipEvidence>>;
const byId = (a: RecordedMember, b: RecordedMember) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

function membershipProblem(id: string, header: Evidence, members: RecordedMember[]): string | undefined {
  try { verifyMembership(id, header, members); }
  catch (error) {
    if (error instanceof DaemonRequestError && error.status === 503) return error.message;
    throw error;
  }
}

export function inspectMembership(db: DatabaseSync, id: string): { report: InstallationVerification; edits: Edit[] } {
  const receipt = membershipEvidence(db, id);
  if (!receipt) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
  const observations = observedMemberEdits(db, id);
  const rows = (members: typeof observations) => members.map(m => [m.id, m.digest, m.added, m.origin]);
  const planRevision = sha256Hex(JSON.stringify(["membership-repair/1", id, receipt.rootId, receipt.status, receipt.toolkitRevision,
    receipt.definitions, receipt.ownership, receipt.addedCount, receipt.packageCount, rows(receipt.members), rows(observations)]));
  const report: InstallationVerification = {
    installationId: id, rootId: receipt.rootId, installationStatus: receipt.status,
    verification: receipt.ownership === null ? "legacy-membership" : "ownership-digest", status: "verified",
    expectedCount: receipt.packageCount, observedCount: receipt.members.length, changes: [], planRevision, repaired: false,
  };
  const edits: Edit[] = [];
  const currentProblem = membershipProblem(id, receipt, receipt.members);
  const scoped = observations.filter(m => m.id !== "");
  if (!currentProblem && !scoped.length) return { report, edits };
  const projected = new Map(receipt.members.map(m => [m.id.toLowerCase(), m]));
  let invalidObservation = false;
  for (const observed of scoped) {
    const key = observed.id.toLowerCase(), current = projected.get(key);
    if (observed.digest === null) {
      if (observed.added !== null || observed.origin !== null) invalidObservation = true;
      if (current) { edits.push({ packageId: current.id, action: "remove" }); projected.delete(key); }
    } else {
      if (observed.added !== 0 && observed.added !== 1) { invalidObservation = true; continue; }
      const before = { id: observed.id, digest: observed.digest, added: observed.added, origin: observed.origin };
      if (!current || current.id !== before.id || current.digest !== before.digest || current.added !== before.added || current.origin !== before.origin) {
        edits.push({ packageId: before.id, action: current ? "correct" : "restore", before });
        projected.set(key, before);
      }
    }
  }
  report.changes = edits.map(({ packageId, action }) => ({ packageId, action }));
  const matched = !invalidObservation && edits.length > 0 && !membershipProblem(id, receipt, [...projected.values()].sort(byId));
  if (matched && receipt.status === "active" && (receipt.ownership !== null || scoped.length === observations.length)) report.status = "repairable";
  else {
    report.status = "unrecoverable";
    report.detail = receipt.status !== "active" ? "Historical installation records cannot be rewritten" :
      "Available observations cannot reconstruct the complete recorded membership" + (currentProblem ? ". " + currentProblem : "");
  }
  return { report, edits };
}

export async function repairMembership(db: DatabaseSync, id: string, expected: string, signal?: AbortSignal): Promise<InstallationVerification> {
  const { report, edits } = inspectMembership(db, id);
  if (report.status === "verified") return report;
  if (report.planRevision !== expected) throw new DaemonRequestError(412, "Installation membership changed since preview");
  if (report.status !== "repairable") throw new DaemonRequestError(409, report.detail ?? "Insufficient evidence to repair installation membership");
  const remove = db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id=?");
  const put = db.prepare("INSERT INTO toolkit_members (package_id,digest,added,origin_id,installation_id) VALUES (?,?,?,?,?)");
  const correct = db.prepare("UPDATE toolkit_members SET package_id=?,digest=?,added=?,origin_id=? WHERE installation_id=? AND package_id=?");
  let lastYield = performance.now();
  for (const { packageId, action, before } of edits) {
    if (performance.now() - lastYield >= 12) { await yieldToLoop(); lastYield = performance.now(); }
    signal?.throwIfAborted();
    const change = before ? (action === "restore" ? put.run(before.id, before.digest, before.added, before.origin, id) :
      correct.run(before.id, before.digest, before.added, before.origin, id, packageId)) : remove.run(id, packageId);
    if (change.changes !== 1) throw new DaemonRequestError(412, "Installation member changed before repair: " + packageId);
  }
  const result = inspectMembership(db, id).report;
  if (result.status !== "verified") throw new DaemonRequestError(503, "Repaired membership did not match its original receipt");
  // A verified repair can release an old writer's unscoped marker as part of the same commit.
  db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=? AND package_id=''").run(id);
  return { ...result, repaired: true, changes: report.changes, planRevision: report.planRevision };
}
