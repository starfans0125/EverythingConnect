import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);
const lib = new URL("../dist/index.js", import.meta.url).href;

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
