import type { DatabaseSync } from "node:sqlite";
import { DaemonRequestError } from "./request-error.js";
import { installationIdPattern, membershipCheck, membershipRows, type InstallationSource, type MembershipHeader, type RecordedMember } from "./toolkit-installations.js";
import { observedMemberEdits } from "./toolkit-membership-observation.js";
import { storedUpgrade } from "./toolkit-upgrade.js";
import { scanMembershipRows } from "./toolkit-membership-digest.js";

export interface MembershipSource extends InstallationSource {
  definitionsRevision: string;
  members: readonly { id: string; digest: string }[];
}
export type MemberEdit = { packageId: string; action: "restore" | "correct"; before: RecordedMember } |
  { packageId: string; action: "remove" | "clear" };

type Allocation = Pick<RecordedMember, "added" | "origin">;
const validAllocation = (row: Allocation, id: string) => (row.origin === null || installationIdPattern.test(row.origin)) &&
  (row.added === 0 || (row.added === 1 && row.origin === id));

function upgradeAllocations(db: DatabaseSync, id: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='toolkit_upgrades'").get()) return;
  const links = db.prepare("SELECT previous_id FROM toolkit_upgrades WHERE successor_id=? LIMIT 2").all(id);
  if (links.length !== 1) return;
  let receipt;
  try { receipt = storedUpgrade(db, String(links[0].previous_id)); }
  catch (error) {
    if (error instanceof DaemonRequestError && error.status === 503) return; // A damaged secondary receipt supplies no allocation evidence.
    throw error;
  }
  if (!receipt || receipt.installationId !== id) return;
  return { previousId: receipt.fromInstallationId, added: new Set(receipt.added), updated: new Set(receipt.updated.map(p => p.id)) };
}

interface UnknownAddition { index: number; originKnown: boolean }
function allocateRemainder(rows: RecordedMember[], unknown: UnknownAddition[], remaining: number, installationId: string): boolean {
  if (remaining < 0 || remaining > unknown.length) return false;
  if (remaining > 0 && remaining < unknown.length) {
    const undecided: UnknownAddition[] = [];
    for (const item of unknown) {
      if (!item.originKnown) undecided.push(item);
      else if (rows[item.index].origin === installationId) { rows[item.index].added = 1; remaining--; }
    }
    unknown = undecided;
  }
  if (remaining !== 0 && remaining !== unknown.length) return false;
  if (remaining) for (const item of unknown) { rows[item.index].added = 1; rows[item.index].origin = installationId; }
  return true;
}

