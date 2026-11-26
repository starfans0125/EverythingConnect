import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { DaemonRequestError } from "./request-error.js";
import { membershipCheck, membershipHeader, membershipRows, type MembershipHeader, type ToolkitInstallation } from "./toolkit-installations.js";
import { ensureMembershipGuards, membershipObservationReady, observedMemberEdits, reconstructedMembers } from "./toolkit-membership-observation.js";
import { MembershipRowsDigest, scanMembershipRows as scan } from "./toolkit-membership-digest.js";
import { sourceCorrections, type MembershipSource, type MemberEdit } from "./toolkit-repair-source.js";
import { readRepairReceipt, recordSuccessfulRepair, repairReference, type RepairReference } from "./toolkit-repair-log.js";
import { backupCorrections, matchBackup, type InstallationMembershipBackup, type MembershipBackupEvidence } from "./toolkit-membership-backup.js";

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
  repairReceipt?: RepairReference;
  alreadyRepaired?: true;
  originalToolkit?: { toolkitRevision: string; matchedDefinitions: number; usedForRepair: boolean };
  membershipBackup?: MembershipBackupEvidence;
  detail?: string;
}
interface Inspection { report: InstallationVerification; edits: MemberEdit[] }
interface MembershipEvidence { source?: MembershipSource; backup?: InstallationMembershipBackup }

async function inspectLocalMembership(db: DatabaseSync, id: string, receipt: MembershipHeader & { status: ToolkitInstallation["status"]; generation: string | null },
  signal?: AbortSignal): Promise<Inspection> {
  const plan = new MembershipRowsDigest(["membership-repair/1", id, receipt.rootId, receipt.status, receipt.toolkitRevision,
    receipt.definitions, receipt.ownership, receipt.addedCount, receipt.packageCount]);
  const current = membershipCheck(id, receipt);
  const observedCount = await scan(membershipRows(db, id), row => {
    current.add(row); plan.add([row.id, row.digest, row.added, row.origin]);
  }, signal);
  plan.nextList();
  const currentProblem = current.problem(), sealedAndIntact = !currentProblem && receipt.ownership !== null;
  const edits: MemberEdit[] = [];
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
  if (receipt.generation !== null) {
    if (typeof receipt.generation !== "string" || !/^[0-9a-f]{32}$/.test(receipt.generation)) throw new DaemonRequestError(503, "Invalid installation membership generation: " + id);
    plan.nextList(); plan.add(["generation", receipt.generation]);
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

export async function inspectMembership(db: DatabaseSync, id: string, signal?: AbortSignal, { source, backup }: MembershipEvidence = {}): Promise<Inspection> {
  const header = membershipHeader(db, id);
  if (!header) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
  if (source && (source.rootId !== header.rootId || source.toolkitRevision !== header.toolkitRevision ||
      source.members.length !== header.packageCount || source.definitionsRevision !== header.definitions)) {
    throw new DaemonRequestError(409, "Original toolkit does not match the manifest and definitions recorded for " + id);
  }
  if (backup) matchBackup(id, header, backup.header);
  const result = await inspectLocalMembership(db, id, header, signal);
  if (!source && !backup) return result;
  const { report } = result;
  if (source) report.originalToolkit = { toolkitRevision: source.toolkitRevision, matchedDefinitions: source.members.length, usedForRepair: false };
  if (backup) report.membershipBackup = { backupRevision: backup.backupRevision, matchedMembers: backup.header.packageCount, usedForRepair: false };
  if (report.status === "unrecoverable" && header.status === "active") {
    const recovered = backup ? await backupCorrections(db, id, backup, signal) : source && await sourceCorrections(db, id, header, source, signal);
    if (recovered?.length) {
      result.edits = recovered; report.changes = recovered.map(({ action, packageId }) => ({ packageId, action }));
      report.status = "repairable"; delete report.detail;
      if (report.membershipBackup) report.membershipBackup.usedForRepair = true;
      else if (report.originalToolkit) report.originalToolkit.usedForRepair = true;
    } else if (source) report.detail = "Original definitions match, but the recorded ownership cannot be reconstructed from available evidence";
  }
  const prefix = source ? ["membership-source/1", report.planRevision, source.rootId, source.toolkitRevision, source.definitionsRevision, report.status] :
    ["membership-backup/1", report.planRevision, report.status];
  if (backup) prefix.push(backup.backupRevision);
  const plan = new MembershipRowsDigest(prefix);
  await scan(report.changes, edit => plan.add([edit.action, edit.packageId]), signal);
  report.planRevision = plan.finish();
  return result;
}

export async function repairMembership(db: DatabaseSync, id: string, expected: string, signal?: AbortSignal, evidence?: MembershipEvidence): Promise<InstallationVerification> {
  const replay = await replayMembershipRepair(db, id, expected, signal);
  if (replay) return replay;
  const { report, edits } = await inspectMembership(db, id, signal, evidence);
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
  const onlyMarkers = (report.originalToolkit?.usedForRepair || report.membershipBackup?.usedForRepair) && result.verification === "ownership-digest" && result.status === "repairable" &&
    result.changes.length > 0 && result.changes.every(edit => edit.action === "clear");
  if (result.status !== "verified" && !onlyMarkers) throw new DaemonRequestError(503, "Repaired membership did not match its original receipt");
  // Only after verifying all rows may the same transaction release this installation's superseded observations.
  db.prepare("DELETE FROM toolkit_member_edits WHERE installation_id=?").run(id);
  const repairReceipt = recordSuccessfulRepair(db, report, result);
  return { ...result, status: "verified", repaired: true, changes: report.changes, planRevision: report.planRevision, repairReceipt,
    ...(report.originalToolkit && { originalToolkit: report.originalToolkit }), ...(report.membershipBackup && { membershipBackup: report.membershipBackup }) };
}

export async function replayMembershipRepair(db: DatabaseSync, id: string, plan: string, signal?: AbortSignal,
  verifyAbsence = false): Promise<InstallationVerification | undefined> {
  const committed = await readRepairReceipt(db, id, plan, signal, verifyAbsence ? "verify-absence" : "continue-with-live-check");
  if (!committed) return;
  const { report } = await inspectMembership(db, id, signal);
  if (report.status !== "verified") throw new DaemonRequestError(412, "Earlier repair committed; the current membership requires a new preview", id);
  return { ...report, alreadyRepaired: true, repairReceipt: repairReference(committed) };
}
