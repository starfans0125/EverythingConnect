import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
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

it("retains active and keyed receipts when process memory reaches capacity", () => {
  const store = new ReceiptStore();
  const input = { packageId: "p", capabilityId: "write", protocol: "cli" };
  const key = { ...input, idempotencyKey: "completed" };
  const first = store.create(input), cached = store.claim(key).receipt;
  store.markDispatched(first.id);
  store.finish(cached.id, { state: "completed", cachedResult: 42 });
  const other = store.create(input);
  for (let i = 3; i < 2048; i++) store.create(input);
  expect(() => store.create(input)).toThrow(/capacity/);
  store.finish(other.id, { state: "failed" });
  store.create(input);
  expect(store.get(other.id)).toBeUndefined();
  expect(store.get(first.id)?.state).toBe("dispatched");
  expect(store.claim(key)).toMatchObject({ created: false, receipt: { id: cached.id, cachedResult: 42 } });
  store.close();
  expect(store.get(first.id)?.state).toBe("unknown");
});

it("moves memory receipts, replay data and job references into a single durable transaction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-adopt-"));
  const store = new ReceiptStore(), durable = new ReceiptStore();
  const input = { packageId: "p", capabilityId: "write", protocol: "cli" };
  try {
    const key = { ...input, idempotencyKey: "finished" };
    const old = store.claim(key).receipt;
    store.finish(old.id, { state: "completed", cachedResult: false });
    const active = store.create(input), job = { packageId: "p", capabilityId: "write", steps: ["send"], handle: 0 };
    store.markDispatched(active.id);
    store.recordJob(active.id, job);
    const conflict = join(dir, "conflict.sqlite");
    durable.open(conflict);
    const other = durable.create(key);
    expect(() => store.open(conflict)).toThrow();
    expect(durable.list().map(r => r.id)).toEqual([other.id]);
    expect(store.get(active.id)).toMatchObject({ state: "dispatched", jobs: [job] });
    const path = join(dir, "new.sqlite");
    store.open(path);
    expect(store.claim(key)).toMatchObject({ created: false, receipt: { id: old.id, cachedResult: false } });
    store.finish(active.id, { state: "completed" });
    store.close();
    store.open(path);
    expect(store.get(active.id)).toMatchObject({ state: "completed", jobs: [job] });
  } finally { store.close(); durable.close(); await rm(dir, { recursive: true, force: true }); }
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

