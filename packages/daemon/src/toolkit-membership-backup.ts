import type { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "@everything-connect/ir";
import { z } from "zod";
import { isPackageId } from "./package-id.js";
import { DaemonRequestError } from "./request-error.js";
import { membershipCheck, membershipHeader, membershipRows, installationIdPattern, type MembershipHeader, type RecordedMember } from "./toolkit-installations.js";
import { scanMembershipRows } from "./toolkit-membership-digest.js";
import { observedMemberEdits } from "./toolkit-membership-observation.js";
import type { MemberEdit } from "./toolkit-repair-source.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const packageId = z.string().refine(isPackageId);
const installId = z.string().regex(installationIdPattern);
const headerSchema = z.strictObject({ format: z.literal("everythingconnect.installation-membership/1"), installationId: installId,
  rootId: packageId, toolkitRevision: digest, definitionsRevision: digest, ownershipDigest: digest,
  packageCount: z.number().int().positive(), addedCount: z.number().int().nonnegative() }).refine(h => h.addedCount <= h.packageCount);
const rowSchema = z.strictObject({ id: packageId, digest, added: z.union([z.literal(0), z.literal(1)]), origin: installId.nullable() });
const envelope = z.strictObject({ header: headerSchema, members: z.custom<unknown[]>(Array.isArray), backupRevision: digest });
export type MembershipBackupHeader = z.infer<typeof headerSchema>;
export interface InstallationMembershipBackup { header: MembershipBackupHeader; members: RecordedMember[]; backupRevision: string }
export interface MembershipBackupEvidence { backupRevision: string; matchedMembers: number; usedForRepair: boolean }

export function parseBackupHeader(value: unknown): MembershipBackupHeader {
  const result = headerSchema.safeParse(value);
  if (!result.success) throw new DaemonRequestError(422, "Invalid installation membership backup header");
  return result.data;
}

export const backupRevision = (h: MembershipBackupHeader) => sha256Hex(JSON.stringify([h.format, h.installationId, h.rootId,
  h.toolkitRevision, h.definitionsRevision, h.ownershipDigest, h.packageCount, h.addedCount]));

export function backupHeader(id: string, header: MembershipHeader): MembershipBackupHeader {
  if (!header.ownership) throw new DaemonRequestError(409, "This installation has no independent ownership digest for a portable backup");
  const checked = headerSchema.safeParse({ format: "everythingconnect.installation-membership/1", installationId: id, rootId: header.rootId,
    toolkitRevision: header.toolkitRevision, definitionsRevision: header.definitions, ownershipDigest: header.ownership, packageCount: header.packageCount, addedCount: header.addedCount });
  if (!checked.success) throw new DaemonRequestError(503, "Cannot verify the installation header for " + id, id);
  return checked.data;
}

export function matchBackup(id: string, receipt: MembershipHeader, h: MembershipBackupHeader): void {
  if (backupRevision(backupHeader(id, receipt)) !== backupRevision(h)) {
    throw new DaemonRequestError(409, "Membership backup does not match this installation and its recorded ownership");
  }
}

/** Verify both stored commitments, original binary ordering, and the case-insensitive registry key constraint. */
export function checkBackupRows(h: MembershipBackupHeader) {
  const proof = membershipCheck(h.installationId, { ...h, definitions: h.definitionsRevision, ownership: h.ownershipDigest });
  let last: string | undefined;
  const seen = new Set<string>();
  return {
    add(value: unknown): RecordedMember {
      const result = rowSchema.safeParse(value);
      if (!result.success || seen.size >= h.packageCount) throw new DaemonRequestError(422, "Invalid member in installation backup");
      const row = result.data, key = row.id.toLowerCase();
      if ((last !== undefined && row.id <= last) || seen.has(key)) throw new DaemonRequestError(422, "Duplicate or unordered installation backup member");
      seen.add(key); last = row.id; proof.add(row);
      return row;
    },
    finish() {
      if (proof.problem()) throw new DaemonRequestError(422, "Installation backup members do not match the recorded definitions and ownership");
      return backupRevision(h);
    },
  };
}

export async function captureMembershipBackup(db: DatabaseSync, id: string, signal?: AbortSignal): Promise<InstallationMembershipBackup> {
  const receipt = membershipHeader(db, id);
  if (!receipt) throw new DaemonRequestError(404, "Unknown toolkit installation: " + id);
  const header = backupHeader(id, receipt), check = checkBackupRows(header), members: RecordedMember[] = [];
  try {
    await scanMembershipRows(membershipRows(db, id), row => members.push(check.add(row)), signal);
    return { header, members, backupRevision: check.finish() };
  } catch (error) {
    if (error instanceof DaemonRequestError && error.status === 422) throw new DaemonRequestError(503, "Cannot back up inconsistent installation membership: " + id, id);
    throw error;
  }
}

export async function prepareMembershipBackup(value: unknown, id: string, signal?: AbortSignal): Promise<InstallationMembershipBackup> {
  const parsed = envelope.safeParse(value);
  if (!parsed.success) throw new DaemonRequestError(422, "Invalid installation membership backup");
  const { header, members: input, backupRevision: claimed } = parsed.data;
  if (header.installationId !== id) throw new DaemonRequestError(409, "Membership backup belongs to a different installation");
  if (input.length !== header.packageCount) throw new DaemonRequestError(422, "Incomplete installation membership backup");
  const check = checkBackupRows(header), members: RecordedMember[] = [];
  await scanMembershipRows(input, row => members.push(check.add(row)), signal);
  if (check.finish() !== claimed) throw new DaemonRequestError(422, "Installation membership backup revision mismatch");
  return { header, members, backupRevision: claimed };
}

/** Both inputs use binary ordering. Yield every row so a long span of matches or missing rows remains cancellable. */
function* alignMembers(expected: readonly RecordedMember[], stored: Iterable<RecordedMember>): Generator<[RecordedMember | undefined, RecordedMember | undefined]> {
  let at = 0;
  for (const row of stored) {
    while (at < expected.length && expected[at].id < row.id) yield [expected[at++], undefined];
    yield [expected[at]?.id === row.id ? expected[at++] : undefined, row];
  }
  while (at < expected.length) yield [expected[at++], undefined];
}

// Match SQLite NOCASE for stored names, including damaged names outside the package ID alphabet.
const registryKey = (id: string) => id.replace(/[A-Z]/g, c => c.toLowerCase());

export async function backupCorrections(db: DatabaseSync, id: string, backup: InstallationMembershipBackup, signal?: AbortSignal): Promise<MemberEdit[]> {
  const edits = new Map<string, MemberEdit>();
  await scanMembershipRows(alignMembers(backup.members, membershipRows(db, id)), ([before, row]) => {
    if (before && row) {
      if (row.digest !== before.digest || row.added !== before.added || row.origin !== before.origin) {
        edits.set(registryKey(before.id), { packageId: before.id, action: "correct", before });
      }
    } else if (before) {
      const key = registryKey(before.id);
      edits.set(key, { packageId: before.id, action: edits.get(key)?.action === "remove" ? "correct" : "restore", before });
    } else if (row) {
      const key = registryKey(row.id), previous = edits.get(key);
      if (previous?.action === "restore") previous.action = "correct";
      else edits.set(key, { packageId: row.id, action: "remove" });
    }
  }, signal);
  await scanMembershipRows(observedMemberEdits(db, id), row => {
    const key = registryKey(row.id);
    if (row.id && !edits.has(key)) edits.set(key, { packageId: row.id, action: "clear" });
  }, signal);
  return [...edits.values()].sort((a, b) => a.packageId < b.packageId ? -1 : a.packageId > b.packageId ? 1 : 0);
}
