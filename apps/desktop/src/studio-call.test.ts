import { afterEach, expect, it, vi } from "vitest";
import { decodeCallJoin } from "@everything-connect/daemon/call-join";
import { studioCall } from "./studio-call.js";

const body = { packageId: "reports", capabilityId: "save", idempotencyKey: "one", args: { pages: 0 }, joinWaitMs: 1500 };
const selector = { version: 1, receiptId: "original", createdAt: "2026-01-01T00:00:00.000Z", protocol: "studio",
  state: "dispatched", writerProtocol: "cli", sessionStrategy: "stateless", requestFingerprint: "a".repeat(64) };
const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
afterEach(() => vi.unstubAllGlobals());

it("repeats only the passive follow after a connection loss and reuses the reviewed receipt", async () => {
  const saved = { receiptId: selector.receiptId, receiptState: "completed", ok: true, joined: true, deduplicated: true, output: false };
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(reply(202, { joinReceipt: selector }))
    .mockRejectedValueOnce(new TypeError("lost connection")).mockResolvedValueOnce(reply(200, saved));
  vi.stubGlobal("fetch", fetch);
  const notice = vi.fn();
  expect(await studioCall({ ...body, retryOf: "predecessor" }, new AbortController().signal, notice)).toEqual(saved);
  expect(notice.mock.calls).toEqual([[{ receiptId: "original", receiptState: "dispatched" }]]);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/call", "/api/call/follow", "/api/call/follow"]);
  for (const [, options] of fetch.mock.calls.slice(1)) {
    expect(decodeCallJoin(new Headers(options!.headers).get("X-EC-Call-Join")!)).toEqual(selector);
    const follow = JSON.parse(String(options!.body));
    expect(follow).toMatchObject({ args: body.args, protocol: "studio", idempotencyKey: "one" }); expect(follow).not.toHaveProperty("retryOf");
    expect(options!.credentials).toBe("same-origin");
  }
});

it("preserves a buffered response from an older daemon and rejects an unacknowledged disconnect", async () => {
  const saved = { ok: true, output: 0 }, notice = vi.fn();
  const fetch = vi.fn().mockResolvedValueOnce(reply(200, saved)).mockRejectedValueOnce(new TypeError("disconnected"));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  expect(await studioCall(body, signal, notice)).toEqual(saved);
  await expect(studioCall(body, signal, notice)).rejects.toThrow("disconnected");
  expect(fetch).toHaveBeenCalledTimes(2); expect(notice).not.toHaveBeenCalled();
});

it.for(["revoked", "wrong receipt"])("keeps the selected identity on a passive error (%s)", async mode => {
  const fetch = vi.fn().mockResolvedValueOnce(reply(202, { joinReceipt: selector })).mockResolvedValueOnce(mode === "revoked"
    ? reply(403, { error: "revoked" }) : reply(200, { ok: true, joined: true, deduplicated: true, receiptState: "completed", receiptId: "other" }));
  vi.stubGlobal("fetch", fetch);
  await expect(studioCall(body, new AbortController().signal, () => {})).rejects.toMatchObject({ status: mode === "revoked" ? 403 : 502, receiptId: "original" });
  expect(fetch).toHaveBeenCalledTimes(2);
});
