import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, type TestContext } from "vitest";
import { validateConnectPackage } from "@everything-connect/ir";
import { exportStandalonePackage } from "../dist/index.js";

const run = promisify(execFile);
async function example(ctx: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ec-generic-runner-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const entryFile = join(root, "worker.mjs");
  await writeFile(entryFile, [
    'import { appendFile } from "node:fs/promises";',
    'export default async ({ count = 1 }) => {',
    '  await appendFile(new URL("./calls", import.meta.url), "called\\n");',
    '  return { text: "界".repeat(count) };',
    '};',
  ].join("\n"));
  const pkg = validateConnectPackage({ irVersion: "2.0", id: "generic", name: "Runner", version: "1.0.0",
    description: "Fixture", sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: false, mcp: true, acp: false },
    capabilities: [{ id: "emit", name: "Emit", description: "Return text", safetyLevel: "mutating", evidence: [],
      inputSchema: { type: "object", properties: { count: { type: "integer" } }, additionalProperties: false }, binding: { type: "script", entryFile } }] });
  const { outDir } = await exportStandalonePackage(pkg, { outDir: join(root, "toolkit"), target: "mcp" });
  const call = (runner: string, args: string[]) => run(runner.endsWith(".py") ? "python3" : process.execPath, [join(outDir, runner), ...args],
    { maxBuffer: 4 * 1024 * 1024, timeout: 10_000 });
  return { root, outDir, call };
}

it("delivers complete UTF-8 JSON to piped Node and Python callers", async ctx => {
  const { call, outDir } = await example(ctx);
  for (const runner of ["scripts/invoke.mjs", "scripts/invoke.py"]) {
    const { stdout } = await call(runner, ["emit", '{"count":500000}']);
    const result = JSON.parse(stdout);
    expect(result.ok).toBe(true);
    expect(result.output.text.length).toBe(500000);
    expect(Buffer.byteLength(result.output.text)).toBe(1_500_000);
  }
  const { stdout } = await run("python3", ["-c", "import sys; sys.path.insert(0,'scripts'); import invoke; print(len(invoke.invoke_capability('emit',{'count':500000})['output']['text']))"],
    { cwd: outDir, env: { ...process.env, NODE_BINARY: process.execPath, PYTHONIOENCODING: "ascii" } });
  expect(stdout.trim()).toBe("500000");
});

it.skipIf(process.platform === "win32")("forwards termination to an executing worker and flushes the cancellation result", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-invoke-stop-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const worker = join(root, "wait.mjs");
  await writeFile(worker, [
    "import { writeFileSync, existsSync } from 'node:fs';",
    "writeFileSync(new URL('./pid', import.meta.url), String(process.pid));",
    "setInterval(() => { if (existsSync(new URL('./finish', import.meta.url))) process.exit(0); }, 25);",
    "setTimeout(() => process.exit(0), 5000);",
  ].join("\n"));
  const pkg = validateConnectPackage({ irVersion: "2.0", id: "waiter", name: "Wait", version: "1", description: "",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: false, mcp: true, acp: false },
    capabilities: [{ id: "wait", name: "Wait", description: "Cancellable wait", safetyLevel: "read-only", evidence: [],
      inputSchema: { type: "object" }, binding: { type: "exec", binary: process.execPath, argsTemplate: [worker] } }] });
  const { outDir } = await exportStandalonePackage(pkg, { outDir: join(root, "kit"), target: "mcp" });
  const child = spawn(process.execPath, [join(outDir, "scripts/invoke.mjs"), "wait"], { stdio: ["ignore", "pipe", "inherit"] });
  const closed = once(child, "close");
  let text = "";
  child.stdout.on("data", chunk => { text += chunk.toString(); });
  try {
    await expect.poll(() => readFile(join(root, "pid"), "utf8").catch(() => ""), { timeout: 3000 }).toMatch(/^\d+$/);
    const pid = Number(await readFile(join(root, "pid"), "utf8"));
    child.kill("SIGTERM");
    expect((await closed)[0]).toBe(143);
    expect(JSON.parse(text)).toMatchObject({ ok: false, errorKind: "cancelled" });
    await expect.poll(() => {
      try { process.kill(pid, 0); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
    }).toBe(false);
  } finally { await writeFile(join(root, "finish"), ""); await closed; }
});

it("rejects unknown options and extra positional arguments before a write is dispatched", async ctx => {
  const { call, root } = await example(ctx);
  for (const runner of ["scripts/invoke.mjs", "scripts/invoke.py"]) {
    for (const extra of ["--dry-rnu", "extra"]) {
      await expect(call(runner, ["emit", "{}", extra])).rejects.toMatchObject({ code: 2 });
    }
  }
  await expect(access(join(root, "calls"))).rejects.toMatchObject({ code: "ENOENT" });
});
