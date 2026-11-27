import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi, type TestContext } from "vitest";
import { AuditStore, readAuditHistory, readAuditStorage, readAuditSummaries } from "../src/audit-store.js";
import type { AuditEntry } from "../dist/index.js";
import { SafetyGuard } from "../src/safety-guard.js";
import { auditFileIdentity, auditFileId } from "../src/audit-database.js";
import { startAuditWalWorker } from "../src/audit-maintenance.js";

const entry = (id: string): AuditEntry => ({ id, timestamp: new Date().toISOString(), packageId: "notes", capabilityId: "save", protocol: "cli",
  safetyLevel: "mutating", args: {}, dryRun: false, status: "completed", durationMs: 1, resultSummary: "saved", evidenceUsed: [] });
async function temporary(ctx: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "ec-audit-store-"));
  ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

it.for(["primary", "checkpoint"] as const)("returns excess free pages in idle batches for a new %s database", { timeout: 30_000 }, async (kind, ctx) => {
  const path = join(await temporary(ctx), "audit.sqlite"), store = new AuditStore(path, 4), db = new DatabaseSync(path);
  let reader: DatabaseSync | undefined;
  try {
    if (kind === "checkpoint") db.exec("CREATE TRIGGER hold BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END");
    for (let i = 0; i < 4; i++) store.append({ ...entry("large-" + i), args: { body: "a".repeat(600_000) } });
    reader = new DatabaseSync(kind === "primary" ? path : join(path + ".pending", store.storeId + ".sqlite"));
    reader.exec("PRAGMA wal_checkpoint(TRUNCATE); BEGIN");
    const old = reader.prepare("SELECT json_extract(entry,'$.id') AS id FROM " + (kind === "primary" ? "audit_entries" : "pending_audits") + " ORDER BY id");
    const ids = old.all(); expect(ids).toHaveLength(4);
    for (let i = 0; i < 4; i++) store.append(entry("small-" + i));
    const before = store.storage()[kind]!;
    expect(before.autoVacuum).toBe("incremental"); expect(before.reusableBytes).toBeGreaterThan(1024 * 1024);
    const observations = store.summaries().map(row => [row.id, row.entryRevision]);
    await expect.poll(() => store.storage()[kind]!.reusableBytes, { timeout: 8000 }).toBeLessThan(1024 * 1024);
    expect(store.summaries().map(row => [row.id, row.entryRevision])).toEqual(observations);
    expect(store.history({ auditId: "large-3" })).toEqual([]);
    expect(old.all()).toEqual(ids);
    reader.exec("END");
    await expect.poll(() => store.storage()[kind]!.databaseBytes, { timeout: 8000 }).toBeLessThan(1_300_000);
  } finally { reader?.close(); db.close(); await store.closeWhenIdle(); }
  expect(readAuditStorage(path)[kind]!.databaseBytes).toBeLessThan(1_300_000);
});

it("opens a redirected audit directory independently while the original store remains open", async ctx => {
  const root = await temporary(ctx), original = join(root, "original"), replacement = join(root, "replacement"), current = join(root, "current");
  await mkdir(original); await mkdir(replacement); await symlink(original, current, "junction");
  const path = join(current, "audit.sqlite"), first = new AuditStore(path);
  try {
    first.append(entry("first"));
    const prepared = new AuditStore(join(replacement, "audit.sqlite"));
    try { prepared.append(entry("second")); } finally { await prepared.closeWhenIdle(); }
    await unlink(current); await symlink(replacement, current, "junction");
    expect(() => first.append(entry("stale"))).toThrow(/replaced/);
    expect(readAuditHistory(path).map(row => row.id)).toEqual(["second"]);
    const next = new AuditStore(path);
    try { next.append(entry("third")); } finally { await next.closeWhenIdle(); }
  } finally { await first.closeWhenIdle(); }
  expect(readAuditHistory(join(original, "audit.sqlite")).map(row => row.id)).toEqual(["first"]);
  expect(readAuditHistory(path).map(row => row.id)).toEqual(["third", "second"]);
});

