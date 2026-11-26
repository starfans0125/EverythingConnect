import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "@everything-connect/daemon";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));

it("deduplicates calls across CLI processes and a subsequently started daemon", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-keyed-cli-"));
  const client = new DaemonClient({ stateDir });
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 });
  const run = (...args: string[]) => exec(process.execPath, [cli, ...args], {
    env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 10_000,
  });
  const invoke = (...extra: string[]) => run("call-once", "import.7", "sink", "append", "--json", ...extra);
  let first: ReturnType<typeof invoke> | undefined;
  try {
    const entryFile = join(stateDir, "append.mjs");
    await writeFile(entryFile, [
      'import { appendFile } from "node:fs/promises";',
      'import { existsSync } from "node:fs";',
      'import { setTimeout } from "node:timers/promises";',
      'export default async ({ value }) => {',
      '  await appendFile(new URL("./writes", import.meta.url), value + "\\n");',
      '  while (!existsSync(new URL("./release", import.meta.url))) await setTimeout(10);',
      '  return value;',
      '}',
    ].join("\n"));
    await client.register({
      irVersion: "2.0", id: "sink", name: "Sink", version: "1.0.0", sourceType: "custom",
      description: "CLI receipt fixture", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false },
      capabilities: [{
        id: "append", name: "Append", description: "Append a value", safetyLevel: "mutating",
        inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
        binding: { type: "script", entryFile }, evidence: [],
      }],
    });

    first = invoke("--value", "first");
    // Observe a rejected launcher immediately even if the marker never appears.
    void first.catch(() => {});
    await expect.poll(() => readFile(join(stateDir, "writes"), "utf8").catch(() => ""), { timeout: 5_000 }).toBe("first\n");
    const [active] = await client.listReceipts();
    expect(active.state).toBe("dispatched");
    const lookup = (key: string, capability = "append") => run("receipt-key", key, "sink", capability, "--json");
    expect(JSON.parse((await lookup("import.7")).stdout)).toMatchObject({ id: active.id, state: "dispatched" });
    await expect(run("receipt", active.id, "--wait", "100", "--json")).rejects.toMatchObject({
      stderr: expect.stringContaining("last observed state dispatched"),
    });
    const watcher = run("receipt-key", "import.7", "sink", "append", "--wait", "5000", "--json");
    void watcher.catch(() => {});
    expect(await client.listReceipts(1, "completed")).toEqual([]);
    await Promise.all([1, 2, 3].map(() => expect(invoke("--value", "first", "--force-retry-unknown"))
      .rejects.toMatchObject({ stderr: expect.stringContaining("already in flight (receipt " + active.id + ")") })));

    await writeFile(join(stateDir, "release"), "");
    expect(JSON.parse((await first).stdout)).toMatchObject({ ok: true, output: "first", receiptId: active.id });
    expect(JSON.parse((await watcher).stdout)).toMatchObject({ id: active.id, state: "completed" });
    const locked = new DatabaseSync(join(stateDir, "receipts.sqlite"));
    try {
      locked.exec("BEGIN IMMEDIATE");
      expect(JSON.parse((await invoke("--value", "first")).stdout)).toMatchObject({ receiptId: active.id, deduplicated: true });
    } finally { locked.close(); }
    await daemon.start();
    expect(JSON.parse((await invoke("--value", "first")).stdout)).toMatchObject({
      ok: true, output: "first", receiptId: active.id, deduplicated: true,
    });
    await expect(invoke("--value", "changed")).rejects.toMatchObject({ stderr: expect.stringContaining("different arguments") });
    expect(JSON.parse((await run("receipt", active.id, "--json")).stdout)).toMatchObject({ state: "completed", id: active.id });
    const found = JSON.parse((await lookup("import.7")).stdout);
    expect(found).toMatchObject({ state: "completed", id: active.id });
    expect(found).not.toHaveProperty("cachedResult");
    await expect(lookup("import.7", "other")).rejects.toMatchObject({ stderr: expect.stringContaining("Unknown receipt") });
    expect(await readFile(join(stateDir, "writes"), "utf8")).toBe("first\n");

    const old = daemon.receiptStore.create({ packageId: "sink", capabilityId: "append", protocol: "cli", idempotencyKey: "import.8" });
    daemon.receiptStore.finish(old.id, { state: "unknown" });
    const second = ["call-once", "import.8", "sink", "append", "--value", "second", "--json"];
    await expect(run(...second)).rejects.toMatchObject({ stderr: expect.stringContaining(old.id) });
    const retried = JSON.parse((await run(...second, "--force-retry-unknown")).stdout);
    expect(retried).toMatchObject({ ok: true, output: "second" });
    expect(JSON.parse((await lookup("import.8")).stdout)).toMatchObject({ state: "completed", id: retried.receiptId });
    expect(retried.receiptId).not.toBe(old.id);
    expect(await readFile(join(stateDir, "writes"), "utf8")).toBe("first\nsecond\n");
    const filtered = JSON.parse((await run("receipt", "--state", "unknown", "--limit", "1", "--json")).stdout);
    expect(filtered).toMatchObject([{ id: old.id, state: "unknown" }]);
  } finally {
    if (first) {
      await writeFile(join(stateDir, "release"), "");
      await first.catch(() => {});
    }
    await Promise.all([client.close(), daemon.close()]);
    await rm(stateDir, { recursive: true, force: true });
  }
}, 20_000);
