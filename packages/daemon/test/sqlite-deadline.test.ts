import { expect, it, vi } from "vitest";
import { ReceiptWriteWaits } from "../src/receipt-write-wait.js";
import { retrySqliteBusy } from "../src/sqlite-retry.js";

it("does not retry or cold-open after the monotonic deadline if a timer runs late", async () => {
  let now = 1000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const busy = Object.assign(new Error("database busy"), { errcode: 5 });
  const work = vi.fn().mockImplementationOnce(() => { throw busy; }).mockReturnValue("late");
  const probe = vi.fn(), waits = new ReceiptWriteWaits(probe);
  try {
    const retry = retrySqliteBusy(work, undefined, 25);
    const open = waits.wait("opens", now + 25, busy);
    now += 100;
    expect(await Promise.allSettled([retry, open])).toEqual([
      { status: "rejected", reason: busy }, { status: "rejected", reason: busy },
    ]);
    expect(work).toHaveBeenCalledTimes(1); expect(probe).not.toHaveBeenCalled();

    const long = waits.wait("dispatches", now + 60, busy);
    const short = waits.wait("reservations", now + 5, busy);
    now += 10;
    expect(await Promise.allSettled([long, short])).toEqual([
      { status: "fulfilled", value: undefined }, { status: "rejected", reason: busy },
    ]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(waits.load()).toEqual({ reservations: 0, dispatches: 0, opens: 0, jobRecords: 0 });
  } finally { waits.close(); clock.mockRestore(); }
});