it("refuses to checkpoint a different database placed at the recorded path", async ctx => {
  const dir = await temporary(ctx), path = join(dir, process.platform === "win32" ? "reports %23 #.sqlite" : "reports % ? #.sqlite"), store = new AuditStore(path, 4);
  const request = { path, storeId: store.storeId, primary: auditFileId(auditFileIdentity(path)!) };
  store.close(); await rename(path, path + ".original");
  const other = new DatabaseSync(path); other.exec("CREATE TABLE notes(title TEXT); INSERT INTO notes VALUES ('preserved')"); other.close();
  await chmod(path, 0o600); const preserved = await readFile(path);
  await expect(startAuditWalWorker(request).done).rejects.toThrow(/replaced/);
  expect(await readFile(path)).toEqual(preserved);
});

it("upgrades original histories in place and preserves entries across old and new writers", async ctx => {
  const dir = await temporary(ctx), path = join(dir, "audit.sqlite");
  const legacy = new DatabaseSync(path); await chmod(path, 0o600);
  legacy.exec("CREATE TABLE audit_entries(sequence INTEGER PRIMARY KEY,entry TEXT NOT NULL) STRICT");
  legacy.prepare("INSERT INTO audit_entries(entry) VALUES (?)").run(JSON.stringify(entry("old")));
  const store = new AuditStore(path, 3);
  try {
    expect(store.storage().primary?.autoVacuum).toBe("none");
    expect(store.load().map(a => a.id)).toEqual(["old"]);
    store.append(entry("new"));
    legacy.prepare("INSERT INTO audit_entries(entry) VALUES (?)").run(JSON.stringify(entry("older-binary")));
    store.append(entry("latest"));
    expect(store.load().map(a => a.id)).toEqual(["new","older-binary","latest"]);
    legacy.exec("BEGIN IMMEDIATE");
    const observer = new AuditStore(path, 3);
    try { expect(observer.storeId).toBe(store.storeId); expect(observer.load()).toEqual(store.load()); }
    finally { observer.close(); }
  } finally { legacy.close(); store.close(); }
});

it("deduplicates retries, rejects conflicting IDs and keeps late recovery behind the retention cutoff", async ctx => {
  const dir = await temporary(ctx), path = join(dir, "audit.sqlite"), store = new AuditStore(path, 2);
  try {
    const early = store.prepare(entry("early")), later = store.prepare(entry("later"));
    store.commit(later); store.commit(early); store.commit(later);
    expect(store.load().map(a => a.id)).toEqual(["early","later"]);
    expect(() => store.commit({ ...later, encoded: JSON.stringify({ ...entry("later"), status: "blocked" }) })).toThrow(/different audit entry/);
    store.append(entry("last")); store.commit(early);
    expect(store.load().map(a => a.id)).toEqual(["later","last"]);
    const wider = new AuditStore(path, 5);
    try {
      wider.commit(early); expect(wider.load().map(a => a.id)).toEqual(["later","last"]);
    } finally { wider.close(); }
    const foreign = new AuditStore(join(dir, "other.sqlite"), 2);
    try { expect(() => foreign.commit(later)).toThrow(/another store/); expect(foreign.load()).toEqual([]); }
    finally { foreign.close(); }
  } finally { store.close(); }
});

it("preserves unrelated databases and orphan journals and detects replacement of a live audit file", async ctx => {
  const dir = await temporary(ctx), path = join(dir, "audit.sqlite");
  const foreign = new DatabaseSync(path); foreign.exec("CREATE TABLE notes(body TEXT);INSERT INTO notes VALUES ('keep')"); foreign.close();
  await chmod(path, 0o600); const bytes = await readFile(path);
  expect(() => new AuditStore(path, 5)).toThrow(/recognized audit history/);
  expect(await readFile(path)).toEqual(bytes);
  const missing = join(dir, "orphan.sqlite"); await writeFile(missing + "-wal", "keep", { mode: 0o600 });
  expect(() => new AuditStore(missing, 5)).toThrow(/without its database/);
  expect(await readFile(missing + "-wal", "utf8")).toBe("keep");
  expect(await readdir(dir)).not.toContain("orphan.sqlite");
  if (process.platform === "win32") return;
  const live = join(dir, "live.sqlite"), store = new AuditStore(live, 3);
  try {
    await rename(live, live + "-moved"); await writeFile(live, "replacement", { mode: 0o600 });
    expect(() => store.append(entry("new"))).toThrow(/replaced/);
    expect(await readFile(live, "utf8")).toBe("replacement");
  } finally { store.close(); }
});

