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
  if (!links.length) return;
  const receipt = links.length === 1 && storedUpgrade(db, String(links[0].previous_id));
  if (!receipt || receipt.installationId !== id) throw new DaemonRequestError(503, "Cannot verify the upgrade that created installation " + id);
  return { added: new Set(receipt.added), updated: new Set(receipt.updated.map(p => p.id)) };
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
  const upgrade = allAdded ? undefined : upgradeAllocations(db, id);
  const live = db.prepare(`SELECT o.installation_id AS origin FROM packages p LEFT JOIN toolkit_origins o ON o.package_id=p.id
    WHERE p.id=? AND p.digest=?`);
  const liveHints = new Map<string, string | null | undefined>();
  function liveOrigin(name: string, digest: string) {
    if (!liveHints.has(name)) {
      const origin = live.get(name, digest)?.origin;
      liveHints.set(name, origin === null || typeof origin === "string" ? origin : undefined);
    }
    return liveHints.get(name);
  }
  const recordedIds = new Set(source.members.map(member => member.id.toLowerCase()));
  // Prefer the observed allocation, then try one independent reconstruction using the matching live generations.
  // Never enumerate ownership combinations. An ambiguous remainder or a digest mismatch leaves the receipt untouched.
  for (const useRecorded of allAdded ? [true] : [true, false]) {
    const candidate: RecordedMember[] = [], unknown: number[] = [];
    let additions = 0;
    await scanMembershipRows(source.members, member => {
      const key = member.id.toLowerCase(), prior = before.get(key), current = actual.get(key);
      const hint = useRecorded ? (prior && prior.digest === member.digest && validAllocation(prior, id) ? prior :
        current && validAllocation(current, id) ? current : undefined) : undefined;
      let added: number | undefined, origin: string | null | undefined;
      if (allAdded || upgrade?.added.has(member.id)) { added = 1; origin = id; }
      else if (upgrade?.updated.has(member.id)) { added = 0; origin = id; }
      else {
        origin = hint ? hint.origin : liveOrigin(member.id, member.digest);
        if (upgrade || header.addedCount === 0) added = 0;
        else if (hint) added = hint.added;
        else if (origin !== undefined) added = Number(origin === id);
      }
      if (added === undefined) unknown.push(candidate.length);
      additions += added ?? 0;
      candidate.push({ ...member, added: added ?? 0, origin: added === 1 ? id : origin ?? null });
    }, signal);
    const remainder = header.addedCount - additions;
    if (remainder !== 0 && remainder !== unknown.length) continue;
    if (remainder) for (const index of unknown) { candidate[index].added = 1; candidate[index].origin = id; }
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
