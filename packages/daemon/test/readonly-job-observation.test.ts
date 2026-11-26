import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectControlMcpServer } from "../dist/index.js";

it("lets read-only MCP check the verified status and reserves archiving for a writable connection", async ctx => {
  const dir = await mkdtemp(join(tmpdir(),"ec-job-control-")), writer = new DaemonClient({stateDir:dir});
  let reads=0, submissions=0;
  const service=createServer((req,res)=>{
    if (req.method==="POST") { submissions++; res.writeHead(202,{Location:"/status/t1","Operation-Id":"t1"}).end(); }
    else { reads++; res.end(JSON.stringify(reads===1?{state:"pending"}:{state:"done",result:"private job output"})); }
  });
  ctx.onTestFinished(async()=>{ await writer.close(); service.closeAllConnections(); await new Promise<void>(resolve=>service.close(()=>resolve())); await rm(dir,{recursive:true,force:true}); });
  await new Promise<void>(resolve=>service.listen(0,"127.0.0.1",resolve));
  const addr=service.address(); if(!addr||typeof addr==="string") throw new Error("Missing service");
  const origin="http://127.0.0.1:"+addr.port;
  await writer.register({irVersion:"2.0",id:"reports",name:"Reports",version:"1",description:"",sourceType:"custom",sessionStrategy:"stateless",
    exposedProtocols:{cli:true,mcp:true,acp:false},capabilities:[{id:"new",name:"New",description:"",safetyLevel:"mutating",inputSchema:{type:"object"},evidence:[],
      binding:{type:"http",method:"POST",urlTemplate:origin+"/submit",job:{statusUrlHeader:"Location",handleHeader:"Operation-Id",
        resumeUrlTemplate:origin+"/status/{{handle}}",statePointer:"/state",terminalStates:["done"],resultPointer:"/result",pollIntervalMs:20,maxPolls:1}}}]});
  const {receiptId} = await writer.call({packageId:"reports",capabilityId:"new",idempotencyKey:"one"}); await writer.close();
  const name="ec_observe_job";
  for(const readOnly of [true,false,true]) {
    const server=new EverythingConnectControlMcpServer({stateDir:dir,readOnly}), agent=new Client({name:"job-reader",version:"1"}),[a,b]=InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b); await agent.connect(a);
      const invoke=(options:Record<string,unknown>)=>agent.callTool({name,arguments:{receiptId,...options}});
      const content=(reply:Awaited<ReturnType<typeof invoke>>)=>JSON.parse(Array.isArray(reply.content)&&reply.content.find(i=>i.type==="text")?.text);
      const page = content(await agent.callTool({ name: "ec_list_jobs", arguments: { state: "all", handle: "t1", limit: 1 } }));
      expect(page.items).toMatchObject([{ receiptId, handle: "t1", packageId: "reports", capabilityId: "new" }]);
      expect(JSON.stringify(page)).not.toMatch(/private job output|requestDigest|nonce/);
      const handles = content(await agent.callTool({ name: "ec_list_jobs", arguments: { recordedHandles: true, handle: "t1" } }));
      expect(handles.items).toMatchObject([{ receiptId, handle: "t1" }]); expect(handles.items[0]).not.toHaveProperty("state");
      expect((await agent.callTool({ name: "ec_list_jobs", arguments: { recordedHandles: true, state: "pending" } })).isError).toBe(true);
      if(readOnly && reads===1) {
        expect((await invoke({save:true})).isError).toBe(true); expect(reads).toBe(1);
        expect(content(await invoke({ recordedOnly: true, waitMs: 50 }))).toMatchObject({ state: "pending", source: "recorded", waitExpired: true });
        expect(reads).toBe(1);
        const result=content(await invoke({waitMs:1200})); expect(result).toMatchObject({state:"completed",source:"service"}); expect(result).not.toHaveProperty("output");
        expect(content(await invoke({recordedOnly:true})).state).toBe("pending");
      } else if(!readOnly) {
        expect(content(await invoke({save:true,includeOutput:true,waitMs:1200}))).toMatchObject({state:"completed",output:"private job output",saved:true});
      } else {
        expect(content(await agent.callTool({ name: "ec_list_jobs", arguments: {} })).items).toHaveLength(0);
        const result=content(await invoke({recordedOnly:true})); expect(result).toMatchObject({source:"recorded",state:"completed"});expect(result).not.toHaveProperty("output");
      }
    } finally { await agent.close();await server.close(); }
  }
  expect([submissions,reads]).toEqual([1,3]);
});
