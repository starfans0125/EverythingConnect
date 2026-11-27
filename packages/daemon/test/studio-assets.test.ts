import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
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

it("revalidates Studio GET and HEAD against the opened asset, including same-length replacements", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-static-cache-")), studio = join(dir, "studio");
  await mkdir(studio); await writeFile(join(studio, "index.html"), "first");
  const daemon = new EverythingConnectDaemon({ stateDir: join(dir, "state"), port: 0, studioDistDir: studio });
  ctx.onTestFinished(async () => { await daemon.close(); await rm(dir, { recursive: true, force: true }); });
  await daemon.start();
  const get = (tag: string, method = "GET") => fetch(daemon.url + "/", { method, headers: { "if-none-match": tag } });
  const current = await fetch(daemon.url + "/"); expect(await current.text()).toBe("first");
  const tag = current.headers.get("etag")!;
  expect(tag).toMatch(/^W\/"[a-f0-9]{64}"$/);
  for (const method of ["GET", "HEAD"]) {
    const same = await get('"old,asset", ' + tag.slice(2), method);
    expect(same.status).toBe(304); expect(await same.text()).toBe(""); expect(same.headers.get("etag")).toBe(tag);
  }
  expect((await get("*")).status).toBe(304);
  await writeFile(join(studio, "new.html"), "other"); await rename(join(studio, "new.html"), join(studio, "index.html"));
  const changed = await get(tag);
  expect(changed.status).toBe(200); expect(await changed.text()).toBe("other"); expect(changed.headers.get("etag")).not.toBe(tag);
  expect((await fetch(daemon.url + "/missing.js", { headers: { "if-none-match": "*" } })).status).toBe(404);
});
