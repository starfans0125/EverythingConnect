import { sha256Hex, type ConnectPackage } from "@everything-connect/ir";
import { z } from "zod";

const retainedSchema = z.object({ id: z.string(), reason: z.enum(["preexisting", "changed", "shared", "dependency", "quarantined"]), requiredBy: z.string().optional() });
export const removalSchema = z.object({
  installationId: z.uuid(), rootId: z.string(), beforeRevision: z.string(), revision: z.string(), planRevision: z.string(),
  applied: z.boolean(), alreadyRemoved: z.literal(true).optional(), removed: z.array(z.string()), retained: z.array(retainedSchema), missing: z.array(z.string()),
});
export type ToolkitRemoval = z.infer<typeof removalSchema>;
type Decisions = Pick<ToolkitRemoval, "removed" | "retained" | "missing">;
export interface RemovalMember { id: string; digest: string; origin: string | null; currentOrigin: string | null; sharedWith: string | null }
interface CatalogEntry { imported?: true; pkg?: ConnectPackage }
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function removalDigest(plan: Pick<ToolkitRemoval, "installationId" | "rootId" | "beforeRevision" | "revision"> & Decisions): string {
  return sha256Hex(JSON.stringify([plan.installationId, plan.rootId, plan.beforeRevision, plan.revision,
    plan.removed, plan.retained.map(item => [item.id, item.reason, item.requiredBy]), plan.missing]));
}

export function classifyRemoval(members: RemovalMember[], files: ReadonlyMap<string, CatalogEntry>, quarantine: ReadonlyMap<string, unknown>,
  revisionOf: (pkg: ConnectPackage) => string): Decisions {
  const candidates = new Map<string, ConnectPackage>(), retained: ToolkitRemoval["retained"] = [], missing: string[] = [];
  for (const { id, digest, origin, currentOrigin, sharedWith } of members) {
    const name = id + ".json", record = files.get(name);
    if (!record) missing.push(id);
    else if (quarantine.has(name)) retained.push({ id, reason: "quarantined" });
    else if (!origin) retained.push({ id, reason: "preexisting" });
    else if (currentOrigin !== origin || !record.imported || !record.pkg || revisionOf(record.pkg) !== digest) retained.push({ id, reason: "changed" });
    else if (sharedWith) retained.push({ id, reason: "shared", requiredBy: sharedWith });
    else candidates.set(id, record.pkg);
  }
  // Preserve the complete dependency closure of surviving packages, including readable quarantined definitions.
  if (candidates.size) {
    const pending: ConnectPackage[] = [];
    for (const entry of files.values()) if (entry.pkg && !candidates.has(entry.pkg.id)) pending.push(entry.pkg);
    pending.sort(byId);
    for (let i = 0; i < pending.length && candidates.size; i++) {
      const owner = pending[i];
      for (const cap of owner.capabilities) if (cap.binding.type === "pipeline") {
        for (const step of cap.binding.steps) {
          const dependency = step.packageId && candidates.get(step.packageId);
          if (!dependency) continue;
          candidates.delete(dependency.id);
          retained.push({ id: dependency.id, reason: "dependency", requiredBy: owner.id });
          pending.push(dependency);
        }
      }
    }
  }
  return { removed: [...candidates.keys()].sort(), retained: retained.sort(byId), missing: missing.sort() };
}
