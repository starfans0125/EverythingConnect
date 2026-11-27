import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DaemonClient } from "../dist/index.js";

it("applies the same byte limit and UTF-8 rules to local OpenAPI ingest and conversion", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-spec-file-")), client = new DaemonClient({ stateDir: join(root, "state") });
  ctx.onTestFinished(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
  const path = join(root, "notes.json");
  const spec = { openapi: "3.1.0", info: { title: "笔记�", version: "1" }, servers: [{ url: "https://example.invalid" }],
    paths: { "/notes": { get: { operationId: "read", responses: { "200": { description: "OK" } } } } } };
  const valid = Buffer.from("\ufeff" + JSON.stringify(spec)), broken = Buffer.from(valid);
  broken[broken.indexOf("笔记")] = 0xff;
  const ingest = () => client.ingest({ kind: "openapi", fileOrUrl: path, register: true, id: "notes" });
  const convert = () => client.convert({ target: path, register: false, verify: false });
  await writeFile(path, broken);
  for (const read of [ingest, convert]) await expect(read()).rejects.toThrow(/UTF-8/);
  await truncate(path, 8 * 1024 * 1024 + 1);
  for (const read of [ingest, convert]) await expect(read()).rejects.toThrow(/8 MiB/);
  expect(await client.listPackages()).toEqual([]);
  await writeFile(path, valid);
  expect(await ingest()).toMatchObject({ id: "notes", name: "笔记�" });
  expect(await convert()).toMatchObject({ detectedKind: "openapi", package: { name: "笔记�" } });
});
