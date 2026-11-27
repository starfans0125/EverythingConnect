import { expect, it } from "vitest";
import { ExecDriver } from "../dist/index.js";

const driver = new ExecDriver();
const emit = (bytes: Buffer, options: { stdoutEncoding?: "utf-8" | "utf-16le" | "utf-16be"; jsonOutputPrefix?: string } = {}) =>
  driver.execute({ type: "exec", binary: process.execPath, argsTemplate: ["-e",
    "const b=Buffer.from(process.argv[1],'base64');process.stdout.write(b.subarray(0,1));setImmediate(()=>process.stdout.write(b.subarray(1)))",
    "--", bytes.toString("base64")], ...options }, {}, {});

it("reads BOM-marked and explicitly encoded native JSON without losing raw text", async () => {
  const data = { title: "报表🙂" }, json = JSON.stringify(data);
  const le = Buffer.from("\ufeff" + json, "utf16le");
  for (const bytes of [Buffer.from("\ufeff" + json), le, Buffer.from(le).swap16()]) {
    expect(await emit(bytes)).toMatchObject({ ok: true, output: data, rawText: "\ufeff" + json });
  }
  expect(await emit(Buffer.from(json, "utf16le"), { stdoutEncoding: "utf-16le" })).toMatchObject({ ok: true, output: data, rawText: json });
  expect(await emit(Buffer.from("\ufeffRESULT:" + json, "utf16le").swap16(), { jsonOutputPrefix: "RESULT:" })).toMatchObject({ ok: true, output: data });
});

it("keeps ordinary non-JSON diagnostics and rejects damaged structured output", async () => {
  const damaged = Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  expect(await emit(damaged)).toMatchObject({ ok: true, output: '{"name":"�"}' });
  expect(await emit(Buffer.from("\ufeff{}", "utf16le"), { stdoutEncoding: "utf-16be" })).toMatchObject({ ok: false, errorKind: "malformed_output" });
  expect(await emit(damaged, { stdoutEncoding: "utf-8" })).toMatchObject({ ok: false, errorKind: "malformed_output" });
  expect(await emit(Buffer.concat([Buffer.from("RESULT:"), damaged]), { jsonOutputPrefix: "RESULT:" })).toMatchObject({ ok: false, errorKind: "malformed_output" });
});


it("reads the last matching complete line and reports a malformed final report", async () => {
  const options = { jsonOutputPrefix: "REPORT:" };
  expect(await emit(Buffer.from("REPORT:true\r\nlog REPORT:false\nREPORT:0\r\nclosed\n"), options))
    .toMatchObject({ ok: true, output: 0 });
  expect(await emit(Buffer.from("REPORT:true\nREPORT:broken\n"), options)).toMatchObject({ ok: false, errorKind: "malformed_output" });
  expect(await emit(Buffer.from("REPORT\n:1\n"), options)).toMatchObject({ ok: false, errorKind: "malformed_output" });
});