it("finishes an in-flight direct call when the persistent database becomes available", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-recover-storage-"));
  const client = new DaemonClient({ stateDir: dir });
  let first: ReturnType<DaemonClient["call"]> | undefined;
  try {
    const req = await registerWriter(client, dir, `
      const { existsSync } = await import("node:fs");
      while (!existsSync(new URL("./release", import.meta.url))) await new Promise(r => setTimeout(r, 10));
      return true;`);
    const db = join(dir, "receipts.sqlite");
    await mkdir(db);
    first = client.call({ packageId: req.packageId, capabilityId: req.capabilityId });
    void first.catch(() => {});
    await expect.poll(() => readFile(join(dir, "writes"), "utf8").catch(() => "")).toBe("written\n");
    await rename(db, join(dir, "unavailable"));
    expect(await client.call({ ...req, dryRun: true })).toMatchObject({ ok: true });
    await writeFile(join(dir, "release"), "");
    const result = await first;
    expect(result.ok).toBe(true);
    expect(await client.getReceipt(result.receiptId!)).toMatchObject({ state: "completed" });
    expect(await readFile(join(dir, "writes"), "utf8")).toBe("written\n");
  } finally {
    await writeFile(join(dir, "release"), "");
    await first?.catch(() => {});
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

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

it("replays or refuses an existing key while another SQLite writer holds the reservation lock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-busy-replay-"));
  const client = new DaemonClient({ stateDir: dir }), observer = new ReceiptStore();
  try {
    const request = await registerWriter(client, dir, "return true;");
    const first = await client.call(request);
    const path = join(dir, "receipts.sqlite");
    observer.open(path);
    const active = observer.create({ ...request, idempotencyKey: "active", protocol: "cli" });
    const orphan = observer.create({ ...request, idempotencyKey: "orphan", protocol: "cli" });
    const db = new DatabaseSync(path);
    try {
      db.prepare("UPDATE task_receipts SET owner_pid = NULL, owner_id = NULL WHERE id = ?").run(orphan.id);
      db.exec("BEGIN IMMEDIATE");
      expect(observer.get(orphan.id)?.state).toBe("unknown");
      expect(observer.list(1, "unknown")).toMatchObject([{ id: orphan.id }]);
      expect(await client.call(request)).toMatchObject({ ok: true, receiptId: first.receiptId, deduplicated: true });
      await expect(client.call({ ...request, idempotencyKey: "active" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining(active.id) });
      await expect(client.call({ ...request, idempotencyKey: "orphan" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("'unknown'") });
      expect(db.prepare("SELECT state FROM task_receipts WHERE id = ?").get(orphan.id)?.state).toBe("accepted");
      db.exec("COMMIT");
      expect(await client.call({ ...request, idempotencyKey: "orphan", forceRetryUnknown: true })).toMatchObject({ ok: true });
      expect(await readFile(join(dir, "writes"), "utf8")).toBe("written\nwritten\n");
    } finally { db.close(); }
  } finally { await client.close(); observer.close(); await rm(dir, { recursive: true, force: true }); }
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
        expect(receipt).toMatchObject({ state: "dispatched", idempotencyKey: request.idempotencyKey });
        expect(error).toMatchObject({ status: 503, receiptId: receipt.id, message: expect.stringContaining(receipt.id) });
        expect(error.receiptState).toBeUndefined();
        await expect(client.call(request)).rejects.toMatchObject({ status: 409 });
        db.exec("DROP TRIGGER skip_transition");
        expect(await client.waitForReceipt(receipt.id, { timeoutMs: 3000 })).toMatchObject({ state: "completed" });
        expect(await client.call(request)).toMatchObject({ ok: true, receiptId: receipt.id, deduplicated: true });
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

it.each(["before dispatch", "after dispatch"])("repairs a live writer's receipt when storage returns %s", async phase => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-live-recovery-"));
  const client = new DaemonClient({ stateDir: dir }), observer = new ReceiptStore();
  try {
    const request = await registerWriter(client, dir, "return true;");
    const path = join(dir, "receipts.sqlite");
    observer.open(path);
    const other = observer.create({ packageId: "other", capabilityId: "active", protocol: "cli" });
    observer.markDispatched(other.id);
    const db = new DatabaseSync(path);
    try {
      const unlessDispatch = phase === "after dispatch" ? " AND NEW.state <> 'dispatched'" : "";
      db.exec(`CREATE TRIGGER skip_state BEFORE UPDATE OF state ON task_receipts WHEN NEW.package_id='writer'${unlessDispatch}
        BEGIN SELECT RAISE(IGNORE); END`);
      await expect(client.call(request)).rejects.toMatchObject({ status: 503 });
      const pending = observer.get(request);
      expect(pending?.state).toBe(phase === "after dispatch" ? "dispatched" : "accepted");
      await expect(client.call({ ...request, forceRetryUnknown: true })).rejects.toMatchObject({ status: 409 });
      db.exec("DROP TRIGGER skip_state");
      await expect.poll(() => observer.get(request), { timeout: 3000 }).toMatchObject(phase === "after dispatch"
        ? { id: pending!.id, state: "completed" } : { id: pending!.id, state: "failed", errorKind: "admission_rejected" });
      expect(observer.get(other.id)?.state).toBe("dispatched");
      if (phase === "after dispatch") expect(await client.call(request)).toMatchObject({ ok: true, receiptId: pending!.id, deduplicated: true, output: true });
      else expect(await client.call(request)).toMatchObject({ ok: true });
      expect(await readFile(join(dir, "writes"), "utf8")).toBe("written\n");
    } finally { db.close(); }
  } finally { await client.close(); observer.close(); await rm(dir, { recursive: true, force: true }); }
});

it.each(["ABORT", "ROLLBACK"])("preserves the original key and SQLite error after %s on an explicit retry", async conflict => {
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
      db.exec(`CREATE TRIGGER fail_retry BEFORE INSERT ON task_receipts BEGIN SELECT RAISE(${conflict}, 'retry insert failed'); END`);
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
