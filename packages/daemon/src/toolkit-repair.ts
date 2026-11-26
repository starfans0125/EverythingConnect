import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { DaemonRequestError } from "./request-error.js";
import { membershipCheck, membershipHeader, membershipRows, type RecordedMember, type ToolkitInstallation } from "./toolkit-installations.js";
import { ensureMembershipGuards, membershipObservationReady, observedMemberEdits, reconstructedMembers } from "./toolkit-membership-observation.js";
import { MembershipRowsDigest } from "./toolkit-membership-digest.js";

interface MemberCorrection { packageId: string; action: "restore" | "correct" | "remove" | "clear" }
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
type Edit = { packageId: string; action: "restore" | "correct"; before: RecordedMember } | { packageId: string; action: "remove" | "clear" };
async function scan<T>(rows: Iterable<T>, visit: (row: T) => void, signal?: AbortSignal): Promise<number> {
  let count = 0, lastYield = performance.now();
  signal?.throwIfAborted();
  for (const row of rows) {
    visit(row); count++;
    if (count % 128 === 0 || performance.now() - lastYield >= 12) {
      await yieldToLoop(); signal?.throwIfAborted(); lastYield = performance.now();
    }
  }
  return count;
}

export async function inspectMembership(db: DatabaseSync, id: string, signal?: AbortSignal): Promise<{ report: InstallationVerification; edits: Edit[] }> {
  const receipt = membershipHeader(db, id);
  if (!receipt) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
  const plan = new MembershipRowsDigest(["membership-repair/1", id, receipt.rootId, receipt.status, receipt.toolkitRevision,
    receipt.definitions, receipt.ownership, receipt.addedCount, receipt.packageCount]);
  const current = membershipCheck(id, receipt);
  const observedCount = await scan(membershipRows(db, id), row => {
    current.add(row); plan.add([row.id, row.digest, row.added, row.origin]);
  }, signal);
  plan.nextList();
  const currentProblem = current.problem(), sealedAndIntact = !currentProblem && receipt.ownership !== null;
  const edits: Edit[] = [];
  let scoped = false, unscoped = false, invalidObservation = false;
  await scan(observedMemberEdits(db, id), observed => {
    plan.add([observed.id, observed.digest, observed.added, observed.origin]);
    if (observed.id === "") { unscoped = true; return; }
    scoped = true;
    if (sealedAndIntact) {
      // The original receipt independently proves the current rows. Only the contradictory edit marker needs correction.
      edits.push({ packageId: observed.id, action: "clear" }); return;
    }
    if (observed.digest === null) {
      if (observed.added !== null || observed.origin !== null) invalidObservation = true;
      if (observed.currentId !== null) edits.push({ packageId: observed.currentId, action: "remove" });
    } else {
      if (observed.added !== 0 && observed.added !== 1) { invalidObservation = true; return; }
      const before = { id: observed.id, digest: observed.digest, added: observed.added, origin: observed.origin };
      if (observed.currentId !== before.id || observed.currentDigest !== before.digest || observed.currentAdded !== before.added || observed.currentOrigin !== before.origin) {
        edits.push({ packageId: before.id, action: observed.currentId === null ? "restore" : "correct", before });
      }
    }
  }, signal);
  if (sealedAndIntact && edits.length) {
    // Earlier clients could not repair contradictory markers. Require a preview that includes this action.
    plan.nextList();
    for (const item of edits) plan.add([item.action, item.packageId]);
  }
  const incompleteLegacyGuards = receipt.ownership === null && scoped && !unscoped && !membershipObservationReady(db);
  if (incompleteLegacyGuards) {
    plan.nextList(); plan.add(["incomplete-observation-schema"]);
  }
  const report: InstallationVerification = {
    installationId: id, rootId: receipt.rootId, installationStatus: receipt.status,
    verification: receipt.ownership === null ? "legacy-membership" : "ownership-digest", status: "verified", repaired: false,
    expectedCount: receipt.packageCount, observedCount, changes: edits.map(({ packageId, action }) => ({ packageId, action })), planRevision: plan.finish(),
  };
  if (!currentProblem && !scoped) return { report, edits };
  if (sealedAndIntact && receipt.status === "active") { report.status = "repairable"; return { report, edits }; }
  if (!invalidObservation && edits.length && receipt.status === "active" && (receipt.ownership !== null || (!unscoped && !incompleteLegacyGuards))) {
    const candidate = membershipCheck(id, receipt);
    await scan(reconstructedMembers(db, id), candidate.add, signal);
    if (!candidate.problem()) { report.status = "repairable"; return { report, edits }; }
  }
  report.status = "unrecoverable";
  report.detail = receipt.status !== "active" ? "Historical installation records cannot be rewritten" :
    incompleteLegacyGuards ? "Original legacy ownership cannot be verified across an incomplete observation schema" :
      "Available observations cannot reconstruct the complete recorded membership" + (currentProblem ? ". " + currentProblem : "");
  return { report, edits };
}

export async function repairMembership(db: DatabaseSync, id: string, expected: string, signal?: AbortSignal): Promise<InstallationVerification> {
  const { report, edits } = await inspectMembership(db, id, signal);
  if (report.status === "verified") return report;
  if (report.planRevision !== expected) throw new DaemonRequestError(412, "Installation membership changed since preview");
  if (report.status !== "repairable") throw new DaemonRequestError(409, report.detail ?? "Insufficient evidence to repair installation membership");
  ensureMembershipGuards(db);
  const clear = db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=? AND package_id=?");
  const remove = db.prepare("DELETE FROM toolkit_members WHERE installation_id=? AND package_id=?");
  const put = db.prepare("INSERT INTO toolkit_members (package_id,digest,added,origin_id,installation_id) VALUES (?,?,?,?,?)");
  const correct = db.prepare("UPDATE toolkit_members SET package_id=?,digest=?,added=?,origin_id=? WHERE installation_id=? AND package_id=?");
  let lastYield = performance.now();
  for (const edit of edits) {
    if (performance.now() - lastYield >= 12) { await yieldToLoop(); lastYield = performance.now(); }
    signal?.throwIfAborted();
    let changes;
    if ("before" in edit) {
      const { before } = edit;
      changes = edit.action === "restore" ? put.run(before.id, before.digest, before.added, before.origin, id).changes :
        correct.run(before.id, before.digest, before.added, before.origin, id, edit.packageId).changes;
    } else {
      const statement = edit.action === "clear" ? clear : remove;
      changes = statement.run(id, edit.packageId).changes;
    }
    if (changes !== 1) throw new DaemonRequestError(412, "Installation member changed before repair: " + edit.packageId);
  }
  const { report: result } = await inspectMembership(db, id, signal);
  if (result.status !== "verified") throw new DaemonRequestError(503, "Repaired membership did not match its original receipt");
  // A verified repair can release an old writer's unscoped marker as part of the same commit.
  db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=? AND package_id=''").run(id);
  return { ...result, repaired: true, changes: report.changes, planRevision: report.planRevision };
}
