const prefix = "#receipt=";
const validId = (id: string) => id.length > 0 && id.length <= 128 && !!id.trim() && !/[\x00-\x1f\x7f]/.test(id);

export function receiptInFragment(hash: string): string | undefined {
  if (!hash.startsWith(prefix) || hash.length > prefix.length + 128 * 12) return;
  try {
    const id = decodeURIComponent(hash.slice(prefix.length));
    if (validId(id)) return id;
  } catch { /* A malformed fragment is not a receipt address. */ }
}

export function receiptLink(id: string): string | undefined {
  if (!validId(id)) return;
  try { return new URL("/" + prefix + encodeURIComponent(id), window.location.origin).href; }
  catch { return; }
}

/** Reload only the selected receipt's metadata. */
export function rememberReceipt(id: string): void {
  const url = receiptLink(id);
  if (url) {
    try { window.history.replaceState(window.history.state, "", url); }
    catch { /* The live receipt is still available when history updates are disabled. */ }
  }
}

export function clearReceiptAddress(id: string): void {
  if (receiptInFragment(window.location.hash) === id) {
    try { window.history.replaceState(window.history.state, "", "/"); }
    catch { /* The viewer can still close. */ }
  }
}
