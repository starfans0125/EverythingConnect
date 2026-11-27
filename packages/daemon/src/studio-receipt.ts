export { matchesReceiptView, receiptIdentity, type ReceiptIdentity } from "./receipt-identity.js";

const prefix = "#receipt=";
const validId = (id: string) => typeof id === "string" && id.length > 0 && id.length <= 128 && !!id.trim() && !/[\x00-\x1f\x7f]/.test(id);

export function studioReceiptFragment(id: string): string {
  if (validId(id)) {
    try { return prefix + encodeURIComponent(id); } catch { /* Invalid Unicode. */ }
  }
  throw new TypeError("Invalid Studio receipt ID");
}

export function receiptInFragment(hash: string): string | undefined {
  if (!hash.startsWith(prefix) || hash.length > prefix.length + 128 * 12) return;
  try {
    const id = decodeURIComponent(hash.slice(prefix.length));
    if (validId(id)) return id;
  } catch { /* Ignore a malformed receipt address. */ }
}

export function isStudioView(url: string, origin: string): boolean {
  const root = origin + "/";
  return url === root || (url.startsWith(root + "#") && receiptInFragment(url.slice(root.length)) !== undefined);
}
