import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { convertSoftware, PackageRegistry } from "../dist/index.js";
import { DriverDispatcher } from "@everything-connect/drivers";

it("keeps each returned archive-backed database when another conversion uses the same ID or fails", { timeout: 20_000 }, async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-conversion-store-")), stateDir = join(root, "state");
  const registry = new PackageRegistry({ stateDir }), driver = new DriverDispatcher();
  ctx.onTestFinished(async () => { await driver.close(); await rm(root, { recursive: true, force: true }); });
  const store = join(stateDir, "archives"), legacy = join(store, "reports");
  await mkdir(legacy, { recursive: true }); await writeFile(join(legacy, "user-note.txt"), "retained");

  async function archive(label: string) {
    const dir = join(root, label);
    await mkdir(dir);
    const db = new DatabaseSync(join(dir, "report.sqlite"));
    try { db.exec("CREATE TABLE notes(label TEXT)"); db.prepare("INSERT INTO notes VALUES (?)").run(label); }
    finally { db.close(); }
    const path = join(dir, "reports.zip");
    await promisify(execFile)("python3", ["-m", "zipfile", "-c", path, "report.sqlite"], { cwd: dir });
    return path;
  }

  const options = { id: "reports", verify: false };
  const first = await convertSoftware(registry, { ...options, target: await archive("first"), register: true });
  const second = await convertSoftware(registry, { ...options, target: await archive("second") });
  expect(first.archiveDirectory).toEqual(expect.any(String));
  expect(second.archiveDirectory).toEqual(expect.any(String));
  expect(first.archiveDirectory).not.toBe(second.archiveDirectory);
  for (const result of [first, second]) {
    expect(result.package.capabilities.find(cap => cap.id === "list_notes")?.binding)
      .toMatchObject({ type: "sqlite", dbPath: join(result.archiveDirectory!, "report.sqlite") });
  }
  const entries = (await readdir(store)).sort();
  const replacement = await archive("replacement");
  await expect(convertSoftware(registry, { ...options, target: replacement, register: true, replace: false }))
    .rejects.toMatchObject({ status: 409 });
  expect((await readdir(store)).sort()).toEqual(entries);
  await writeFile(join(root, "bad.zip"), "incomplete download");
  await expect(convertSoftware(registry, { ...options, target: join(root, "bad.zip") })).rejects.toThrow();
  expect((await readdir(store)).sort()).toEqual(entries);
  for (const [pkg, label] of [[first.package, "first"], [second.package, "second"], [registry.get("reports")!, "first"]] as const) {
    expect(await driver.executeCapability(pkg, "list_notes")).toMatchObject({ ok: true, output: [{ label }] });
  }
  // A failed reply after publication must leave the new registry entry callable from another client.
  const register = registry.register.bind(registry);
  vi.spyOn(registry, "register").mockImplementationOnce(async (...args) => {
    await register(...args);
    throw new Error("lost registration reply");
  });
  await expect(convertSoftware(registry, { ...options, target: replacement, register: true, replace: true }))
    .rejects.toThrow("lost registration reply");
  const cold = new PackageRegistry({ stateDir });
  await cold.refresh();
  expect(await driver.executeCapability(cold.get("reports")!, "list_notes")).toMatchObject({ ok: true, output: [{ label: "replacement" }] });
  expect(await readFile(join(legacy, "user-note.txt"), "utf8")).toBe("retained");
});
