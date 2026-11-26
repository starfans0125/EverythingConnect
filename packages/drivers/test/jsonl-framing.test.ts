import { expect, it } from "vitest";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { HttpWsDriver, JsonlProcessDriver } from "../dist/index.js";
import type { Binding } from "@everything-connect/ir";

const invoke = (worker: string, binding: Partial<Binding<"jsonl">> = {}) => new JsonlProcessDriver().execute({
  type: "jsonl", command: process.execPath, args: ["-e", worker], requestTemplate: { value: 23 },
  settledPointer: "/done", settledEquals: true, ...binding,
}, {}, { timeoutMs: 1500 });

it("stops exactly at the settled newline even if trailing non-JSON data shares its chunk", async () => {
  const result = await invoke(`process.stdin.once('data',()=>{process.stdout.write(Buffer.concat([Buffer.from('{"done":true,"message":"完成"}\\r\\n'), Buffer.from([255])]));});`);
  expect(result).toMatchObject({ ok: true, output: { done: true, message: "完成" } });
  const malformed = await invoke(`process.stdin.once('data',()=>{process.stdout.write(Buffer.concat([Buffer.from([255]),Buffer.from('\\n{"done":true}\\n')]));});`);
  expect(malformed).toMatchObject({ ok: false, errorKind: "malformed_output", error: expect.stringMatching(/UTF-8/) });
});

it("matches object-valued markers by JSON content and supports a root output pointer", async () => {
  const result = await invoke(`
    process.stdin.once('data',()=>{
      const line=Buffer.from('\\uFEFF{"state":{"b":[2],"a":1},"text":"界"}\\r\\n');
      const split=line.indexOf(Buffer.from('界'))+1;
      process.stdout.write(line.subarray(0,split));
      setTimeout(()=>process.stdout.write(line.subarray(split)),10);
    });`, { settledPointer: "/state", settledEquals: { a: 1, b: [2] }, resultPointer: "", textPointer: "/text" });
  expect(result).toMatchObject({ ok: true, output: { state: { a: 1, b: [2] }, text: "界" } });
  expect(result.output).not.toHaveProperty("finalRecord");
});

it("supports one-request programs that wait for standard input EOF", async () => {
  const result = await invoke(`
    let buf='';process.stdin.setEncoding('utf8').on('data',s=>buf+=s);
    process.stdin.on('end',()=>process.stdout.write(JSON.stringify({done:true,result:JSON.parse(buf).value})+'\\n'));
  `, { closeStdinAfterRequest: true, resultPointer: "/result" });
  expect(result).toMatchObject({ ok: true, output: 23 });
});

it("uses the same root-pointer and object matching rules for WebSocket replies", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  server.on("connection", socket => socket.once("message", () => {
    socket.send('{"progress":true}');
    socket.send('{"b":[2],"a":1}');
  }));
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing WebSocket fixture address");
    const result = await new HttpWsDriver().execute({ type: "ws", url: "ws://127.0.0.1:" + address.port,
      messageTemplate: "read", matchPointer: "", matchEquals: { a: 1, b: [2] } }, {}, { timeoutMs: 1500 });
    expect(result).toMatchObject({ ok: true, output: { a: 1, b: [2] } });
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
