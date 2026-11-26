import { parseDocument, stringify } from "yaml";

export function parseStructuredDocument(source: string): unknown {
  if (source.startsWith("{") || source.startsWith("[")) {
    try {
      const value: unknown = JSON.parse(source);
      const body = source.endsWith("\n") ? source.slice(0, -1) : source;
      // Our serializers cannot emit duplicate keys. A byte-for-byte round trip proves no keys were discarded.
      if (JSON.stringify(value, null, body.includes("\n") ? 2 : undefined) === body) return value;
    } catch { /* Other JSON spellings and YAML flow documents use the strict YAML parser below. */ }
  }
  const doc = parseDocument(source, { schema: "core", uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error([...doc.errors, ...doc.warnings].map(e => e.message).join("; "));
  return doc.toJS({ maxAliasCount: 0 });
}

export function stringifyStructuredDocument(value: unknown, format: "json" | "yaml"): string {
  return format === "yaml" ? stringify(value, { aliasDuplicateObjects: false }) : JSON.stringify(value, null, 2) + "\n";
}
