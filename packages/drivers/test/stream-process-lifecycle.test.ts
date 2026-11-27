import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, type TestContext } from "vitest";
import { connectAcp, PtyTerminalDriver, type AcpSession } from "../dist/index.js";

async function scratch(ctx: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "ec-stream-worker-"));
  ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}

async function interactiveFixture(ctx: TestContext) {
  const root = await scratch(ctx);
  const worker = join(root, "interactive.mjs");
  await writeFile(worker, [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync, existsSync } from "node:fs";',
    'import { fileURLToPath } from "node:url";',
    'const stop = fileURLToPath(new URL("./stop", import.meta.url));',
    'const grandchild = spawn(process.execPath, ["-e", "const fs=require(\'node:fs\'); setInterval(()=>{if(fs.existsSync(process.argv[1])) process.exit()},25); setTimeout(()=>process.exit(),6000)", stop], { stdio: "ignore" });',
    'writeFileSync(new URL("./pids", import.meta.url), JSON.stringify([process.pid, grandchild.pid]));',
    'process.stdout.write("READY>");',
    'process.stdin.once("data", () => { if (process.argv[2] === "done") process.stdout.write("reply END_TURN"); });',
    'setInterval(() => { if (existsSync(stop)) process.exit(); }, 25);',
    'setTimeout(() => process.exit(), 6000);',
  ].join("\n"));
  const pids = async (): Promise<number[]> => JSON.parse(await readFile(join(root, "pids"), "utf8"));
  const ready = () => expect.poll(() => readFile(join(root, "pids"), "utf8").catch(() => ""), { timeout: 3000 }).toMatch(/^\[/);
  ctx.onTestFinished(async () => {
    await writeFile(join(root, "stop"), "");
    for (const pid of await pids().catch(() => [])) {
      if (!alive(pid)) continue;
      const command = await promisify(execFile)("ps", ["-p", String(pid), "-o", "command="]).catch(() => undefined);
      if (command?.stdout.includes(root + "/")) {
        try { process.kill(pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    }
  });
  return { worker, ready, pids };
}

it.skipIf(process.platform === "win32").for(["done", "cancel"])("reaps the PTY worker and its ordinary descendants on %s", async (mode, ctx) => {
  const f = await interactiveFixture(ctx);
  const controller = new AbortController();
  const running = new PtyTerminalDriver().execute({
    type: "pty", command: process.execPath, args: [f.worker, mode], inputTemplate: "go", readyMarker: "READY>", doneMarker: "END_TURN",
  }, {}, { signal: controller.signal, timeoutMs: 4000 });
  try {
    await f.ready();
    if (mode === "cancel") controller.abort(new Error("caller closed"));
    const result = await running;
    if (mode === "done") expect(result).toMatchObject({ ok: true, output: { text: "reply" } });
    else expect(result).toMatchObject({ ok: false, errorKind: "cancelled", error: "caller closed" });
    const pids = await f.pids();
    await expect.poll(() => pids.filter(alive), { timeout: 800 }).toEqual([]);
  } finally {
    controller.abort();
    await running;
  }
});

it.skipIf(process.platform === "win32")("releases a live PTY group when its Node controller is killed", async ctx => {
  const f = await interactiveFixture(ctx);
  const owner = spawn(process.execPath, ["--input-type=module", "-e", `
    const { PtyTerminalDriver } = await import(process.argv[1]);
    await new PtyTerminalDriver().execute({ type:'pty', command:process.execPath, args:[process.argv[2],'wait'],
      readyMarker:'READY>', doneMarker:'END_TURN', inputTemplate:'go' }, {}, { timeoutMs:6000 });
  `, new URL("../dist/index.js", import.meta.url).href, f.worker], { stdio: "ignore" });
  const exited = once(owner, "exit");
  try {
    await f.ready();
    const pids = await f.pids();
    owner.kill("SIGKILL");
    await exited;
    await expect.poll(() => pids.filter(alive), { timeout: 1000 }).toEqual([]);
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    await exited;
  }
});

it.skipIf(process.platform === "win32").for(["close", "agent-exit", "cancel-setup"])(
  "releases the ACP worker group and inherited stdout on %s", async (mode, ctx) => {
    const dir = await scratch(ctx);
    const script = join(dir, "agent.mjs"), marker = join(dir, "pids"), stopFile = join(dir, "stop");
    await writeFile(script, [
      'import { spawn } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      'const [mode, marker, stop] = process.argv.slice(2);',
      'const helper = spawn(process.execPath, ["-e", "setInterval(()=>{if(require(\'node:fs\').existsSync(process.argv[1]))process.exit()},25);setTimeout(()=>process.exit(),6000)", stop], { stdio: ["ignore","inherit","ignore"] });',
      'writeFileSync(marker, JSON.stringify([process.pid, helper.pid]));',
      'for await (const line of createInterface({ input: process.stdin })) {',
      '  const { id, method, params } = JSON.parse(line);',
      '  if (id === undefined || mode === "cancel-setup") continue;',
      '  if (method === "session/prompt" && mode === "agent-exit") process.exit(0);',
      '  const result = method === "initialize" ? { protocolVersion: params.protocolVersion, agentCapabilities: {} }',
      '    : method === "session/new" ? { sessionId: "local" } : { stopReason: "end_turn" };',
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");',
      '}',
    ].join("\n"));
    const controller = new AbortController();
    let session: AcpSession | undefined;
    const opening = connectAcp({ command: process.execPath, args: [script, mode, marker, stopFile] }, { signal: controller.signal, timeoutMs: 3000 });
    void opening.catch(() => {});
    try {
      await expect.poll(() => readFile(marker, "utf8").catch(() => ""), { timeout: 2500 }).toMatch(/^\[/);
      const pids = JSON.parse(await readFile(marker, "utf8")) as number[];
      if (mode === "cancel-setup") {
        controller.abort(new Error("stop setup"));
        await expect(opening).rejects.toThrow();
      } else {
        session = await opening;
        if (mode === "close") {
          expect(await session.prompt("hello", AbortSignal.timeout(1500))).toMatchObject({ ok: true });
          await session.close();
        } else await expect(session.prompt("exit", AbortSignal.timeout(1500))).rejects.toThrow();
      }
      await expect.poll(() => pids.filter(alive), { timeout: 900 }).toEqual([]);
    } finally {
      controller.abort();
      await session?.close();
      await writeFile(stopFile, "");
      await opening.catch(() => {});
    }
  },
);

it("finishes closing the ACP process before releasing its working directory", async ctx => {
  const dir = await scratch(ctx), agent = join(dir, "local-agent.mjs");
  await writeFile(agent, [
    'import { createInterface } from "node:readline";',
    'for await (const line of createInterface({ input: process.stdin })) {',
    '  const { id, method, params } = JSON.parse(line);',
    '  if (id === undefined) continue;',
    '  const result = method === "initialize" ? { protocolVersion: params.protocolVersion, agentCapabilities: {} } : { sessionId: String(process.pid) };',
    '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");',
    '}',
  ].join("\n"));
  const session = await connectAcp({ command: process.execPath, args: [agent], cwd: dir });
  const pid = Number(session.sessionId);
  try {
    expect(alive(pid)).toBe(true);
    await Promise.all([session.close(), session.close()]);
    expect(alive(pid)).toBe(false);
  } finally { await session.close(); }
});

it("delivers ACP command updates to concurrent subscribers after one cancels", async ctx => {
  const dir = await scratch(ctx), agent = join(dir, "catalog-agent.mjs");
  await writeFile(agent, [
    'import { createInterface } from "node:readline";',
    'import { existsSync } from "node:fs";',
    'const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");',
    'for await (const line of createInterface({ input: process.stdin })) {',
    '  const { id, method, params } = JSON.parse(line); if (id === undefined) continue;',
    '  if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {} } });',
    '  if (method === "session/new") {',
    '    send({ id, result: { sessionId: "work" } });',
    '    const poll = setInterval(() => { if (!existsSync("publish")) return; clearInterval(poll);',
    '      send({method: "session/update", params: {sessionId: "work", update: {sessionUpdate: "available_commands_update",',
    '        availableCommands: [{name: "read", description: "Read"}]}}}); }, 10);',
    '  }',
    '}',
  ].join("\n"));
  const session = await connectAcp({ command: process.execPath, args: [agent], cwd: dir });
  const stop = new AbortController(), bound = AbortSignal.timeout(3000);
  try {
    const cancelled = session.waitForCommands(10_000, stop.signal).catch(error => error);
    const readers = Promise.all([session.waitForCommands(10_000, bound), session.waitForCommands(10_000, bound)]);
    stop.abort(new Error("caller left"));
    expect(await cancelled).toMatchObject({ message: "caller left" });
    await writeFile(join(dir, "publish"), "");
    for (const commands of await readers) expect(commands).toEqual([{ name: "read", description: "Read" }]);
  } finally { await session.close(); }
});
