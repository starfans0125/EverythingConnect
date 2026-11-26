import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, type TestContext } from "vitest";
import { PackageRegistry } from "../dist/index.js";

async function state(ctx: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-registry-"));
  ctx.onTestFinished(() => rm(stateDir, { recursive: true, force: true }));
  return stateDir;
}

function pkg(id: string, dependency?: string, target = "read") {
  const read = { id: "read", name: "Read", description: "Read", safetyLevel: "read-only",
    inputSchema: { type: "object" }, binding: { type: "exec", binary: process.execPath, argsTemplate: ["--version"] }, evidence: [] };
  const capabilities = dependency ? [read, { ...read, id: "flow", binding: {
    type: "pipeline", steps: [{ id: "step", packageId: dependency, capabilityId: target }],
  } }] : [read];
  return { irVersion: "2.0", id, name: id, version: "1.0.0", description: "Registry fixture",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities };
}

it("restores a valid federated catalog independently of filename order and validates it once", async ctx => {
  const stateDir = await state(ctx);
  const writer = new PackageRegistry({ stateDir });
  await writer.register(pkg("z-source"));
  await writer.register(pkg("m-transform", "z-source"));
  await writer.register(pkg("a-report", "m-transform", "flow"));
  let validations = 0;
  const registry = new PackageRegistry({ stateDir, validateSnapshot: () => { validations++; } });
  expect((await registry.loadAll()).map(p => p.id)).toEqual(["a-report", "m-transform", "z-source"]);
  expect(registry.listQuarantined()).toEqual([]);
  expect(validations).toBe(1);
});

it("keeps mutually dependent packages with acyclic capabilities when isolating bad neighbors", async ctx => {
  const stateDir = await state(ctx);
  const dir = join(stateDir, "packages");
  await mkdir(dir);
  const files = [pkg("a", "b"), pkg("b", "a"), pkg("c", "d", "flow"), pkg("d", "c", "flow"), pkg("needs-missing", "absent"), pkg("z")];
  for (const file of files) await writeFile(join(dir, file.id + ".json"), JSON.stringify(file));
  await writeFile(join(dir, "bad.json"), "{");
  const registry = new PackageRegistry({ stateDir });
  expect((await registry.loadAll()).map(p => p.id)).toEqual(["a", "b", "z"]);
  expect(registry.listQuarantined().map(q => q.filename)).toEqual(["bad.json", "c.json", "d.json", "needs-missing.json"]);
  expect(await readFile(join(dir, "bad.json"), "utf8")).toBe("{");
  await writeFile(join(dir, "absent.json"), JSON.stringify(pkg("absent")));
  expect((await registry.loadAll()).map(p => p.id)).toEqual(["a", "absent", "b", "needs-missing", "z"]);
});
