import { execFile, fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "../dist/index.js";

it("keeps ambiguous and damaged discovery records out of the connection path and its diagnostics", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-discovery-input-")), client = new DaemonClient({ stateDir: dir });
  ctx.onTestFinished(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); });
  const token = randomBytes(32).toString("hex"), path = join(dir, "daemon.json");
  for (const contents of ['{"pid":1,"pid":2,"token":"' + token + '"}', token, Buffer.alloc(4097)]) {
    await writeFile(path, contents, { mode: 0o600 });
    const error = await client.health().then(() => "", e => String(e.message));
    expect(error).toMatch(/(?:Invalid|Unsafe) daemon discovery/);
    expect(error).not.toContain(token);
  }
});

it("reopens discovery if the name is replaced after opening the old record", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-discovery-change-"));
  ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const lib = new URL("../dist/index.js", import.meta.url).href;
  const script = `
    import fs from 'node:fs/promises'; import {syncBuiltinESMExports} from 'node:module';
    import {join} from 'node:path'; import {randomBytes} from 'node:crypto';
    const root=process.argv[1], dir=join(root,'current'), old=join(root,'old'), next=join(root,'next');
    await fs.mkdir(old);await fs.mkdir(next);await fs.symlink(old,dir,'junction');
    const path=join(dir,'daemon.json');
    const token=randomBytes(32).toString('hex');
    await fs.writeFile(path,JSON.stringify({pid:process.pid,token,port:1}),{mode:0o600});
    await fs.writeFile(join(next,'daemon.json'),JSON.stringify({pid:process.pid,token}),{mode:0o600});
    const open=fs.open;let count=0;
    fs.open=async function(name,...options) {
      const f=await open(name,...options);
      if(name===path && ++count===1){await fs.unlink(dir);await fs.symlink(next,dir,'junction')}
      return f;
    };
    syncBuiltinESMExports();
    const {DaemonClient}=await import(process.argv[2]);const client=new DaemonClient({stateDir:dir,fallback:false});
    try { await client.health(); } catch(e) { console.log(JSON.stringify({count,message:e.message})); }
    finally { await client.close(); }
  `;
  const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, dir, lib]);
  expect(JSON.parse(result.stdout)).toMatchObject({ count: 2, message: expect.stringMatching(/starting/i) });
});

it("admits one process per state directory and reclaims its record after an ungraceful exit", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-discovery-lease-"));
  const probe = join(dir, "probe.mjs"), stateDir = join(dir, "state");
  const children: ChildProcess[] = [];
  ctx.onTestFinished(async () => {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode) return;
      const ended = once(child, "exit"); child.kill(); await ended;
    }));
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(probe, `
    const {EverythingConnectDaemon}=await import(process.argv[3]);
    const daemon=new EverythingConnectDaemon({stateDir:process.argv[2],port:0});
    process.on('message',async msg=>{
      if(msg==='start'){
        try{await daemon.start();process.send('owner')}catch(e){process.send(/already owns/.test(e.message)?'contender':e.message)}
      } else process.exit(0);
    });
    process.send('ready');
  `);
  const spawn = async () => {
    const child = fork(probe, [stateDir, new URL("../dist/index.js", import.meta.url).href], { silent: true, execArgv: [] });
    children.push(child);
    expect((await once(child, "message"))[0]).toBe("ready");
    return child;
  };
  const peers = await Promise.all([spawn(), spawn(), spawn()]);
  const states = await Promise.all(peers.map(async child => {
    const reply = once(child, "message"); child.send("start"); return (await reply)[0];
  }));
  expect(states.slice().sort()).toEqual(["contender", "contender", "owner"]);
  const owner = peers[states.indexOf("owner")], ended = once(owner, "exit");
  owner.send("exit-without-close"); await ended;
  const next = new EverythingConnectDaemon({ stateDir, port: 0 });
  try { await next.start(); expect(next.url).toMatch(/^http:/); } finally { await next.close(); }
}, 40_000);

it.for([false, true])("retries atomic discovery publication only while it owns the record (replaced %s)", { timeout: 20_000 }, async (replaced, ctx) => {
  const dir = await mkdtemp(join(tmpdir(), "ec-discovery-publish-"));
  ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const script = `
    import fs from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';
    import {join} from 'node:path';import {randomBytes} from 'node:crypto';
    const dir=await fs.realpath(process.argv[1]), replaced=process.argv[3]==='true',path=join(dir,'daemon.json');
    const other={pid:process.pid,token:randomBytes(32).toString('hex')};
    const rename=fs.rename;let attempts=0,partial=false;
    fs.rename=async function(from,to){
      if(to===path && ++attempts<=2){
        const record=JSON.parse(await fs.readFile(path,'utf8')); partial ||= record.port!==undefined;
        if(replaced) await fs.writeFile(path,JSON.stringify(other));
        throw Object.assign(new Error('temporarily busy'),{code:'EBUSY'});
      }
      return rename(from,to);
    };
    syncBuiltinESMExports();
    const {EverythingConnectDaemon}=await import(process.argv[2]);const daemon=new EverythingConnectDaemon({stateDir:dir,port:0});
    let ready=false,message='';
    try {await daemon.start();ready=JSON.parse(await fs.readFile(path,'utf8')).port===Number(new URL(daemon.url).port);}
    catch(e){message=e.message}finally{await daemon.close()}
    const preserved=await fs.readFile(path,'utf8').then(t=>JSON.parse(t).token===other.token,()=>false);
    console.log(JSON.stringify({ready,message,attempts,preserved,partial}));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, dir,
    new URL("../dist/index.js", import.meta.url).href, String(replaced)]);
  expect(JSON.parse(stdout)).toEqual(replaced ? { ready: false, message: expect.stringMatching(/ownership changed/), attempts: 1, preserved: true, partial: false } :
    { ready: true, message: "", attempts: 3, preserved: false, partial: false });
});