it("inherits the stored retention and follows later changes across concurrent primary and checkpoint writers", async ctx => {
  const path = join(await temporary(ctx), "audit.sqlite"), original = new AuditStore(path, 2);
  const local = new AuditStore(path), db = new DatabaseSync(path);
  try {
    expect(db.prepare("SELECT capacity FROM audit_config").get()?.capacity).toBe(2);
    const owner = new AuditStore(path, 4);
    try {
      for (const id of ["one", "two", "three", "four"]) local.append(entry(id));
      expect(original.load().map(row => row.id)).toEqual(["one", "two", "three", "four"]);
      db.exec("BEGIN IMMEDIATE");
      for (const id of ["five", "six", "seven", "eight"]) expect(original.append(entry(id))).toBe("writer-checkpoint");
      expect(local.history().map(row => row.id)).toEqual(["eight", "seven", "six", "five"]);
      db.exec("COMMIT");
    } finally { if (db.isTransaction) db.exec("ROLLBACK"); owner.close(); }
    const reduced = new AuditStore(path, 1);
    try {
      local.append(entry("nine")); original.append(entry("ten"));
      expect(local.load().map(row => row.id)).toEqual(["ten"]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM audit_entries").get()?.n).toBe(1);
    } finally { reduced.close(); }
  } finally { db.close(); local.close(); original.close(); }
});

it.for([[false, false], [true, false], [false, true], [true, true]])(
  "retains a fresh observation after another writer's clock moves ahead (peer and local checkpoint %j)", async ([peerPending, localPending], ctx) => {
    const path = join(await temporary(ctx), "audit.sqlite"), local = new AuditStore(path, 2), peer = new AuditStore(path);
    const db = new DatabaseSync(path), prepare = peer.prepare.bind(peer);
    const expired = local.prepare(entry("expired"));
    let future = expired.order + 86_400_000_000n;
    peer.prepare = item => ({ ...prepare(item), order: future++ });
    function write(pending: boolean, store: AuditStore, id: string) {
      if (pending) db.exec("BEGIN IMMEDIATE");
      try { expect(store.append({ ...entry(id), receiptId: id + "-receipt" })).toBe(pending ? "writer-checkpoint" : undefined); }
      finally { if (pending) db.exec("ROLLBACK"); }
    }
    try {
      local.commit(expired);
      for (const id of ["first", "second", "third"]) write(peerPending, peer, id);
      write(localPending, local, "fresh");
      expect(readAuditHistory(path).map(row => row.id)).toEqual(["fresh", "third"]);
      expect(local.summaries({ receiptId: "fresh-receipt" }).map(row => row.id)).toEqual(["fresh"]);
      local.commit(expired);
      expect(local.history().map(row => row.id)).toEqual(["fresh", "third"]);
    } finally { db.close(); local.close(); peer.close(); }
  });

it("reports exhausted sequence space without wrapping a new original into expired history", async ctx => {
  const path = join(await temporary(ctx), "audit.sqlite"), writer = new AuditStore(path, 2), local = new AuditStore(path);
  try {
    writer.commit({ ...writer.prepare(entry("last")), order: (1n << 63n) - 1n });
    expect(() => local.append(entry("past-end"))).toThrow(/sequence range exhausted/);
    expect(readAuditHistory(path).map(row => row.id)).toEqual(["last"]);
  } finally { local.close(); writer.close(); }
});

it("reads old audit rows without upgrading them or creating a missing history", async ctx => {
  const dir = await temporary(ctx), path = join(dir, "audit.sqlite");
  expect(readAuditHistory(path)).toEqual([]); expect(await readdir(dir)).toEqual([]);
  const legacy = new DatabaseSync(path), original = entry("original");
  legacy.exec("CREATE TABLE audit_entries(sequence INTEGER PRIMARY KEY,entry TEXT NOT NULL) STRICT");
  legacy.prepare("INSERT INTO audit_entries(entry) VALUES(?)").run(JSON.stringify(original)); legacy.close(); await chmod(path, 0o600);
  const bytes = await readFile(path);
  expect(readAuditHistory(path, { auditId: "original" })).toEqual([original]);
  expect(readAuditHistory(path, { receiptId: "no-old-link" })).toEqual([]);
  expect(await readFile(path)).toEqual(bytes); expect(await readdir(dir)).toEqual(["audit.sqlite"]);
});

it("applies retention across primary and pending records before filtering, including in a fresh reader", async ctx => {
  const dir = await temporary(ctx), path = join(dir, "audit.sqlite"), store = new AuditStore(path, 3), db = new DatabaseSync(path);
  try {
    store.append({ ...entry("old"), packageId: "archived" }); store.append(entry("keep"));
    db.exec("CREATE TRIGGER omit_one BEFORE INSERT ON audit_entries WHEN json_extract(NEW.entry,'$.id')='pending' BEGIN SELECT RAISE(IGNORE); END");
    expect(store.append({ ...entry("pending"), receiptId: "task/8", capabilityId: "write" })).toBe("writer-checkpoint");
    store.append(entry("new"));
    db.exec("BEGIN IMMEDIATE");
    expect(readAuditHistory(path).map(e => e.id)).toEqual(["new","pending","keep"]);
    expect(store.history({ packageId: "archived" })).toEqual([]);
    expect(readAuditHistory(path, { packageId: "archived" })).toEqual([]);
    expect(readAuditHistory(path, { auditId: "pending", receiptId: "task/8", capabilityId: "write" })).toMatchObject([{ id: "pending", auditSource: "writer-checkpoint" }]);
    expect(readAuditHistory(path, { auditId: "pending", receiptId: "different" })).toEqual([]);
    expect(db.prepare("SELECT count(*) AS n FROM audit_entries").get()?.n).toBe(3);
  } finally { db.close(); store.close(); }
});

it("checks a pending rank without decoding unrelated payloads and reports damaged selected evidence", async ctx => {
  const dir = await temporary(ctx), path = join(dir, "audit.sqlite"), store = new AuditStore(path, 8), db = new DatabaseSync(path);
  db.exec("CREATE TRIGGER hold BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END");
  store.append({ ...entry("other"), args: { data: "x".repeat(400000) } }); store.append(entry("wanted"));
  const side = new DatabaseSync(join(path + ".pending", store.storeId + ".sqlite"));
  try {
    side.prepare("UPDATE pending_audits SET entry='{}' WHERE id='other'").run();
    expect(readAuditHistory(path, { auditId: "wanted" })).toMatchObject([{ id: "wanted" }]);
    expect(() => readAuditHistory(path, { auditId: "other" })).toThrow(/digest/);
    side.prepare("UPDATE pending_audits SET ordering=0 WHERE id='other'").run();
    expect(() => readAuditHistory(path)).toThrow(/header mismatch/);
  } finally { side.close(); db.close(); store.close(); }
});

it.for(["primary","checkpoint","partial"])("flushes volatile observations to available storage during shutdown (%s)", async (mode, ctx) => {
  const dir = await temporary(ctx), path = join(dir, "audit.sqlite"), store = new AuditStore(path, 8), db = new DatabaseSync(path);
  db.exec("CREATE TRIGGER hold BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END");
  store.append(entry("create-journal"));
  const side = new DatabaseSync(join(path+".pending",store.storeId+".sqlite"));
  side.exec("CREATE TRIGGER refuse BEFORE INSERT ON pending_audits BEGIN SELECT RAISE(IGNORE); END");
  try {
    for (const id of ["first","stuck"]) expect(() => store.append(entry(id))).toThrow(/Checkpoint write failed/);
    if (mode !== "checkpoint") db.exec("DROP TRIGGER hold");
    if (mode === "checkpoint") side.exec("DROP TRIGGER refuse");
    if (mode === "partial") {
      db.exec("CREATE TRIGGER only_one BEFORE INSERT ON audit_entries WHEN json_extract(NEW.entry,'$.id')='stuck' BEGIN SELECT RAISE(IGNORE); END");
      expect(() => store.close()).toThrow(/1 audit entry could not be persisted/);
    } else store.close();
    const saved = readAuditHistory(path);
    expect(saved.map(a => a.id)).toEqual(mode === "partial" ? ["first","create-journal"] : ["stuck","first","create-journal"]);
    expect(saved.find(a => a.id === "first")?.auditSource).toBe(mode === "checkpoint" ? "writer-checkpoint" : undefined);
  } finally { db.close(); side.close(); }
});

it("keeps the original checkpoint when the committed primary row changes before cleanup", async ctx => {
  const dir = await temporary(ctx), path = join(dir, "audit.sqlite"), store = new AuditStore(path, 5), db = new DatabaseSync(path);
  const healthy = { ...entry("healthy"), receiptId: "healthy-task" }; store.append(healthy);
  db.exec("CREATE TRIGGER hold BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END");
  const original = { ...entry("observed"), receiptId: "changed-task" };
  expect(store.append(original)).toBe("writer-checkpoint");
  const journal = new DatabaseSync(join(path + ".pending", store.storeId + ".sqlite"));
  const commit = store.commit.bind(store); let edited = false;
  try {
    store.commit = record => {
      commit(record);
      if (!edited) { edited = true; db.prepare("UPDATE audit_entries SET entry=? WHERE json_extract(entry,'$.id')=?").run(JSON.stringify({ ...original, resultSummary: "external change" }), original.id); }
    };
    db.exec("DROP TRIGGER hold");
    await expect.poll(() => edited).toBe(true);
    expect(journal.prepare("SELECT entry FROM pending_audits WHERE id=?").get(original.id)?.entry).toBe(JSON.stringify(original));
    expect(db.prepare("SELECT json_extract(entry,'$.resultSummary') AS s FROM audit_entries WHERE json_extract(entry,'$.id')=?").get(original.id)?.s).toBe("external change");
    expect(() => readAuditHistory(path, { auditId: original.id })).toThrow(/Conflicting audit observations/);
    expect(() => readAuditHistory(path, { receiptId: original.receiptId })).toThrow(/Conflicting audit observations/);
    expect(readAuditHistory(path, { auditId: healthy.id })).toEqual([healthy]);
    expect(readAuditHistory(path, { receiptId: healthy.receiptId })).toEqual([healthy]);
    db.prepare("UPDATE audit_entries SET entry=? WHERE json_extract(entry,'$.id')=?").run(JSON.stringify(original), original.id);
    await expect.poll(() => journal.prepare("SELECT count(*) AS n FROM pending_audits").get()?.n, { timeout: 3000 }).toBe(0);
    expect(readAuditHistory(path)).toEqual([original, healthy]);
  } finally { journal.close(); db.close(); store.close(); }
});

it("recovers independent volatile entries at shutdown when one ID belongs to a different primary record", async ctx => {
  const dir = await temporary(ctx), path = join(dir, "audit.sqlite"), store = new AuditStore(path, 8), db = new DatabaseSync(path);
  db.exec("CREATE TRIGGER hold BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END");
  store.append(entry("seed"));
  const journal = new DatabaseSync(join(path + ".pending", store.storeId + ".sqlite"));
  try {
    journal.exec("CREATE TRIGGER hold BEFORE INSERT ON pending_audits BEGIN SELECT RAISE(IGNORE); END");
    const first = entry("first"), conflict = entry("conflict"), last = entry("last");
    for (const record of [first, conflict, last]) expect(() => store.append(record)).toThrow(/Checkpoint write failed/);
    db.exec("DROP TRIGGER hold");
    const different = { ...conflict, resultSummary: "separate observation" };
    db.prepare("INSERT INTO audit_entries(entry) VALUES (?)").run(JSON.stringify(different));
    let failure: unknown;
    try { store.close(); } catch (error) { failure = error; }
    expect(readAuditHistory(path, { auditId: first.id })).toEqual([first]);
    expect(readAuditHistory(path, { auditId: last.id })).toEqual([last]);
    expect(readAuditHistory(path, { auditId: conflict.id })).toEqual([different]);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/1 audit entry.*conflict/);
  } finally { journal.close(); db.close(); }
});

