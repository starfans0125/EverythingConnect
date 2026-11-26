import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { validateConnectPackage } from "@everything-connect/ir";
import { DriverDispatcher } from "../dist/index.js";

it("preserves declared reference visibility and final output across parallel waves", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-wave-order-"));
  const driver = new DriverDispatcher();
  try {
    const entryFile = join(dir, "echo.mjs");
    await writeFile(entryFile, "export default input => input;");
    const echo = { id: "echo", name: "Echo", description: "", safetyLevel: "read-only", inputSchema: { type: "object" },
      evidence: [], binding: { type: "script", entryFile } };
    const steps = [
      { id: "start" }, { id: "middle", dependsOn: ["start"] },
      { id: "fetch", dependsOn: ["middle"], argsTemplate: { value: "source" }, when: { path: "input.fetch", equals: true } },
      { id: "fetch.output", argsTemplate: { value: "shadow" } },
      { id: "consumer", argsTemplate: { selected: { $ec: "steps.fetch.output.value" } } },
      { id: "earlier", dependsOn: ["middle"], argsTemplate: { seen: { $ec: "steps.future.output.value", default: "missing" } } },
      { id: "future", argsTemplate: { value: "future" } },
      { id: "skipped", when: { path: "input.absent", exists: true } },
    ].map(s => ({ ...s, capabilityId: "echo" }));
    const run = (parallel: boolean, fetch: boolean) => driver.executeCapability(validateConnectPackage({
      irVersion: "2.0", id: "waves", name: "Waves", description: "", version: "1", sourceType: "custom",
      sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false },
      capabilities: [echo, { ...echo, id: "flow", binding: { type: "pipeline", steps, parallel } }],
    }), "flow", { fetch });
    for (const fetch of [true, false]) {
      const serial = await run(false, fetch), parallel = await run(true, fetch);
      expect(serial).toMatchObject({ ok: true, output: {
        steps: { consumer: { selected: fetch ? "source" : "shadow" }, earlier: { seen: "missing" } }, lastOutput: { value: "future" },
      } });
      expect(parallel).toMatchObject({ ok: true, output: { steps: (serial.output as { steps: unknown }).steps, lastOutput: { value: "future" } } });
    }
  } finally { await driver.close(); await rm(dir, { recursive: true, force: true }); }
});
