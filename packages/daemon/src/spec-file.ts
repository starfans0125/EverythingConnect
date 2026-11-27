import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { decodeDocumentBytes } from "@everything-connect/ir";

export const specLimit = 8 * 1024 * 1024;

export async function readSpecFile(path: string, signal: AbortSignal, label = "Specification", limit = specLimit): Promise<string> {
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) {
      throw new Error("Expected a regular " + label + " file of at most " + limit / (1024 * 1024) + " MiB");
    }
    const changed = () => new Error(label + " changed during reading; retry the operation");
    const bytes = Buffer.allocUnsafe(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, Math.min(256 * 1024, bytes.length - offset), offset);
      if (!bytesRead) throw changed();
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    signal.throwIfAborted();
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw changed();
    return decodeDocumentBytes(bytes);
  } finally { await file.close(); }
}
