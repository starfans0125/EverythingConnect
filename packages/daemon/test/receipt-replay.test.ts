import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DaemonClient } from "../dist/index.js";

it("keeps a completed write deduplicated after restart when its result exceeded the cache limit", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-receipt-replay-"));
  const first = new DaemonClient({ stateDir });
  const retry = new DaemonClient({ stateDir });
  try {
    const entryFile = join(stateDir, "write.mjs");
    await writeFile(entryFile, [
      'import { appendFile } from "node:fs/promises";',
      'export default async () => {',
      '  await appendFile(new URL("./writes", import.meta.url), "written\\n");',
      '  return "界".repeat(180_000);',
      '}',
    ].join("\n"));
    await first.register({
      irVersion: "2.0", id: "writer", name: "Writer", version: "1.0.0", description: "Receipt fixture",
      sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false },
      capabilities: [{
        id: "write", name: "Write", description: "Append a line", safetyLevel: "mutating",
        inputSchema: { type: "object", additionalProperties: false }, binding: { type: "script", entryFile }, evidence: [],
      }],
    });
    const request = { packageId: "writer", capabilityId: "write", idempotencyKey: "batch.1" };
    const result = await first.call(request);
    expect(result.ok).toBe(true);
    expect(Buffer.byteLength(result.output as string)).toBe(540_000);
    expect(result.receiptId).toBeDefined();
    await first.close();

    for (const forceRetryUnknown of [false, true]) {
      const error = await retry.call({ ...request, forceRetryUnknown }).then(() => undefined, reason => reason);
      expect(error).toMatchObject({ status: 409, message: expect.stringContaining(result.receiptId!) });
    }
    expect(await retry.listReceipts()).toMatchObject([{ id: result.receiptId, state: "completed", idempotencyKey: "batch.1" }]);
    expect(await readFile(join(stateDir, "writes"), "utf8")).toBe("written\n");
  } finally {
    await Promise.all([first.close(), retry.close()]);
    await rm(stateDir, { recursive: true, force: true });
  }
});
