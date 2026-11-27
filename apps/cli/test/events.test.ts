import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DaemonClient, EverythingConnectDaemon } from "@everything-connect/daemon";
import { expect, it } from "vitest";

it("prints one JSON line per matching daemon event and closes the subscription at its limit", { timeout: 20_000 }, async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-cli-events-"));
  const daemon = new EverythingConnectDaemon({ stateDir: root, port: 0 }), client = new DaemonClient({ stateDir: root, fallback: false });
  ctx.onTestFinished(async () => { await client.close(); await daemon.close(); await rm(root, { recursive: true, force: true }); });
  await daemon.start();
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const command = promisify(execFile)(process.execPath, [cli, "events", "--state-dir", root, "--type", "package:updated", "--limit", "2"], { timeout: 12_000 });
  await Promise.race([
    expect.poll(() => daemon.health().eventSubscribers, { timeout: 8000 }).toBe(1),
    command.then(() => { throw new Error("Event reader exited before subscribing"); }),
  ]);
  const pkg = { id: "notes", name: "文档", version: "1", irVersion: "2.0", description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [{ id: "read", name: "Read", description: "", safetyLevel: "read-only",
      inputSchema: { type: "object" }, evidence: [], binding: { type: "sqlite", dbPath: ":memory:", sql: "SELECT 1 AS value" } }] };
  await client.register(pkg);
  expect(await client.call({ packageId: pkg.id, capabilityId: "read" })).toMatchObject({ ok: true, output: [{ value: 1 }] });
  await client.register({ ...pkg, id: "reports" });
  const { stdout, stderr } = await command;
  expect(stderr).toBe("");
  expect(stdout.trimEnd().split("\n").map(line => JSON.parse(line))).toEqual(["notes", "reports"].map(packageId => ({
    type: "package:updated", action: "registered", packageId, timestamp: expect.any(String),
  })));
  await expect.poll(() => daemon.health().eventSubscribers).toBe(0);
});
