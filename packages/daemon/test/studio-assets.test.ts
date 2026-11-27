import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { EverythingConnectDaemon } from "../dist/index.js";

it("keeps an in-flight Studio body on the file whose headers were sent", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-studio-generation-")), studio = join(dir, "studio");
  ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await mkdir(studio); await writeFile(join(studio, "index.html"), "Studio");
  await writeFile(join(studio, "notes.txt"), "original"); await writeFile(join(studio, "incoming.txt"), "replaced");
  const script = `
    import {ServerResponse} from 'node:http';import {renameSync} from 'node:fs';import {join} from 'node:path';
    const [dir,studio,lib]=process.argv.slice(1);const {EverythingConnectDaemon}=await import(lib);
    const daemon=new EverythingConnectDaemon({stateDir:join(dir,'state'),port:0,studioDistDir:studio});
    const head=ServerResponse.prototype.writeHead;let swapped=false;
    ServerResponse.prototype.writeHead=function(...args){
      const res=head.apply(this,args);
      if(!swapped && this.req.url==='/notes.txt'){swapped=true;renameSync(join(studio,'incoming.txt'),join(studio,'notes.txt'))}
      return res;
    };
    try{await daemon.start();const get=async()=>(await fetch(daemon.url+'/notes.txt')).text();
      console.log(JSON.stringify([await get(),await get()]));}finally{await daemon.close()}
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, dir, studio, new URL("../dist/index.js", import.meta.url).href]);
  expect(JSON.parse(stdout)).toEqual(["original", "replaced"]);
});

it("serves empty assets, HEAD metadata and malformed URL errors", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-static-head-")), studio = join(dir, "studio");
  await mkdir(studio); await writeFile(join(studio, "index.html"), "记录"); await writeFile(join(studio, "empty.js"), "");
  const daemon = new EverythingConnectDaemon({ stateDir: join(dir, "state"), port: 0, studioDistDir: studio });
  ctx.onTestFinished(async () => { await daemon.close(); await rm(dir, { recursive: true, force: true }); });
  await daemon.start();
  const empty = await fetch(daemon.url + "/empty.js"); expect(empty.status).toBe(200); expect(await empty.text()).toBe("");
  const head = await fetch(daemon.url + "/", { method: "HEAD" }); expect(head.headers.get("content-length")).toBe("6");
  expect(await head.text()).toBe(""); expect((await fetch(daemon.url + "/%ED")).status).toBe(400);
});
