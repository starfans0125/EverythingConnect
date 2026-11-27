import type { IncomingMessage } from "node:http";

export class McpHttpBodyError extends Error {
  constructor(readonly status: 400 | 413, message: string) { super(message); }
}

const decoder = new TextDecoder("utf-8", { fatal: true });

export async function readMcpHttpBody(req: IncomingMessage, maxMiB: number): Promise<unknown> {
  const limit = maxMiB * 1024 * 1024;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid MCP request size limit");
  const tooLarge = () => {
    req.resume();
    return new McpHttpBodyError(413, "MCP request exceeds " + maxMiB + " MiB");
  };
  if (Number(req.headers["content-length"]) > limit) throw tooLarge();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    bytes += chunk.length;
    if (bytes > limit) throw tooLarge();
    chunks.push(chunk);
  }
  try { return JSON.parse(decoder.decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytes))); }
  catch { throw new McpHttpBodyError(400, "Expected a valid UTF-8 JSON body"); }
}