it("binds primary bytes to the original audit and receipt and isolates an unrelated lookup", async ctx => {
  const path = join(await temporary(ctx), "audit.sqlite"), store = new AuditStore(path, 8);
  const report = { ...entry("report"), receiptId: "first-receipt" }, other = { ...entry("other"), receiptId: "other-receipt" };
  store.append(report); store.append(other); store.close();
  const db = new DatabaseSync(path);
  try {
    const original = JSON.stringify(report), changed = { ...report, id: "misfiled-id", receiptId: "misfiled-receipt", resultSummary: "wrong report" };
    db.prepare("UPDATE audit_entries SET entry=? WHERE entry=?").run(JSON.stringify(changed), original);
    for (const filter of [{ auditId: report.id }, { receiptId: report.receiptId }, { auditId: changed.id }, { receiptId: changed.receiptId }]) {
      expect(() => readAuditHistory(path, filter)).toThrow(/verify the retained audit/);
    }
    expect(readAuditHistory(path, { receiptId: other.receiptId })).toEqual([other]);
    db.prepare("UPDATE audit_entries SET entry=? WHERE entry=?").run(original, JSON.stringify(changed));
    expect(readAuditHistory(path, { auditId: report.id })).toEqual([report]);
    db.prepare("DELETE FROM audit_entries WHERE entry=?").run(original);
    expect(() => readAuditHistory(path, { receiptId: report.receiptId })).toThrow(/verify the retained audit/);
    expect(readAuditHistory(path, { auditId: other.id })).toEqual([other]);
  } finally { db.close(); }
});

