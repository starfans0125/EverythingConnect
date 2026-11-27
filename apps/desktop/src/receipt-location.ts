import { receiptInFragment, studioReceiptFragment } from "@everything-connect/daemon/studio-receipt";
export { receiptInFragment };

export function receiptLink(id: string): string | undefined {
  try { return new URL("/" + studioReceiptFragment(id), window.location.origin).href; }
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
