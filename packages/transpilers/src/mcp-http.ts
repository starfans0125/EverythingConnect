import type { McpHttpListener } from "./mcp-gateway.js";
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

/** Tracks bound sockets and binds in flight until both have finished shutting down. */
export class McpHttpListeners {
  private stopped = false;
  private readonly opening = new Set<Promise<McpHttpListener>>();
  private readonly active = new Set<McpHttpListener>();

  constructor(private readonly closedMessage: string) {}

  open(create: () => Promise<McpHttpListener>): Promise<McpHttpListener> {
    if (this.stopped) return Promise.reject(new Error(this.closedMessage));
    const pending = create().then(async raw => {
      if (this.stopped) {
        await raw.close();
        throw new Error(this.closedMessage);
      }
      const listener = { url: raw.url, close: async () => {
        try { await raw.close(); } finally { this.active.delete(listener); }
      } };
      this.active.add(listener);
      return listener;
    });
    this.opening.add(pending);
    const settled = () => this.opening.delete(pending);
    void pending.then(settled, settled);
    return pending;
  }

  async close(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.opening, ...[...this.active].map(listener => listener.close())]);
  }
}
