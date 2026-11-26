import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);
async function pipes(worker: string, readyMarker?: string) {
  // Exercise the supported pipe fallback without changing the host's Python installation.
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", `
    import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const access = fs.accessSync; fs.accessSync = (path, ...args) => {
      if (String(path).endsWith('/python3')) throw new Error('pipe fixture');
      return access(path, ...args);
    };
    syncBuiltinESMExports();
    const {PtyTerminalDriver} = await import(process.argv[1]);
    const result = await new PtyTerminalDriver().execute({type:'pty',command:process.execPath,args:['-e',process.argv[2]],
      inputTemplate:'input',readyMarker:process.argv[3] || undefined,doneMarker:'DONE'}, {}, {timeoutMs:2500});
    console.log(JSON.stringify({ok:result.ok,text:result.output?.text,errorKind:result.errorKind}));
  `, new URL("../dist/index.js", import.meta.url).href, worker, readyMarker ?? ""], { timeout: 5000 });
  return JSON.parse(stdout);
}

it("preserves fragmented UTF-8 on stdout when stderr interleaves", async () => {
  const result = await pipes(`
    const {setTimeout:pause}=require('node:timers/promises');
    process.stdin.once('data',async()=>{const bytes=Buffer.from('界');process.stdout.write(bytes.subarray(0,1));await pause(30);
      process.stderr.write('note ');await pause(30);process.stdout.write(bytes.subarray(1));await pause(20);process.stdout.write('DONE');});`);
  expect(result).toEqual({ ok: true, text: "note 界" });
});

it("bounds stderr-only output and matches split markers only after input is submitted", async () => {
  const overflow = await pipes(`process.stdin.once('data',()=>process.stderr.end(Buffer.alloc(8*1024*1024+1,120)));`);
  expect(overflow).toMatchObject({ ok: false, errorKind: "output_limit" });
  const result = await pipes(`
    const {setTimeout:pause}=require('node:timers/promises');
    process.stdout.write('stale DONE RE');setTimeout(()=>process.stdout.write('ADY>stale DONE'),15);
    process.stdin.once('data',async()=>{process.stdout.write('reply D');await pause(15);process.stdout.write('ONE');});`, "READY>");
  expect(result).toEqual({ ok: true, text: "reply" });
});
