import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, type TestContext } from "vitest";
import { PtyTerminalDriver } from "../dist/index.js";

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
