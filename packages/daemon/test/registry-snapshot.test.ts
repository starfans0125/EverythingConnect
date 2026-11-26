import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);
const lib = new URL("../dist/index.js", import.meta.url).href;

it("reuses unchanged file decodes, revalidates dependency admission and rereads mutation targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "ec-catalog-incremental-"));
  try {
    const code = `
      import fs from 'node:fs/promises';import {join,basename} from 'node:path';import {syncBuiltinESMExports} from 'node:module';
      const root=process.argv[2],dir=join(root,'packages'),open=fs.open, reads=[];
      fs.open=async(path,...args)=>{if(typeof path==='string' && path.startsWith(dir+'/') && path.endsWith('.json'))reads.push(basename(path));return open(path,...args);};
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
