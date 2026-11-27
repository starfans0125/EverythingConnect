/** Evaluate If-None-Match for a selected GET or HEAD representation. */
export function matchesEntityTag(header: string | undefined, tag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  // An opaque tag can contain a comma. Parse list members before comparing weakly.
  const member = /[ \t]*(?:(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*")[ \t]*)?(?:,|$)/gy;
  const opaque = tag.startsWith("W/") ? tag.slice(2) : tag;
  let matched = false;
  while (member.lastIndex < header.length) {
    const item = member.exec(header);
    if (!item) return false;
    if (item[1] === opaque) matched = true;
  }
  return matched;
}
