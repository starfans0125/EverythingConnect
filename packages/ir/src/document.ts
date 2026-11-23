import { parseDocument, stringify } from "yaml";

export function parseStructuredDocument(source: string): unknown {
  const doc = parseDocument(source, { schema: "core", uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error([...doc.errors, ...doc.warnings].map(e => e.message).join("; "));
  return doc.toJS({ maxAliasCount: 0 });
}

export function stringifyStructuredDocument(value: unknown, format: "json" | "yaml"): string {
  return format === "yaml" ? stringify(value, { aliasDuplicateObjects: false }) : JSON.stringify(value, null, 2) + "\n";
}
