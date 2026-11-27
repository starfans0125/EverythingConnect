import { parseDocument, stringify } from "yaml";

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function decodeDocumentBytes(bytes: Uint8Array): string {
  try { return utf8.decode(bytes); }
  catch { throw new Error("Document must contain valid UTF-8"); }
}

export function parseStructuredDocument(input: string | Uint8Array): unknown {
  const source = typeof input === "string" ? input : decodeDocumentBytes(input);
  const json = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  if (json.startsWith("{") || json.startsWith("[")) {
    try {
      const value: unknown = JSON.parse(json);
      // Literal line breaks cannot occur inside a valid JSON string.
      const normalized = json.includes("\r") ? json.replaceAll("\r\n", "\n") : json;
      const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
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
