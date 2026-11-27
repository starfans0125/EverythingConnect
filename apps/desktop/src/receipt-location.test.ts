import { afterEach, expect, it, vi } from "vitest";
import { isStudioView, studioReceiptFragment } from "@everything-connect/daemon/studio-receipt";
import { clearReceiptAddress, receiptAtAddress, receiptInFragment, receiptLink, rememberReceipt } from "./receipt-location.js";

afterEach(() => vi.unstubAllGlobals());

it("creates an ID-only link and restores a legacy ID containing Unicode and reserved URL characters", () => {
  const id = "月报/1 + #%?", replaceState = vi.fn(), origin = "http://127.0.0.1:33001";
  const location = new URL(origin + "/?private=old#unrelated");
  vi.stubGlobal("window", { location, history: { state: { tab: 1 }, replaceState } });
  const url = new URL(receiptLink(id)!);
  expect([url.origin, url.pathname, url.search, receiptInFragment(url.hash)]).toEqual([origin, "/", "", id]);
  rememberReceipt(id); expect(replaceState).toHaveBeenCalledWith({ tab: 1 }, "", url.href);
  location.hash = url.hash; clearReceiptAddress("other"); expect(replaceState).toHaveBeenCalledTimes(1);
  clearReceiptAddress(id); expect(replaceState).toHaveBeenLastCalledWith({ tab: 1 }, "", "/");
});

it.for(["#other=one", "#receipt=", "#receipt=%", "#receipt=a%0Db", "#receipt=" + "a".repeat(129)])("ignores an invalid receipt fragment", hash => {
  expect(receiptInFragment(hash)).toBeUndefined();
});

it("admits only the current Studio root and valid receipt fragments for native navigation", () => {
  const origin = "http://127.0.0.1:31415";
  expect(isStudioView(origin + "/", origin)).toBe(true);
  expect(isStudioView(origin + "/" + studioReceiptFragment("月报 #3"), origin)).toBe(true);
  for (const target of [origin + "/api/health", origin + "/?id=1#receipt=one", origin + "/#receipt=%", "http://127.0.0.1:31416/#receipt=one"]) {
    expect(isStudioView(target, origin)).toBe(false);
  }
  expect(() => studioReceiptFragment("\n")).toThrow("Invalid Studio receipt ID");
});

it("restores the exact receipt only from its own history entry", async () => {
  const reference = { format: "ec-receipt-reference/1", receipt: { id: "selected", packageId: "reports", capabilityId: "save", protocol: "studio",
    dryRun: false, createdAt: "2026-11-20T00:00:00.000Z", requestFingerprint: "a".repeat(64) } };
  const location = { hash: "#receipt=selected" }, history = { state: { ecReceiptReference: reference } };
  vi.stubGlobal("window", { location, history });
  expect(await receiptAtAddress()).toEqual(reference);
  location.hash = "#receipt=other";
  await expect(receiptAtAddress()).rejects.toThrow(/不匹配/);
  vi.stubGlobal("window", { location, history: { state: null } });
  expect(await receiptAtAddress()).toBe("other");
});
