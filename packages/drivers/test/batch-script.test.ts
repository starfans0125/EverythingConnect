import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { batchScriptLauncher, ExecDriver } from "../dist/index.js";
import { checkWindowsBatchArguments } from "../src/batch-script.js";

const oldProgram = "const{spawnSync}=require('node:child_process');const r=spawnSync(process.argv[1],process.argv.slice(2),{stdio:'inherit',shell:process.platform==='win32',windowsHide:true});process.exit(r.status??1);";
const binding = (file: string, program: string) => ({ type: "exec" as const, binary: process.execPath,
  argsTemplate: ["--input-type=commonjs", "-e", program, "--", file, "{{label}}"] });

it("checks batch paths and data and recognizes the previously generated adapter", async () => {
  const file = "C:\\Program Files (x86)\\Demo\\report.cmd";
  expect(() => checkWindowsBatchArguments(file, ["Q4 报表", "", "item=4"])).not.toThrow();
  expect(() => checkWindowsBatchArguments(file, ["50%"])).toThrow(/free-form text/);
  expect(() => checkWindowsBatchArguments(file, ["first\nsecond"])).toThrow(/free-form text/);
  expect(() => checkWindowsBatchArguments("report.cmd", [])).toThrow(/fixed batch file/);
  const preview = await new ExecDriver().execute(binding(file, oldProgram), { label: "two words" }, { dryRun: true });
  expect(preview.output).toMatchObject({ args: ["--input-type=commonjs", "-e", batchScriptLauncher, "--", file, "two words"] });
});

it.runIf(process.platform === "win32")("preserves the argument boundary for spaced paths and ordinary multiword values", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec batch ")), file = join(root, "my report.cmd");
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeFile(file, [
    "@echo off", '"%EC_TEST_NODE%" -e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" -- "%~1" "%~2"', "",
  ].join("\r\n"));
  const driver = new ExecDriver();
  for (const program of [oldProgram, batchScriptLauncher]) {
    const batch = { ...binding(file, program), env: { EC_TEST_NODE: process.execPath } };
    const result = await driver.execute(batch, { label: "两份 reports" }, {});
    expect(result.ok, result.error).toBe(true);
    expect(result.output).toEqual(["两份 reports", ""]);
    await expect(driver.execute(binding(file, program), { label: "50%" }, {})).rejects.toThrow(/free-form text/);
  }
});
