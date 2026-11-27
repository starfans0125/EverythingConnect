import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";

/** Compare the canonical bytes without loading an arbitrarily large destination into memory. */
export async function checkCompileOutput(path: string, expected: Buffer): Promise<"current" | "outdated" | "missing"> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) return "missing";
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new Error("Expected a regular compiled output file");
    if (before.size !== BigInt(expected.length)) return "outdated";
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, expected.length));
    for (let offset = 0; offset < expected.length;) {
      const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, expected.length - offset), offset);
      if (!bytesRead || !chunk.subarray(0, bytesRead).equals(expected.subarray(offset, offset + bytesRead))) return "outdated";
      offset += bytesRead;
    }
    const after = await stat(path, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs ||
        before.mtimeNs !== after.mtimeNs || before.size !== after.size) throw new Error("Compiled output changed during comparison");
    return "current";
  } finally { await file.close(); }
}
