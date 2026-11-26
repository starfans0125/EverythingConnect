import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { DaemonClient, ReceiptStore } from "../dist/index.js";

it.each(["process memory", "SQLite"])("lists metadata separately from replayable payloads in %s", backend => {
  const store = new ReceiptStore();
  if (backend === "SQLite") store.open(":memory:");
  try {
    const input = { packageId: "p", capabilityId: "write", protocol: "cli" };
    const uncertain = store.create(input);
    store.finish(uncertain.id, { state: "unknown" });
    const complete = store.create({ ...input, idempotencyKey: "cached" });
    const result = { ok: true, output: ["original"] };
    expect(store.finish(complete.id, { state: "completed", cachedResult: result })).not.toHaveProperty("cachedResult");
    expect(store.get(complete.id)).not.toHaveProperty("cachedResult");
    expect(store.list(1, "unknown")).toMatchObject([{ id: uncertain.id }]);
    const [metadata] = store.list(1, "completed");
    expect(metadata).not.toHaveProperty("cachedResult");
    metadata.state = "failed";
    expect(store.findByIdempotencyKey("p", "write", "cached")).toMatchObject({ state: "completed", cachedResult: result });
    expect(store.list(NaN)).toHaveLength(2);
  } finally { store.close(); }
});

async function registerWriter(client: DaemonClient, stateDir: string, body: string) {
  const entryFile = join(stateDir, "write.mjs");
  await writeFile(entryFile, [
    'import { appendFile } from "node:fs/promises";',
    'export default async () => {',
    '  await appendFile(new URL("./writes", import.meta.url), "written\\n");',
    body,
    '}',
  ].join("\n"));
  await client.register({
    irVersion: "2.0", id: "writer", name: "Writer", version: "1.0.0", description: "Receipt fixture",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false },
    capabilities: [{
      id: "write", name: "Write", description: "Append a line", safetyLevel: "mutating",
      inputSchema: { type: "object", additionalProperties: false }, binding: { type: "script", entryFile }, evidence: [],
    }],
  });
  return { packageId: "writer", capabilityId: "write", idempotencyKey: "batch.1" };
}

it("keeps a completed write deduplicated after restart when its result exceeded the cache limit", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-receipt-replay-"));
  const first = new DaemonClient({ stateDir });
  const retry = new DaemonClient({ stateDir });
  try {
    const request = await registerWriter(first, stateDir, 'return "界".repeat(180_000);');
    const result = await first.call(request);
    expect(result.ok).toBe(true);
    expect(Buffer.byteLength(result.output as string)).toBe(540_000);
    expect(result.receiptId).toBeDefined();
    await first.close();

    for (const forceRetryUnknown of [false, true]) {
      const error = await retry.call({ ...request, forceRetryUnknown }).then(() => undefined, reason => reason);
      expect(error).toMatchObject({ status: 409, message: expect.stringContaining(result.receiptId!) });
    }
    expect(await retry.listReceipts()).toMatchObject([{ id: result.receiptId, state: "completed", idempotencyKey: "batch.1" }]);
    expect(await readFile(join(stateDir, "writes"), "utf8")).toBe("written\n");
  } finally {
    await Promise.all([first.close(), retry.close()]);
    await rm(stateDir, { recursive: true, force: true });
  }
});

it("blocks an implicit retry when a write reports an error after changing external state", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-receipt-uncertain-"));
  const client = new DaemonClient({ stateDir });
  try {
    const request = await registerWriter(client, stateDir, 'throw new Error("response lost");');
    const result = await client.call(request);
    expect(result.ok).toBe(false);
    expect(await client.getReceipt(result.receiptId!)).toMatchObject({ state: "unknown", error: "response lost" });
    await expect(client.call(request)).rejects.toMatchObject({ status: 409 });
    expect(await readFile(join(stateDir, "writes"), "utf8")).toBe("written\n");
  } finally {
    await client.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

it("does not dispatch a keyed call when its persistent store cannot open", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-receipt-unavailable-"));
  const client = new DaemonClient({ stateDir });
  try {
    const request = await registerWriter(client, stateDir, "return true;");
    await writeFile(join(stateDir, "receipts.sqlite"), "unreadable SQLite fixture");
    await expect(client.call(request)).rejects.toMatchObject({ status: 503 });
    await expect(readFile(join(stateDir, "writes"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await client.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

it.each(["accepted", "dispatched", "completed"] as const)("checks that SQLite recorded the %s transition", async state => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-transition-"));
  const client = new DaemonClient({ stateDir: dir });
  const observer = new ReceiptStore();
  try {
    const path = join(dir, "receipts.sqlite");
    observer.open(path);
    const request = await registerWriter(client, dir, "return true;");
    const db = new DatabaseSync(path);
    try {
      const event = state === "accepted" ? "INSERT" : "UPDATE OF state";
      db.exec(`CREATE TRIGGER skip_transition BEFORE ${event} ON task_receipts WHEN NEW.state = '${state}'
        BEGIN SELECT RAISE(IGNORE); END`);
      if (state === "completed") {
        const error = await client.call(request).catch(cause => cause);
        const [receipt] = observer.list(1);
        expect(receipt).toMatchObject({ state: "unknown", idempotencyKey: request.idempotencyKey });
        expect(error).toMatchObject({ status: 503, message: expect.stringContaining(receipt.id) });
        await expect(client.call(request)).rejects.toMatchObject({ status: 409 });
        expect(await readFile(join(dir, "writes"), "utf8")).toBe("written\n");
      } else {
        if (state === "accepted") await expect(client.call(request)).rejects.toThrow(/receipt/i);
        else expect(await client.call(request)).toMatchObject({ ok: false, errorKind: "admission_rejected" });
        await expect(readFile(join(dir, "writes"))).rejects.toMatchObject({ code: "ENOENT" });
        db.exec("DROP TRIGGER skip_transition");
        expect(await client.call(request)).toMatchObject({ ok: true });
        expect(await readFile(join(dir, "writes"), "utf8")).toBe("written\n");
      }
    } finally { db.close(); }
  } finally {
    await client.close();
    observer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps the original key when persisting an explicit retry fails", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-receipt-retry-"));
  const client = new DaemonClient({ stateDir });
  const store = new ReceiptStore();
  try {
    const dbPath = join(stateDir, "receipts.sqlite");
    store.open(dbPath);
    const request = { packageId: "demo", capabilityId: "version", idempotencyKey: "retry.1" };
    const prior = store.create({ ...request, protocol: "http" });
    store.finish(prior.id, { state: "unknown" });
    await client.register({
      irVersion: "2.0", id: "demo", name: "Demo", version: "1.0.0", description: "Retry fixture",
      sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false },
      capabilities: [{
        id: "version", name: "Version", description: "Node version", safetyLevel: "read-only",
        inputSchema: { type: "object" }, binding: { type: "exec", binary: process.execPath, argsTemplate: ["--version"] }, evidence: [],
      }],
    });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TRIGGER fail_retry BEFORE INSERT ON task_receipts BEGIN SELECT RAISE(ABORT, 'retry insert failed'); END");
      await expect(client.call({ ...request, forceRetryUnknown: true })).rejects.toThrow("retry insert failed");
      db.exec("DROP TRIGGER fail_retry");
    } finally { db.close(); }
    expect(store.findByIdempotencyKey("demo", "version", "retry.1")).toMatchObject({ id: prior.id, state: "unknown" });
    await expect(client.call(request)).rejects.toMatchObject({ status: 409 });
  } finally {
    await client.close();
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
