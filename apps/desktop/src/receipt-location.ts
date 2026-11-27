import { receiptInFragment, studioReceiptFragment } from "@everything-connect/daemon/studio-receipt";
import type { ReceiptReference } from "@everything-connect/daemon";
export { receiptInFragment };

export function receiptLink(id: string): string | undefined {
  try { return new URL("/" + studioReceiptFragment(id), window.location.origin).href; }
  catch { return; }
}

export async function receiptAtAddress(): Promise<string | ReceiptReference | undefined> {
  const id = receiptInFragment(window.location.hash);
  if (!id) return;
  const saved = window.history.state?.ecReceiptReference;
  if (saved === undefined) return id;
  const { receiptReferenceSchema } = await import("@everything-connect/daemon/call-receipt");
  const ref = receiptReferenceSchema.safeParse(saved);
  if (!ref.success || ref.data.receipt.id !== id) throw new Error("此标签页的回执引用与地址不匹配。");
  return ref.data;
}

/** Keep the exact selection in this tab; shared addresses carry only the receipt ID. */
export function rememberReceipt(selection: string | ReceiptReference): void {
  const id = typeof selection === "string" ? selection : selection.receipt.id;
  const url = receiptLink(id);
  if (url) {
    try {
      const state = { ...window.history.state };
      if (typeof selection === "string") delete state.ecReceiptReference; else state.ecReceiptReference = selection;
      window.history.replaceState(state, "", url);
    }
    catch { /* The live receipt is still available when history updates are disabled. */ }
  }
}

export function clearReceiptAddress(id: string): void {
  if (receiptInFragment(window.location.hash) === id) {
    try { const state = { ...window.history.state }; delete state.ecReceiptReference; window.history.replaceState(state, "", "/"); }
    catch { /* The viewer can still close. */ }
  }
}
