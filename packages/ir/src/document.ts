import { parseDocument, stringify } from "yaml";

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function decodeDocumentBytes(bytes: Uint8Array): string {
  try { return utf8.decode(bytes); }
  catch { throw new Error("Document must contain valid UTF-8"); }
}

/** The native parser has already checked all syntax. Only object member names need a second look. */
function checkMemberNames(json: string): boolean {
  let hasEscapedName = false;
  const scopes: Set<string>[] = [];
  for (let i = 0; i < json.length; i++) {
    const ch = json.charCodeAt(i);
    if (ch === 123) { scopes.push(new Set()); continue; } // {
    if (ch === 125) { scopes.pop(); continue; } // }
    if (ch !== 34) continue;
    const start = i++;
    let escaped = false;
    for (; json.charCodeAt(i) !== 34; i++) {
      if (json.charCodeAt(i) === 92) { escaped = true; i++; }
    }
    let next = i + 1;
    while (json.charCodeAt(next) <= 32) next++;
    if (json.charCodeAt(next) !== 58) continue; // Only a field name precedes a colon.
    if (escaped) hasEscapedName = true;
    const name: string = escaped ? JSON.parse(json.slice(start, i + 1)) : json.slice(start + 1, i);
    const keys = scopes[scopes.length - 1];
    if (keys.has(name)) throw new Error("Duplicate JSON object member name");
    keys.add(name);
  }
  return hasEscapedName;
}

export function parseJsonDocument(input: string | Uint8Array): unknown {
  const source = typeof input === "string" ? input : decodeDocumentBytes(input);
  const json = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const value: unknown = JSON.parse(json);
  // Our compact and pretty serializers cannot emit duplicate names.
  const normalized = json.includes("\r") ? json.replaceAll("\r\n", "\n") : json;
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  try {
    if (JSON.stringify(value, null, body.includes("\n") ? 2 : undefined) === body) return value;
  } catch (error) { if (!(error instanceof RangeError)) throw error; }
  if (!checkMemberNames(json)) return value;
  // When field names have escapes, use the independent JSON-schema parser for their decoded spellings.
  return readYaml(json, "json");
}

export function parseStructuredDocument(input: string | Uint8Array): unknown {
  const source = typeof input === "string" ? input : decodeDocumentBytes(input);
  if (/^[\uFEFF\t\r\n ]*[\[{]/.test(source)) {
    try { return parseJsonDocument(source); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return readYaml(source, "core");
}

function readYaml(source: string, schema: "core" | "json"): unknown {
  const doc = parseDocument(source, { schema, uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error([...doc.errors, ...doc.warnings].map(e => e.message).join("; "));
  return doc.toJS({ maxAliasCount: 0 });
}

export function stringifyStructuredDocument(value: unknown, format: "json" | "yaml"): string {
  return format === "yaml" ? stringify(value, { aliasDuplicateObjects: false }) : JSON.stringify(value, null, 2) + "\n";
}
