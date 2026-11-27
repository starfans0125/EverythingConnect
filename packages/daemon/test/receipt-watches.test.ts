import { expect, it, vi } from "vitest";
import { ReceiptWatches } from "../src/receipt-watches.js";

it("shares one polling timer per database across distinct receipts and isolates notifications and cancellations", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const closed: string[] = [], read = vi.fn(), ready = new Set<number>();
  let version = 0;
  const watches = new ReceiptWatches<number>(() => false, path => ({
    read: () => version, close: () => { closed.push(path); },
  }), () => undefined, "closed");
  const left = new AbortController(), right = new AbortController();
  const pending = Array.from({ length: 64 }, (_, i) => watches.next(i < 32 ? "left" : "right", String(i), undefined, () => {
    read(i); return ready.has(i) ? i : undefined;
  }, i < 32 ? left.signal : right.signal));
  const all = Promise.allSettled(pending);
  try {
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(650);
    expect(read).toHaveBeenCalledTimes(64); expect(vi.getTimerCount()).toBe(2);
    ready.add(0); watches.wake("0");
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending[0]).toBe(0); expect(read).toHaveBeenCalledTimes(65);
    left.abort(new Error("left closed")); expect(closed).toEqual(["left"]);
    expect(vi.getTimerCount()).toBe(1);
    for (let i = 32; i < 64; i++) ready.add(i);
    version++; await vi.advanceTimersByTimeAsync(100);
    const results = await all;
    expect(results.filter(item => item.status === "fulfilled")).toHaveLength(33);
    expect(closed).toEqual(["left", "right"]); expect(vi.getTimerCount()).toBe(0);
  } finally { watches.close(); vi.useRealTimers(); }
});
