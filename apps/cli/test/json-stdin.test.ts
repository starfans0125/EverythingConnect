import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, type TestContext } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "@everything-connect/daemon";
import { exportStandalonePackage } from "@everything-connect/codegen";

const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const large = "输入🙂".repeat(120_000);

async function fixture(ctx: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ec-cli-stdin-"));
  const stateDir = join(root, "state");
  const client = new DaemonClient({ stateDir });
  ctx.onTestFinished(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
  const entryFile = join(root, "measure.mjs");
  await writeFile(entryFile, [
    'import { createHash } from "node:crypto"; import { appendFile } from "node:fs/promises";',
    'export default async ({text}) => {',
    '  await appendFile(new URL("./calls",import.meta.url), "call\\n");',
    '  return {bytes:Buffer.byteLength(text),sha256:createHash("sha256").update(text).digest("hex")};',
    '};',
  ].join("\n"));
  const pkg = await client.register({ irVersion: "2.0", id: "sink", name: "Sink", version: "1.0.0", description: "JSON stdin fixture",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [{
      id: "measure", name: "Measure", description: "Count bytes", safetyLevel: "mutating", evidence: [],
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }, binding: { type: "script", entryFile },
    }] });
  const pipe = async (command: string, args: string[], input: Buffer | string) => {
    const child = spawn(command, args, { cwd: root, env: { ...process.env, ECONNECT_HOME: stateDir }, stdio: ["pipe", "pipe", "pipe"] });
    const closed = once(child, "close");
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on("data", c => out.push(c)); child.stderr.on("data", c => err.push(c));
    child.stdin.on("error", () => {}); child.stdin.end(input);
    const [code] = await closed;
    return { code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() };
  };
  return { root, stateDir, client, pkg, pipe, payload: JSON.stringify({ text: large }),
    expected: { bytes: Buffer.byteLength(large), sha256: createHash("sha256").update(large).digest("hex") } };
}

it("accepts piped JSON beyond argv limits in direct and HTTP calls and preserves keyed deduplication", async ctx => {
  const f = await fixture(ctx);
  const cmd = [cli, "call-once", "stdin.1", "sink", "measure", "--input-json", "-", "--json"];
  const first = await f.pipe(process.execPath, cmd, f.payload);
  expect(first.code, first.stderr).toBe(0);
  const result = JSON.parse(first.stdout);
  expect(result.output).toEqual(f.expected);
  const daemon = new EverythingConnectDaemon({ stateDir: f.stateDir, port: 0 });
  try {
    await daemon.start();
    const repeated = await f.pipe(process.execPath, cmd, f.payload);
    expect(repeated.code, repeated.stderr).toBe(0);
    expect(JSON.parse(repeated.stdout)).toMatchObject({ receiptId: result.receiptId, deduplicated: true, output: f.expected });
  } finally { await daemon.close(); }
  expect(await readFile(join(f.root, "calls"), "utf8")).toBe("call\n");
}, 10_000);

it("keeps invalid UTF-8, non-objects and over-limit input out of the driver", async ctx => {
  const f = await fixture(ctx);
  const cmd = [cli, "call", "sink", "measure", "--input-json", "-", "--json"];
  for (const [input, expected] of [
    [Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d]), /UTF-8/i], ["[]", /object/i],
    [Buffer.alloc(8 * 1024 * 1024 + 1, 32), /8 MiB/],
  ] as const) {
    const result = await f.pipe(process.execPath, cmd, input);
    expect(result.code).toBe(1); expect(result.stderr).toMatch(expected);
  }
  expect(await f.client.listReceipts()).toEqual([]);
});

it("delivers the same large input through exported Node, shell and Python SDK entry points", async ctx => {
  const f = await fixture(ctx);
  const { outDir } = await exportStandalonePackage(f.pkg, { outDir: join(f.root, "kit"), target: "all" });
  const commands: [string, string[]][] = [
    [process.execPath, [join(outDir, "bin/cli.mjs"), "measure", "--input-json", "-", "--json"]],
    [process.execPath, [join(outDir, "scripts/invoke.mjs"), "measure", "-"]],
  ];
  if (process.platform !== "win32") commands.push([join(outDir, "scripts/invoke.sh"), ["measure", "-"]]);
  for (const [bin, args] of commands) {
    const response = await f.pipe(bin, args, f.payload);
    expect(response.code, response.stderr || response.stdout.slice(0, 400)).toBe(0);
    expect(JSON.parse(response.stdout).output).toEqual(f.expected);
  }
  const { stdout } = await promisify(execFile)("python3", ["-c",
    'import sys,json;sys.path.insert(0,"scripts");import invoke;print(json.dumps(invoke.invoke_capability("measure",{"text":"输入🙂"*120000})["output"]))'],
    { cwd: outDir, env: { ...process.env, NODE_BINARY: process.execPath } });
  expect(JSON.parse(stdout)).toEqual(f.expected);
}, 12_000);

it.skipIf(process.platform === "win32").for(["direct", "HTTP"])("forwards CLI termination and retains the dispatched write receipt in %s mode", { timeout: 10_000 }, async (mode, ctx) => {
  const f = await fixture(ctx);
  const worker = join(f.root, "wait.mjs");
  await writeFile(worker, [
    "import {writeFileSync,existsSync} from 'node:fs';",
    "writeFileSync(new URL('./pid',import.meta.url),String(process.pid));",
    "setInterval(()=>{if(existsSync(new URL('./stop',import.meta.url))) process.exit(0)},25);",
    "setTimeout(()=>process.exit(0),6000);",
  ].join("\n"));
  await f.client.updatePackage("sink", { ...f.pkg, capabilities: [{ ...f.pkg.capabilities[0], inputSchema: { type: "object" },
    binding: { type: "exec", binary: process.execPath, argsTemplate: [worker] } }] });
  const daemon = mode === "HTTP" ? new EverythingConnectDaemon({ stateDir: f.stateDir, port: 0 }) : undefined;
  await daemon?.start();
  const child = spawn(process.execPath, [cli, "call-once", "interrupt", "sink", "measure", "--json"], {
    env: { ...process.env, ECONNECT_HOME: f.stateDir }, stdio: "ignore",
  });
  const closed = once(child, "close");
  try {
    await expect.poll(() => readFile(join(f.root, "pid"), "utf8").catch(() => ""), { timeout: 3500 }).toMatch(/^\d+$/);
    const pid = Number(await readFile(join(f.root, "pid"), "utf8"));
    child.kill("SIGTERM");
    expect(await closed).toEqual([143, null]);
    await expect.poll(() => {
      try { process.kill(pid, 0); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return false; throw e; }
    }).toBe(false);
    await expect.poll(() => f.client.listReceipts(1, "unknown")).toMatchObject([{ idempotencyKey: "interrupt", errorKind: "cancelled" }]);
  } finally {
    await writeFile(join(f.root, "stop"), "");
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed; await daemon?.close();
  }
});
