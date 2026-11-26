import { once } from "node:events";
import { WebSocketServer } from "ws";
import { expect, it } from "vitest";
import { DriverSessionManager, HttpWsDriver, withSession, type DriverSession } from "../dist/index.js";

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it("removes cancelled waiters immediately and releases a single FIFO slot", async () => {
  const pool = new DriverSessionManager(1, 2);
  const entered = gate<void>(), release = gate<number>();
  const order: number[] = [];
  const open = async () => ({ isAlive: () => true, close() {} });
  const signal = AbortSignal.timeout(1500);
  const first = pool.use("s", open, () => { entered.resolve(); return release.promise; }, signal);
  try {
    await entered.promise;
    const enqueue = (n: number, sig = signal) => pool.use("s", open, async () => { order.push(n); return n; }, sig);
    const cancelled = new AbortController();
    const second = enqueue(2);
    const third = enqueue(3, cancelled.signal).catch(error => error);
    await expect(enqueue(4)).rejects.toThrow(/queue is full/);
    cancelled.abort(new Error("caller left"));
    expect(await third).toMatchObject({ message: "caller left" });
    const fifth = enqueue(5);
    release.resolve(1);
    expect(await Promise.all([first, second, fifth])).toEqual([1, 2, 5]);
    expect(order).toEqual([2, 5]);
  } finally { release.resolve(1); await pool.close(); }
});

it.each(["pooled", "stateless"])("closes a late %s connection exactly once after cancellation", async mode => {
  const pool = mode === "pooled" ? new DriverSessionManager() : undefined;
  const opening = gate<DriverSession>(), entered = gate<void>(), closed = gate<void>();
  const stop = new AbortController();
  let calls = 0, closes = 0;
  const run = withSession({ sessionPool: pool }, "s", () => { entered.resolve(); return opening.promise; },
    async () => { calls++; }, stop.signal).catch(error => error);
  await entered.promise;
  stop.abort(new Error("caller left"));
  try {
    expect(await run).toMatchObject({ message: "caller left" });
    await pool?.close();
  } finally {
    opening.resolve({ isAlive: () => true, close() { closes++; closed.resolve(); } });
  }
  await closed.promise;
  expect([calls, closes]).toEqual([0, 1]);
});

it("interrupts a stalled task and rejects queued sends when the manager closes", async () => {
  const pool = new DriverSessionManager();
  const entered = gate<void>(), stalled = gate<void>();
  let sent = 0, closes = 0;
  const open = async () => ({ isAlive: () => true, close() { closes++; } });
  const signal = AbortSignal.timeout(1500);
  const active = pool.use("s", open, () => { sent++; entered.resolve(); return stalled.promise; }, signal).catch(error => error);
  await entered.promise;
  const queued = pool.use("s", open, async () => { sent++; }, signal).catch(error => error);
  try {
    await pool.close();
    expect(await active).toBeInstanceOf(Error);
    expect(await queued).toMatchObject({ message: expect.stringMatching(/not sent/) });
    expect([sent, closes]).toEqual([1, 1]);
  } finally { stalled.resolve(); }
});

it("reopens an idle WebSocket and never resends a message lost in flight", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const pool = new DriverSessionManager();
  const driver = new HttpWsDriver();
  const received: string[] = [];
  const dropped = gate<void>();
  let connections = 0;
  server.on("connection", socket => {
    connections++;
    socket.on("message", bytes => {
      const message = bytes.toString();
      received.push(message);
      if (message === "uncertain") dropped.resolve();
      else socket.send(message);
    });
  });
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const call = (message: string) => driver.execute({ type: "ws", url: "ws://127.0.0.1:" + address.port, messageTemplate: message }, {},
      { sessionPool: pool, timeoutMs: 1500 });
    expect(await call("first")).toMatchObject({ ok: true, output: "first" });
    const [old] = server.clients;
    const closed = once(old, "close");
    old.close();
    await closed;
    expect(await call("second")).toMatchObject({ ok: true, output: "second" });
    const uncertain = call("uncertain").catch(error => error);
    await dropped.promise;
    const waiting = call("queued").catch(error => error);
    for (const client of server.clients) client.terminate();
    expect(await uncertain).toBeInstanceOf(Error);
    expect(await waiting).toMatchObject({ message: expect.stringMatching(/not sent/) });
    expect(await call("fresh")).toMatchObject({ ok: true, output: "fresh" });
    expect(received).toEqual(["first", "second", "uncertain", "fresh"]);
    expect(connections).toBe(3);
  } finally {
    await pool.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
