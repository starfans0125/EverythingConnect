import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PackageRegistry } from "../dist/index.js";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);
const lib = new URL("../dist/index.js", import.meta.url).href;

it.for([false, true])("detects same-size database commits at indistinguishable file times (legacy %s)", async (legacy, ctx) => {
  const root = await mkdtemp(join(tmpdir(), "ec-store-generation-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const code = `
    import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path'; import { DatabaseSync } from 'node:sqlite'; import { createHash } from 'node:crypto';
    const root=process.argv[1], path=join(root,'packages','.ec-imports.sqlite'), legacy=process.argv[2]==='true';
    const stat=fs.lstatSync;
    fs.lstatSync=function(p,...args) {
      const info=stat(p,...args);
      if(p===path && typeof info?.mtimeNs==='bigint') {info.mtimeNs=1000000000n;info.ctimeNs=1000000000n;}
      return info;
    };
    syncBuiltinESMExports();
    const {PackageRegistry}=await import(${JSON.stringify(lib)});
    const reader=new PackageRegistry({stateDir:root}), writer=new PackageRegistry({stateDir:root});
    const one={irVersion:'2.0',id:'one',name:'versionA',description:'',version:'1',sourceType:'custom',sessionStrategy:'stateless',
      exposedProtocols:{cli:true,mcp:false,acp:false},capabilities:[]};
    await writer.registerBatch([one]);
    if(legacy) {
      const db=new DatabaseSync(path);
      db.exec("BEGIN; DROP TRIGGER catalog_INSERT; DROP TRIGGER catalog_UPDATE; DROP TRIGGER catalog_DELETE; DROP TABLE catalog_revision; COMMIT");
      db.close();
    }
    const tracked=()=>{const db=new DatabaseSync(path,{readOnly:true});try{return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='catalog_revision'").get();}finally{db.close();}};
    const olderUpdate=name=>{
      const data=JSON.stringify({...reader.get('one'),name}), digest=createHash('sha256').update(data).digest('hex');
      const db=new DatabaseSync(path);try{db.prepare("UPDATE packages SET definition=?,digest=? WHERE id='one'").run(data,digest);}finally{db.close();}
    };
    await reader.refresh();const before=tracked(),size=stat(path).size;
    olderUpdate('versionB');await reader.refresh();const second=reader.get('one').name;
    const sameSize=stat(path).size===size,afterRead=tracked();
    await writer.update('one',{...one,name:'versionC'});await reader.refresh();
    olderUpdate('versionD');await reader.refresh();
    console.log(JSON.stringify({before,afterRead,sameSize,second,afterWrite:tracked(),final:reader.get('one').name}));
  `;
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code, root, String(legacy)]);
  expect(JSON.parse(stdout)).toEqual({ before: !legacy, afterRead: !legacy, sameSize: true, second: "versionB", afterWrite: true, final: "versionD" });
});

it("reuses committed import definitions and scans only the storage that changed", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-import-snapshot-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const code = `
    import { writeFile, unlink } from 'node:fs/promises'; import { join } from 'node:path';
    import { StatementSync } from 'node:sqlite'; import { PackageRegistry } from ${JSON.stringify(lib)};
    const root=process.argv[1], registry=new PackageRegistry({stateDir:root});
    let reads=0,scans=0;
    const get=StatementSync.prototype.get, iterate=StatementSync.prototype.iterate;
    StatementSync.prototype.get=function(...a){if(this.sourceSQL.includes('AS definition FROM packages')) reads++;return get.apply(this,a)};
    StatementSync.prototype.iterate=function(...a){if(this.sourceSQL.startsWith('SELECT id, digest FROM packages')) scans++;return iterate.apply(this,a)};
    const count=()=>{const out=[reads,scans];reads=scans=0;return out};
    const pkg=id=>({irVersion:'2.0',id,name:id,version:'1',description:'',sourceType:'custom',sessionStrategy:'stateless',
      exposedProtocols:{cli:true,mcp:false,acp:false},capabilities:[]});
    const n=24, source=Array.from({length:n},(_,i)=>pkg('p'+i));
    await registry.registerBatch(source);count();await registry.refresh();const afterWrite=count();
    await writeFile(join(registry.packagesDir,'flat.json'),JSON.stringify(pkg('flat')));await registry.refresh();const flat=count();
    await new PackageRegistry({stateDir:root}).update('p2',{...pkg('p2'),name:'changed'});count();
    await registry.refresh();const external=count();
    await registry.loadAll();const forced=count();
    const shadow=join(registry.packagesDir,'P2.json');await writeFile(shadow,JSON.stringify(pkg('P2')));
    const conflict=await registry.refresh().then(()=>0,e=>e.status);
    const retained=registry.get('p2')?.name;await unlink(shadow);await registry.refresh();
    console.log(JSON.stringify({afterWrite,flat,external,forced,conflict,retained,recovered:registry.observation.state}));
  `;
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code, root]);
  expect(JSON.parse(stdout)).toEqual({ afterWrite: [0, 1], flat: [0, 0], external: [1, 1], forced: [24, 1],
    conflict: 503, retained: "changed", recovered: "ready" });
});

it("coalesces queued refreshes without sharing an older observation across a writer or late reader", async () => {
  const root = await mkdtemp(join(tmpdir(), "ec-registry-reader-batch-"));
  try {
    const code = `
      import fs from 'node:fs/promises';import {join} from 'node:path';import {syncBuiltinESMExports} from 'node:module';
      const root=process.argv[2],dir=join(root,'packages'),file=join(dir,'p.json'),open=fs.open,stat=fs.lstat;
      let reads=0,stats=0,hold=false,entered,release;
      const gate=new Promise(r=>release=r), started=new Promise(r=>entered=r);
      fs.open=async(path,...rest)=>{if(path===file)reads++;return open(path,...rest)};
      fs.lstat=async(path,...rest)=>{const info=await stat(path,...rest);if(path===file){stats++;if(hold){hold=false;entered();await gate;}}return info;};
      syncBuiltinESMExports();const {PackageRegistry}=await import(process.argv[1]),registry=new PackageRegistry({stateDir:root});
      const pkg={irVersion:'2.0',id:'p',name:'first',description:'',version:'1',sourceType:'custom',sessionStrategy:'stateless',
        exposedProtocols:{cli:true,mcp:false,acp:false},capabilities:[]};
      await registry.register(pkg);await registry.refresh();reads=stats=0;
      const batch=await Promise.all([...Array.from({length:15},()=>registry.refresh()),registry.loadAll(),registry.loadAll()]);
      const forcedReads=reads,inventoryStats=stats, left=batch.at(-2),right=batch.at(-1);
      left[0].name='caller edit';const isolated=right[0].name;
      const before=registry.loadAll(), change=registry.update('p',{...pkg,name:'second'}),after=registry.loadAll();
      const ordered=await Promise.all([before,change,after]);hold=true;
      const first=registry.refresh();await started;await fs.writeFile(file,JSON.stringify({...pkg,name:'external'}));
      const late=registry.refresh();release();await Promise.all([first,late]);
      console.log(JSON.stringify({forcedReads,inventoryStats,isolated,before:ordered[0][0].name,after:ordered[2][0].name,late:registry.get('p').name}));
    `;
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code, lib, root], { timeout: 6000 });
    expect(JSON.parse(stdout)).toEqual({ forcedReads: 1, inventoryStats: 2, isolated: "first", before: "first", after: "second", late: "external" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("reuses unchanged file decodes, revalidates dependency admission and rereads mutation targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "ec-catalog-incremental-"));
  try {
    const code = `
      import fs from 'node:fs/promises';import {join,dirname,basename} from 'node:path';import {syncBuiltinESMExports} from 'node:module';
      const root=process.argv[2],dir=join(root,'packages'),open=fs.open, reads=[];
      fs.open=async(path,...args)=>{if(typeof path==='string' && dirname(path)===dir && path.endsWith('.json'))reads.push(basename(path));return open(path,...args);};
      syncBuiltinESMExports();const {PackageRegistry}=await import(process.argv[1]),registry=new PackageRegistry({stateDir:root});
      await fs.mkdir(dir,{mode:0o700});
      const cap={id:'read',name:'Read',description:'',safetyLevel:'read-only',inputSchema:{type:'object'},evidence:[],binding:{type:'exec',binary:process.execPath,argsTemplate:['--version']}};
      const pkg=(id,name=id,caps=[cap])=>({irVersion:'2.0',id,name,description:'',version:'1',sourceType:'custom',sessionStrategy:'stateless',exposedProtocols:{cli:true,mcp:false,acp:false},capabilities:caps});
      const put=p=>fs.writeFile(join(dir,p.id+'.json'),JSON.stringify(p));
      for(let n=0;n<12;n++)await put(pkg('p'+n));
      await put(pkg('flow','flow',[{...cap,binding:{type:'pipeline',steps:[{id:'fetch',packageId:'target',capabilityId:'read'}]}}]));
      await registry.loadAll();const initial=registry.quarantinedCount;reads.length=0;
      await put(pkg('target'));await registry.refresh();const added=reads.splice(0),admitted=!!registry.get('flow');
      await put(pkg('p1','new'));await registry.refresh();const changed=reads.splice(0);
      await registry.setProtocolExposure('p2',{cli:true});const locked=reads.splice(0);
      await fs.unlink(join(dir,'target.json'));await registry.refresh();const removed=reads.splice(0),quarantined=registry.quarantinedCount;
      await registry.loadAll();console.log(JSON.stringify({initial,added,admitted,changed,locked,removed,quarantined,forceCount:reads.length}));
    `;
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code, lib, root]);
    expect(JSON.parse(stdout)).toEqual({ initial: 1, added: ["target.json"], admitted: true, changed: ["p1.json"],
      locked: ["p2.json"], removed: [], quarantined: 1, forceCount: 13 });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("publishes only a coherent file snapshot and preserves the last good catalog during a read failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "ec-registry-snapshot-"));
  try {
    const code = `
      import fs from 'node:fs/promises'; import {join} from 'node:path'; import {syncBuiltinESMExports} from 'node:module';
      const root=process.argv[2], dir=join(root,'packages'), open=fs.open;
      const pkg=(id,name)=>({irVersion:'2.0',id,name,description:'',version:'1',sourceType:'custom',sessionStrategy:'stateless',
        exposedProtocols:{cli:true,mcp:false,acp:false},capabilities:[]});
      const put=(id,name)=>fs.writeFile(join(dir,id+'.json'),JSON.stringify(pkg(id,name)));
      let change=false, fault=false;
      fs.open=async (path,...args)=>{
        if(fault && path===join(dir,'a.json'))throw Object.assign(new Error('temporary storage outage'),{code:'EIO'});
        if(change && path===join(dir,'z.json')){change=false;await put('a','new');await put('z','new');}
        return open(path,...args);
      };
      syncBuiltinESMExports();const {PackageRegistry}=await import(process.argv[1]);
      const registry=new PackageRegistry({stateDir:root});await fs.mkdir(dir,{mode:0o700});await put('a','old');await put('z','old');
      await registry.loadAll();const seen=[];registry.on('catalogChanged',()=>seen.push(registry.list().map(p=>p.name)));
      change=true;const observed=(await registry.loadAll()).map(p=>p.name);
      fault=true;const readError=await registry.loadAll().then(()=>0,e=>e.status);
      const afterFailure=registry.list().map(p=>p.name),quarantined=registry.listQuarantined();
      const removal=await registry.removeQuarantined('a.json').then(r=>r,e=>e.status);
      fault=false;await registry.refresh();const present=await fs.stat(join(dir,'a.json')).then(()=>true,()=>false);
      console.log(JSON.stringify({observed,readError,afterFailure,quarantined,removal,present,seen}));
    `;
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code, lib, root]);
    expect(JSON.parse(stdout)).toEqual({ observed: ["new", "new"], readError: 503, afterFailure: ["new", "new"],
      quarantined: [], removal: 503, present: true, seen: [["new", "new"]] });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("restores daemon discovery after storage recovers without a second filesystem change", async () => {
  const root = await mkdtemp(join(tmpdir(), "ec-watcher-retry-"));
  try {
    const code = `
      import fs from 'node:fs/promises';import {join} from 'node:path';import {setTimeout as sleep} from 'node:timers/promises';
      import {createServer} from 'node:http';import {syncBuiltinESMExports} from 'node:module';
      const root=process.argv[2], file=join(root,'packages','p.json'), open=fs.open;
      let fault=false, hits=0;
      fs.open=async (path,...args)=>{if(fault && path===file)throw Object.assign(new Error('temporary disk failure'),{code:'EIO'});return open(path,...args);};
      syncBuiltinESMExports();const {EverythingConnectDaemon,DaemonClient}=await import(process.argv[1]);
      const target=createServer((req,res)=>{hits++;res.end('current');});await new Promise(r=>target.listen(0,'127.0.0.1',r));
      const daemon=new EverythingConnectDaemon({stateDir:root,port:0}), client=new DaemonClient({stateDir:root,fallback:false});
      const wait=async predicate=>{for(let i=0;i<120;i++){if(predicate())return;await sleep(25);}throw Error('observer did not reach expected state');};
      try{
        await daemon.start();
        const pkg=await client.register({irVersion:'2.0',id:'p',name:'Old',description:'',version:'1',sourceType:'custom',sessionStrategy:'stateless',
          exposedProtocols:{cli:true,mcp:false,acp:false},capabilities:[{id:'read',name:'Read',description:'',safetyLevel:'read-only',inputSchema:{type:'object'},
          evidence:[],binding:{type:'http',method:'GET',urlTemplate:'http://127.0.0.1:'+target.address().port}}]});
        fault=true;await fs.writeFile(file,JSON.stringify({...pkg,name:'New'}));
        await wait(()=>daemon.health().registryObservation.state==='unavailable');
        const list=await client.listPackages().then(()=>0,e=>e.status);
        const req={packageId:'p',capabilityId:'read'};const call=await client.call(req).then(()=>0,e=>e.status);
        const receiptCount=(await client.listReceipts()).length;const prior=daemon.registry.get('p').name;
        fault=false;await wait(()=>daemon.health().registryObservation.state==='ready' && daemon.registry.get('p').name==='New');
        const result=await client.call(req);console.log(JSON.stringify({list,call,receiptCount,prior,hits,output:result.output}));
      }finally{await client.close();await daemon.close();target.closeAllConnections();await new Promise(r=>target.close(r));}
    `;
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code, lib, root], { timeout: 8000 });
    expect(JSON.parse(stdout)).toEqual({ list: 503, call: 503, receiptCount: 0, prior: "Old", hits: 1, output: "current" });
  } finally { await rm(root, { recursive: true, force: true }); }
}, 10_000);

it("checks stored definition bytes before SQLite can replace malformed text", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-definition-bytes-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const registry = new PackageRegistry({ stateDir: root });
  const pkg = { irVersion: "2.0", id: "notes", name: "记录�", version: "1", description: "", sourceType: "custom",
    sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [] };
  await registry.registerBatch([pkg]);
  const db = new DatabaseSync(join(registry.packagesDir, ".ec-imports.sqlite"));
  try {
    const row = db.prepare("SELECT definition FROM packages WHERE id='notes'").get()!;
    const data = String(row.definition), bytes = Buffer.from(data), at = bytes.indexOf("�");
    expect(at).toBeGreaterThan(0);
    const damaged = Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff]), bytes.subarray(at + 3)]);
    db.prepare("UPDATE packages SET definition=CAST(? AS TEXT) WHERE id='notes'").run(damaged);
    expect(db.prepare("SELECT definition FROM packages WHERE id='notes'").get()?.definition).toBe(data);
    const cold = new PackageRegistry({ stateDir: root });
    await expect(cold.loadAll()).rejects.toThrow(/Invalid imported-package definition/);
    db.prepare("UPDATE packages SET definition=? WHERE id='notes'").run(data);
    expect(await cold.loadAll()).toMatchObject([{ id: "notes", name: "记录�" }]);
  } finally { db.close(); }
});

it.each(["UTF-16le", "UTF-16be"])("reads valid definitions from a %s SQLite catalog", async encoding => {
  const root = await mkdtemp(join(tmpdir(), "ec-definition-encoding-"));
  try {
    const registry = new PackageRegistry({ stateDir: root });
    await mkdir(registry.packagesDir, { mode: 0o700, recursive: true });
    const db = new DatabaseSync(join(registry.packagesDir, ".ec-imports.sqlite"));
    try { db.exec("PRAGMA encoding='" + encoding + "'; CREATE TABLE seed(value); DROP TABLE seed"); } finally { db.close(); }
    await registry.registerBatch([{ irVersion: "2.0", id: "notes", name: "笔记🚉", version: "1", description: "", sourceType: "custom",
      sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [] }]);
    const stored = new DatabaseSync(join(registry.packagesDir, ".ec-imports.sqlite"), { readOnly: true });
    try { expect(stored.prepare("PRAGMA encoding").get()?.encoding).toBe(encoding); } finally { stored.close(); }
    expect(await new PackageRegistry({ stateDir: root }).loadAll()).toMatchObject([{ name: "笔记🚉" }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
