import type { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "@everything-connect/ir";

/** SQLite normally replaces malformed TEXT on conversion to JS. Verify definitions from the original bytes. */
export function storedDefinitionReader(db: DatabaseSync) {
  const encoding = db.prepare("PRAGMA encoding").get()?.encoding;
  if (typeof encoding !== "string" || !/^utf-(?:8|16le|16be)$/i.test(encoding)) throw new Error("Invalid SQLite text encoding");
  const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
  return (bytes: unknown, digest: string) => {
    if (!(bytes instanceof Uint8Array)) throw new Error("Missing stored definition");
    const text = decoder.decode(bytes);
    if (sha256Hex(text) !== digest) throw new Error("Stored definition checksum mismatch");
    return text;
  };
}
