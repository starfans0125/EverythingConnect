import manifest from "../package.json" with { type: "json" };
import { connectMcp } from "@everything-connect/drivers";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

/** Relays tools for local hosts that can launch stdio servers but cannot dial loopback MCP. */
export async function startMcpStdioBridge(endpoint: string): Promise<{ closed: Promise<void>; close(): Promise<void> }> {
  const url = new URL(endpoint);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password || url.hash || url.search) {
    throw new Error("The MCP bridge requires a local http://127.0.0.1:<port> endpoint");
  }
  const upstream = await connectMcp({ transport: "http", endpoint: url.href }, { timeoutMs: 5000 });
  const server = new Server({ name: "everything-connect-bridge", version: manifest.version }, {
    capabilities: { tools: { listChanged: true } },
  });
  let ended!: () => void;
  const closed = new Promise<void>(resolve => { ended = resolve; });
  server.onclose = ended;
  const upstreamClosed = upstream.client.onclose;
  upstream.client.onclose = () => { upstreamClosed?.(); ended(); };
  server.setRequestHandler(ListToolsRequestSchema, ({ params }, { signal }) => upstream.client.listTools(params, { signal }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }, { signal }) =>
    upstream.client.callTool(params, undefined, { signal, timeout: 720_000 }));
  upstream.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    if (server.getClientVersion()) await server.sendToolListChanged();
  });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= Promise.allSettled([server.close(), upstream.close()]).then(() => { ended(); });
  try {
    await server.connect(new StdioServerTransport());
    return { closed, close };
  } catch (error) { await close(); throw error; }
}
