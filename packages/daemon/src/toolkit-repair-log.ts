import type { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "@everything-connect/ir";
import { z } from "zod";
import { DaemonRequestError } from "./request-error.js";
import { scanMembershipRows } from "./toolkit-membership-digest.js";
import type { InstallationVerification } from "./toolkit-repair.js";

export interface RepairReference { sequence: number; planRevision: string; receiptRevision: string; completedAt: string }
export interface InstallationRepairReceipt extends RepairReference {
  installationId: string; rootId: string; previousPlanRevision?: string;
  verification: InstallationVerification["verification"]; beforeCount: number; afterCount: number;
  changes: InstallationVerification["changes"]; originalToolkit?: InstallationVerification["originalToolkit"];
  membershipBackup?: InstallationVerification["membershipBackup"];
}
interface Header extends RepairReference { previousPlan: string | null; previousDigest: string | null; bodyDigest: string }
const columns = "sequence,plan_revision AS planRevision,receipt_revision AS receiptRevision,completed_at AS completedAt," +
  "previous_plan AS previousPlan,previous_digest AS previousDigest,body_digest AS bodyDigest";
const hash = /^[a-f0-9]{64}$/;
const bodySchema = z.strictObject({
  verification: z.enum(["legacy-membership", "ownership-digest"]), beforeCount: z.number().int().nonnegative(), afterCount: z.number().int().positive(),
  changes: z.array(z.strictObject({ packageId: z.string().min(1), action: z.enum(["restore", "correct", "remove", "clear"]) })).min(1),
  originalToolkit: z.strictObject({ toolkitRevision: z.string().regex(hash), matchedDefinitions: z.number().int().positive(), usedForRepair: z.boolean() }).optional(),
  membershipBackup: z.strictObject({ backupRevision: z.string().regex(hash), matchedMembers: z.number().int().positive(), usedForRepair: z.boolean() }).optional(),
});
const exists = (db: DatabaseSync, name: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const invalid = (id: string) => new DaemonRequestError(503, "Cannot verify committed membership repair history for " + id);
const headerDigest = (id: string, root: string, row: Omit<Header, "receiptRevision">) => sha256Hex(JSON.stringify([
  "membership-repair-receipt/1", id, root, row.sequence, row.planRevision, row.previousPlan, row.previousDigest, row.completedAt, row.bodyDigest,
]));
function validHeader(id: string, root: string, row: Header): boolean {
  return Number.isSafeInteger(row.sequence) && row.sequence >= 1 && hash.test(row.planRevision) && hash.test(row.bodyDigest) &&
    (row.sequence === 1 ? row.previousPlan === null && row.previousDigest === null :
      typeof row.previousPlan === "string" && hash.test(row.previousPlan) && typeof row.previousDigest === "string" && hash.test(row.previousDigest)) &&
    typeof row.completedAt === "string" && Number.isFinite(Date.parse(row.completedAt)) && headerDigest(id, root, row) === row.receiptRevision;
}
export const repairReference = ({ sequence, planRevision, receiptRevision, completedAt }: RepairReference): RepairReference =>
  ({ sequence, planRevision, receiptRevision, completedAt });

function repairHead(db: DatabaseSync, id: string) {
  const hasLog = exists(db, "toolkit_membership_repairs");
  const anchored = !!db.prepare("SELECT 1 FROM pragma_table_info('toolkit_installations') WHERE name='last_membership_repair'").get();
  const installation = exists(db, "toolkit_installations") && db.prepare(`SELECT root_id,${anchored ? "last_membership_repair" : "NULL"} AS head FROM toolkit_installations WHERE id=?`).get(id);
  if (!installation) {
    if (hasLog && db.prepare("SELECT 1 FROM toolkit_membership_repairs WHERE installation_id=? LIMIT 1").get(id)) throw invalid(id);
    throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
  }
  const root = String(installation.root_id);
  const latest = hasLog ? db.prepare("SELECT " + columns + " FROM toolkit_membership_repairs WHERE installation_id=? ORDER BY sequence DESC LIMIT 1")
    .get(id) as unknown as Header | undefined : undefined;
  if ((latest?.receiptRevision ?? null) !== installation.head || (latest && !validHeader(id, root, latest))) throw invalid(id);
  return { root, latest, anchored, hasLog };
}

/** Commit the audit body and advance its anchor in the transaction that restored the rows. */
export function recordSuccessfulRepair(db: DatabaseSync, before: InstallationVerification, after: InstallationVerification): RepairReference {
  const id = before.installationId, { root, latest, anchored, hasLog } = repairHead(db, id);
  if (!anchored) db.exec("ALTER TABLE toolkit_installations ADD COLUMN last_membership_repair TEXT");
  if (!hasLog) db.exec(`CREATE TABLE toolkit_membership_repairs (
    installation_id TEXT NOT NULL, sequence INTEGER NOT NULL, plan_revision TEXT NOT NULL, receipt_revision TEXT NOT NULL,
    previous_plan TEXT, previous_digest TEXT, completed_at TEXT NOT NULL, body_digest TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(installation_id,sequence), UNIQUE(installation_id,plan_revision)
  ) WITHOUT ROWID`);
  const body = JSON.stringify({ verification: before.verification, beforeCount: before.observedCount, afterCount: after.observedCount,
    changes: before.changes, originalToolkit: before.originalToolkit, membershipBackup: before.membershipBackup });
  const row = { sequence: (latest?.sequence ?? 0) + 1, planRevision: before.planRevision, completedAt: new Date().toISOString(),
    previousPlan: latest?.planRevision ?? null, previousDigest: latest?.receiptRevision ?? null, bodyDigest: sha256Hex(body) };
  const receiptRevision = headerDigest(id, root, row);
  db.prepare(`INSERT INTO toolkit_membership_repairs (installation_id,sequence,plan_revision,receipt_revision,previous_plan,previous_digest,completed_at,body_digest,body)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(id, row.sequence, row.planRevision, receiptRevision, row.previousPlan, row.previousDigest, row.completedAt, row.bodyDigest, body);
  if (db.prepare("UPDATE toolkit_installations SET last_membership_repair=? WHERE id=? AND status='active' AND last_membership_repair IS ?")
    .run(receiptRevision, id, row.previousDigest).changes !== 1) throw invalid(id);
  return repairReference({ ...row, receiptRevision });
}

/** Walk only header hashes down to the requested event. Decode exactly the requested body. */
export async function readRepairReceipt(db: DatabaseSync, id: string, plan?: string, signal?: AbortSignal,
  onIndexMiss: "verify-absence" | "continue-with-live-check" = "verify-absence"): Promise<InstallationRepairReceipt | undefined> {
  const { root, latest } = repairHead(db, id);
  if (!latest) return;
  let wanted = latest;
  if (plan !== undefined && plan !== latest.planRevision) {
    const target = db.prepare("SELECT sequence FROM toolkit_membership_repairs WHERE installation_id=? AND plan_revision=?").get(id, plan);
    if (!target && latest.previousPlan === plan) throw invalid(id);
    if (!target && (latest.sequence === 1 || onIndexMiss === "continue-with-live-check")) return;
    // A definitive miss needs an unbroken chain to genesis. A fresh repair instead proceeds to an independent live check.
    const sequence = target ? Number(target.sequence) : 1;
    if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence >= latest.sequence) throw invalid(id);
    let expectedSequence = latest.sequence - 1, expectedDigest = latest.previousDigest, expectedPlan = latest.previousPlan;
    const rows = db.prepare("SELECT " + columns + " FROM toolkit_membership_repairs WHERE installation_id=? AND sequence>=? AND sequence<? ORDER BY sequence DESC")
      .iterate(id, sequence, latest.sequence) as unknown as Iterable<Header>;
    await scanMembershipRows(rows, row => {
      if (row.sequence !== expectedSequence || row.receiptRevision !== expectedDigest || row.planRevision !== expectedPlan || !validHeader(id, root, row)) throw invalid(id);
      if (!target && row.planRevision === plan) throw invalid(id);
      wanted = row; expectedSequence--; expectedDigest = row.previousDigest; expectedPlan = row.previousPlan;
    }, signal);
    if (wanted.sequence !== sequence || (target && wanted.planRevision !== plan)) throw invalid(id);
    if (!target) return;
  }
  signal?.throwIfAborted();
  const text = db.prepare("SELECT body FROM toolkit_membership_repairs WHERE installation_id=? AND sequence=?").get(id, wanted.sequence)?.body;
  if (typeof text !== "string" || sha256Hex(text) !== wanted.bodyDigest) throw invalid(id);
  try {
    const body = bodySchema.parse(JSON.parse(text));
    const expectedCount = body.changes.reduce((count, edit) => count + Number(edit.action === "restore") - Number(edit.action === "remove"), body.beforeCount);
    if (expectedCount !== body.afterCount || (body.originalToolkit && body.originalToolkit.matchedDefinitions !== body.afterCount) ||
        (body.membershipBackup && body.membershipBackup.matchedMembers !== body.afterCount)) throw invalid(id);
    return { installationId: id, rootId: root, ...repairReference(wanted), ...(wanted.previousPlan && { previousPlanRevision: wanted.previousPlan }), ...body };
  } catch { throw invalid(id); }
}