it("rejects a missing primary witness and removes both copies at the normal retention boundary", async ctx => {
  const path = join(await temporary(ctx), "audit.sqlite"), store = new AuditStore(path, 2), db = new DatabaseSync(path);
  try {
    store.append(entry("first")); store.append(entry("second")); store.append(entry("third"));
    expect(readAuditHistory(path, { auditId: "first" })).toEqual([]);
    expect(db.prepare("SELECT count(*) AS n FROM audit_primary_proofs").get()?.n).toBe(2);
    db.prepare("DELETE FROM audit_primary_proofs WHERE json_extract(summary,'$.id')='second'").run();
    expect(() => store.history({ auditId: "second" })).toThrow(/verify the retained audit/);
    db.prepare("UPDATE audit_entries SET audit_seal=NULL WHERE json_extract(entry,'$.id')='third'").run();
    expect(() => readAuditHistory(path, { auditId: "third" })).toThrow(/verify the retained audit/);
  } finally { store.close(); db.close(); }
});

it("reads a sealed overview without decoding its body and fully rechecks changed or older rows", async ctx => {
  const path = join(await temporary(ctx), "audit.sqlite"), store = new AuditStore(path, 4), db = new DatabaseSync(path);
  try {
    const report = { ...entry("report"), args: { text: "r".repeat(300_000) } }, encoded = JSON.stringify(report);
    store.append(report);
    const parse = vi.spyOn(JSON, "parse");
    try {
      const [brief] = readAuditSummaries(path, { auditId: report.id });
      expect(brief).toMatchObject({ id: report.id, entryRevision: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(brief).not.toHaveProperty("args");
      expect(parse.mock.calls.some(([text]) => text === encoded)).toBe(false);
    } finally { parse.mockRestore(); }
    const change = db.prepare("UPDATE audit_entries SET entry=? WHERE json_extract(entry,'$.id')=?");
    change.run(JSON.stringify({ ...report, resultSummary: "changed" }), report.id);
    expect(() => readAuditSummaries(path, { auditId: report.id })).toThrow(/verify the retained audit/);
    change.run(encoded, report.id);
    expect(store.summaries()[0].id).toBe(report.id);
    expect(db.prepare("SELECT count(*) AS n FROM audit_projection_tokens").get()?.n).toBe(0);
    const second = entry("second"); store.append(second);
    const sql = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='audit_invalidate_projection'").get()!.sql);
    db.exec("DROP TRIGGER audit_invalidate_projection");
    change.run(JSON.stringify({ ...second, resultSummary: "changed before trigger returned" }), second.id);
    db.exec(sql);
    expect(() => readAuditSummaries(path, { auditId: second.id })).toThrow(/verify the retained audit/);
    expect(readAuditSummaries(path, { auditId: report.id })).toHaveLength(1);
  } finally { db.close(); store.close(); }
});

it("keeps a healthy receipt query available when another checkpoint body is unreadable", async ctx => {
  const path = join(await temporary(ctx), "audit.sqlite"), store = new AuditStore(path, 4), primary = new DatabaseSync(path);
  primary.exec("CREATE TRIGGER hold BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END");
  const wanted = { ...entry("wanted"), receiptId: "report-receipt" }, other = { ...entry("other"), receiptId: "other-receipt" };
  store.append(wanted); store.append(other);
  const journal = new DatabaseSync(join(path + ".pending", store.storeId + ".sqlite"));
  try {
    journal.prepare("UPDATE pending_audits SET entry='{}' WHERE id=?").run(other.id);
    expect(readAuditSummaries(path, { receiptId: wanted.receiptId })).toMatchObject([{ id: wanted.id }]);
    expect(readAuditHistory(path, { receiptId: wanted.receiptId })).toMatchObject([{ id: wanted.id }]);
    expect(() => readAuditSummaries(path, { receiptId: other.receiptId })).toThrow(/digest/);
    journal.prepare("UPDATE pending_audits SET entry=? WHERE id=?").run(JSON.stringify({ ...other, receiptId: "misfiled" }), other.id);
    expect(() => readAuditHistory(path, { receiptId: "misfiled" })).toThrow(/digest/);
  } finally { journal.close(); primary.close(); store.close(); }
});

it("coalesces audit openings without blocking the lock owner's timer or cancelling another reader", async ctx => {
  const path = join(await temporary(ctx), "audit.sqlite"), lock = new DatabaseSync(path), guard = new SafetyGuard();
  await chmod(path, 0o600); lock.exec("CREATE TABLE audit_entries(sequence INTEGER PRIMARY KEY,entry TEXT NOT NULL) STRICT; BEGIN EXCLUSIVE");
  const cancelled = new AbortController(), first = guard.openAuditWhenAvailable(path, cancelled.signal), second = guard.openAuditWhenAvailable(path);
  const released = setTimeout(() => lock.exec("ROLLBACK"), 80);
  try {
    cancelled.abort(new Error("first caller left")); await expect(first).rejects.toThrow("first caller left");
    await second; expect(guard.auditPath).toBe(path); expect(guard.listAudit()).toEqual([]);
  } finally { clearTimeout(released); if (lock.isTransaction) lock.exec("ROLLBACK"); lock.close(); await guard.close(); }
});

it.skipIf(process.platform === "win32")("rejects replacement of the audit file while waiting to open it", async ctx => {
  const path = join(await temporary(ctx), "audit.sqlite"), lock = new DatabaseSync(path), guard = new SafetyGuard();
  await chmod(path, 0o600); lock.exec("CREATE TABLE audit_entries(sequence INTEGER PRIMARY KEY,entry TEXT NOT NULL) STRICT; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
  try {
    const waiting = guard.openAuditWhenAvailable(path), failed = expect(waiting).rejects.toThrow(/replaced/);
    await rename(path, path + ".old"); await writeFile(path, "", { mode: 0o600 });
    await failed; expect(await readFile(path, "utf8")).toBe(""); expect(guard.auditPath).toBeUndefined();
  } finally { lock.close(); await guard.close(); }
});

it("projects checkpoint metadata from its verified head and falls back to the original when the projection is damaged", async ctx => {
  const path = join(await temporary(ctx), "audit.sqlite"), store = new AuditStore(path, 4), primary = new DatabaseSync(path);
  primary.exec("CREATE TRIGGER hold BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END");
  const record = { ...entry("notes"), receiptId: "task", args: { note: "n".repeat(300_000) } }, raw = JSON.stringify(record);
  store.append(record); store.close();
  const journal = new DatabaseSync(join(path + ".pending", store.storeId + ".sqlite"));
  try {
    const parse = vi.spyOn(JSON, "parse");
    let revision: string;
    try {
      const [brief] = readAuditSummaries(path, { receiptId: record.receiptId });
      expect(brief).toMatchObject({ id: record.id, auditSource: "writer-checkpoint" }); revision = brief.entryRevision;
      expect(parse.mock.calls.some(([text]) => text === raw)).toBe(false);
    } finally { parse.mockRestore(); }
    journal.prepare("UPDATE pending_summaries SET summary='{}' WHERE id=?").run(record.id);
    expect(readAuditSummaries(path, { auditId: record.id })).toMatchObject([{ id: record.id, entryRevision: revision }]);
    expect(primary.prepare("SELECT count(*) AS n FROM audit_entries").get()?.n).toBe(0);
  } finally { journal.close(); primary.close(); }
});
