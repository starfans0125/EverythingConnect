import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { expect, it, type TestContext } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "../dist/index.js";

async function fixture(ctx: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "ec-event-stream-")), client = new DaemonClient({ stateDir: dir, fallback: false });
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  ctx.onTestFinished(async () => {
    await client.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing WebSocket port");
  await writeFile(join(dir, "daemon.json"), JSON.stringify({ pid: process.pid, token: randomBytes(32).toString("hex"), port: address.port }), { mode: 0o600 });

  return { client, server };
}

it("isolates malformed event frames and failed subscribers from other event streams", async ctx => {
  const { client, server } = await fixture(ctx);
  const message = JSON.stringify({ type: "package:updated", action: "registered", packageId: "notes", timestamp: new Date().toISOString() });
  const seen: string[] = [];
  const healthy = await client.connectEvents(event => { seen.push(event.type); });
  const peer = [...server.clients][0];
  const invalid: [string | Buffer, number][] = [["{", 1007], ['{"type":"event"}', 1007], [Buffer.from(message), 1003]];
  for (const [frame, code] of invalid) {
    let delivered = false;
    const stream = await client.connectEvents(() => { delivered = true; });
    const closed = once(stream, "close"); [...server.clients].at(-1)!.send(frame);
    expect((await closed)[0]).toBe(code); expect(delivered).toBe(false);
  }
  for (const listener of [() => { throw new Error("consumer closed"); }, async () => { throw new Error("consumer closed"); }]) {
    const stream = await client.connectEvents(listener), closed = once(stream, "close");
    [...server.clients].at(-1)!.send(message);
    expect((await closed)[0]).toBe(1011);
  }
  peer.send(message);
  await expect.poll(() => seen).toEqual(["package:updated"]);
  healthy.close();
});


it("reads ordered bursts, releases an interrupted iterator and reports a lost connection", async ctx => {
  const { client, server } = await fixture(ctx);
  const ready = once(server, "connection"), stream = client.events(), first = stream.next();
  const [peer] = await ready;
  for (let i = 0; i < 64; i++) peer.send(JSON.stringify({ type: "package:updated", action: "registered", packageId: String(i), timestamp: new Date().toISOString() }));
  peer.close(1000);
  const firstResult = await first;
  if (firstResult.done) throw new Error("Stream closed before the burst");
  const received = [firstResult.value];
  for await (const event of stream) received.push(event);
  expect(received.map(event => event.type === "package:updated" ? event.packageId : undefined)).toEqual(Array.from({ length: 64 }, (_, i) => String(i)));

  const controller = new AbortController();
  const nextConnection = once(server, "connection"), interrupted = client.events(controller.signal).next();
  const [nextPeer] = await nextConnection, closed = once(nextPeer, "close");
  controller.abort(new Error("consumer cancelled"));
  await expect(interrupted).rejects.toThrow("consumer cancelled");
  await closed;
  const lastConnection = once(server, "connection"), lastStream = client.events(), last = lastStream.next();
  const [lastPeer] = await lastConnection;
  lastPeer.send(JSON.stringify(received[0])); expect((await last).value).toEqual(received[0]);
  const lost = lastStream.next(); lastPeer.terminate();
  await expect(lost).rejects.toMatchObject({ status: 503 });
});


it("preserves committed events for independent local and WebSocket observers", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-event-delivery-")), daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
  const client = new DaemonClient({ stateDir: dir, fallback: false });
  ctx.onTestFinished(async () => { await client.close(); await daemon.close(); await rm(dir, { recursive: true, force: true }); });
  await daemon.start();
  const remote: string[] = [], local: string[] = [];
  await client.connectEvents(event => { if (event.type === "package:updated") remote.push(event.packageId); });
  daemon.on("event", event => { if (event.type === "package:updated") { event.packageId = "altered"; throw new Error("listener failed"); } });
  daemon.on("event", async event => { if (event.type === "package:updated") throw new Error("listener rejected"); });
  daemon.on("event", event => { if (event.type === "package:updated") local.push(event.packageId); });
  const registered = await client.register({ irVersion: "2.0", id: "notes", name: "Notes", version: "1", description: "",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [] });
  expect(registered.id).toBe("notes");
  expect(local).toEqual(["notes"]);
  await expect.poll(() => remote).toEqual(["notes"]);
  expect((await client.health())?.eventObserverIssue).toMatchObject({ type: "package:updated", count: 2 });
  expect(daemon.registry.observation.notificationIssue).toBeUndefined();
});

it("ends queued pulls when an idle iterator is returned and joins sockets during client shutdown", async ctx => {
  const { client, server } = await fixture(ctx);
  const connected = once(server, "connection"), stream = client.events();
  const first = stream.next(), second = stream.next();
  const [peer] = await connected;
  const peerClosed = once(peer, "close");
  const end = stream.return("finished");
  expect(await Promise.all([first, second])).toEqual([{ done: true, value: undefined }, { done: true, value: undefined }]);
  expect(await end).toEqual({ done: true, value: "finished" });
  await peerClosed;
  const socket = await client.connectEvents(() => {}), closing = client.close();
  expect(client.close()).toBe(closing);
  await closing;
  expect(socket.readyState).toBe(socket.CLOSED);
});