/** The artifact establishes the definitions. Local hints are usable only if the complete original ownership digest matches. */
export async function sourceCorrections(db: DatabaseSync, id: string, header: MembershipHeader, source: MembershipSource,
  signal?: AbortSignal): Promise<MemberEdit[] | undefined> {
  if (!header.ownership) return;
  const actual = new Map<string, RecordedMember>(), before = new Map<string, RecordedMember>(), observedIds: string[] = [];
  await scanMembershipRows(membershipRows(db, id), row => actual.set(row.id.toLowerCase(), row), signal);
  await scanMembershipRows(observedMemberEdits(db, id), row => {
    if (row.id) observedIds.push(row.id);
    if (row.digest !== null && (row.added === 0 || row.added === 1)) {
      before.set(row.id.toLowerCase(), { id: row.id, digest: row.digest, added: row.added, origin: row.origin });
    }
  }, signal);
  const allAdded = header.addedCount === header.packageCount;
  let upgrade: ReturnType<typeof upgradeAllocations>;
  const live = db.prepare(`SELECT o.installation_id AS origin FROM packages p LEFT JOIN toolkit_origins o ON o.package_id=p.id
    WHERE p.id=? AND p.digest=?`);
  const predecessorMember = db.prepare("SELECT origin_id AS origin FROM toolkit_members WHERE installation_id=? AND package_id=? AND digest=?");
  const origins = db.prepare(`SELECT m.installation_id AS origin FROM toolkit_members m JOIN toolkit_installations i ON i.id=m.installation_id
    WHERE m.package_id=? AND m.digest=? AND m.origin_id=m.installation_id AND m.installation_id<>? ORDER BY m.installation_id LIMIT 2`);
  const liveHints = new Map<string, string | null | undefined>(), historyHints = new Map<string, string | null | undefined>();
  function liveOrigin(name: string, digest: string) {
    if (!liveHints.has(name)) {
      const origin = live.get(name, digest)?.origin;
      liveHints.set(name, origin === null || typeof origin === "string" ? origin : undefined);
    }
    return liveHints.get(name);
  }
  function historicalOrigin(name: string, digest: string) {
    if (!historyHints.has(name)) {
      let found = upgrade && predecessorMember.get(upgrade.previousId, name, digest)?.origin;
      if (found === undefined) {
        const matches = origins.all(name, digest, id);
        if (matches.length === 1) found = matches[0].origin;
      }
      historyHints.set(name, found === null || (typeof found === "string" && installationIdPattern.test(found)) ? found : undefined);
    }
    return historyHints.get(name);
  }
  const recordedIds = new Set(source.members.map(member => member.id.toLowerCase()));
  // Try a bounded set of evidence orderings. Ambiguous historical owners never become candidates by enumeration.
  for (const mode of allAdded ? ["recorded"] : ["recorded", "live", "recorded-with-history", "historical"]) {
    const useRecorded = mode === "recorded" || mode === "recorded-with-history";
    const useHistory = mode === "historical" || mode === "recorded-with-history";
    if (mode === "recorded-with-history") upgrade = upgradeAllocations(db, id);
    const candidate: RecordedMember[] = [], unknown: UnknownAddition[] = [];
    let additions = 0;
    await scanMembershipRows(source.members, member => {
      const key = member.id.toLowerCase(), prior = before.get(key), current = actual.get(key);
      const hint = prior && prior.digest === member.digest && validAllocation(prior, id) ? prior :
        current && validAllocation(current, id) ? current : undefined;
      let added: number | undefined, origin: string | null | undefined;
      if (allAdded || upgrade?.added.has(member.id)) { added = 1; origin = id; }
      else if (upgrade?.updated.has(member.id)) { added = 0; origin = id; }
      else {
        if (useRecorded && hint) origin = hint.origin;
        if (origin === undefined && useHistory) origin = historicalOrigin(member.id, member.digest);
        if (origin === undefined) origin = liveOrigin(member.id, member.digest);
        if (origin === undefined && useHistory && hint) origin = hint.origin;
        if (upgrade || header.addedCount === 0) added = 0;
        else if (useRecorded && hint) added = hint.added;
      }
      if (added === undefined) unknown.push({ index: candidate.length, originKnown: origin !== undefined });
      additions += added ?? 0;
      candidate.push({ ...member, added: added ?? 0, origin: added === 1 ? id : origin ?? null });
    }, signal);
    if (!allocateRemainder(candidate, unknown, header.addedCount - additions, id)) continue;
    const check = membershipCheck(id, header), edits: MemberEdit[] = [];
    await scanMembershipRows(candidate, member => {
      check.add(member);
      const row = actual.get(member.id.toLowerCase());
      if (!row || row.id !== member.id || row.digest !== member.digest || row.added !== member.added || row.origin !== member.origin) {
        edits.push({ packageId: member.id, action: row ? "correct" : "restore", before: member });
      }
    }, signal);
    if (check.problem()) continue;
    for (const [key, member] of actual) if (!recordedIds.has(key)) edits.push({ packageId: member.id, action: "remove" });
    const corrected = new Set(edits.map(edit => edit.packageId.toLowerCase()));
    for (const name of observedIds) if (!corrected.has(name.toLowerCase())) edits.push({ packageId: name, action: "clear" });
    return edits.sort((a, b) => a.packageId < b.packageId ? -1 : a.packageId > b.packageId ? 1 : 0);
  }
}
