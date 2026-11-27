import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { expect, it } from "vitest";
import { DaemonClient } from "../dist/index.js";

it("isolates malformed event frames and failed subscribers from other event streams", async ctx => {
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
