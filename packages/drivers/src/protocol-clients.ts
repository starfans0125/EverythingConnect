import manifest from "../package.json" with { type: "json" };
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { AGENT_METHODS, CLIENT_METHODS, PROTOCOL_VERSION, client, ndJsonStream,
  type AvailableCommand, type ClientConnection, type InitializeRequest, type InitializeResponse,
  type SessionUpdate, type SendRequestOptions } from "@agentclientprotocol/sdk";
import { inputValue, scalarText, type Binding, type Inputs } from "@everything-connect/ir";
import { deadline, killProcessGroupSafe, MAX_OUTPUT_BYTES, untilAborted, withSession,
  type DriverExecutionContext, type DriverOutcome, type DriverSession } from "./core.js";

export type McpEndpoint = Pick<Binding<"mcp-client">, "transport" | "endpoint" | "args" | "env">;
export interface McpSession extends DriverSession { client: Client }
const clientInfo = { name: "everything-connect", version: manifest.version };

export async function connectMcp(config: McpEndpoint, ctx: DriverExecutionContext = {},
  signal = deadline(ctx)): Promise<McpSession> {
  async function connect(transport: Transport): Promise<McpSession> {
    const mcp = new Client(clientInfo);
    let alive = true;
    mcp.onclose = () => { alive = false; };
    try { await untilAborted(mcp.connect(transport, { signal }), signal); }
    catch (error) { await mcp.close().catch(() => undefined); throw error; }
    return {
      client: mcp, isAlive: () => alive,
      close: async () => {
        alive = false;
        if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
          await untilAborted(transport.terminateSession(), AbortSignal.timeout(600)).catch(() => undefined);
        }
        await mcp.close();
      },
    };
  }

  signal.throwIfAborted();
  if (config.transport === "stdio") return connect(new StdioClientTransport({
    command: config.endpoint, args: config.args, env: config.env, cwd: ctx.cwd, stderr: "ignore",
  }));
  const endpoint = new URL(config.endpoint);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error("MCP endpoint must be an HTTP(S) URL without credentials");
  }
  const transportOptions = {
    requestInit: { redirect: "error" as const },
    fetch: ((input, init) => fetch(input, { ...init, redirect: "error" })) satisfies typeof fetch,
  };
  try { return await connect(new StreamableHTTPClientTransport(endpoint, transportOptions)); }
  catch (error) {
    if (!(error instanceof StreamableHTTPError) || ![404, 405, 415].includes(error.code ?? 0)) throw error;
    signal.throwIfAborted();
    return connect(new SSEClientTransport(endpoint, transportOptions));
  }
}

export class McpClientDriver {
  async execute(binding: Binding<"mcp-client">, args: Inputs, ctx: DriverExecutionContext): Promise<DriverOutcome> {
    if (ctx.dryRun) return { ok: true, output: { transport: binding.transport, tool: binding.toolName } };
    const signal = deadline(ctx);
    const key = JSON.stringify(["mcp", binding.transport, binding.endpoint, binding.args,
      Object.entries(binding.env ?? {}).sort(([a], [b]) => a.localeCompare(b)), ctx.cwd]);
    return withSession(ctx, key, current => connectMcp(binding, ctx, current), async (session, current) => {
      const output = await session.client.callTool({ name: binding.toolName, arguments: args }, undefined, { signal: current });
      return { ok: !output.isError, output, error: output.isError ? "MCP tool returned an error" : undefined };
    }, signal);
  }
}

export type AcpEndpoint = Pick<Binding<"acp-client">, "command" | "args" | "cwd">;
export interface AcpSession extends DriverSession {
  connection: ClientConnection;
  initialization: InitializeResponse;
  sessionId: string;
  commands(): AvailableCommand[];
  waitForCommands(ms: number, signal: AbortSignal): Promise<AvailableCommand[]>;
  prompt(text: string, signal: AbortSignal): Promise<DriverOutcome>;
}

function requestOptions(signal: AbortSignal): SendRequestOptions {
  signal.throwIfAborted();
  return { cancellationSignal: signal, stopWaitingOnCancel: true };
}

export async function connectAcp(config: AcpEndpoint, ctx: DriverExecutionContext = {},
  signal = deadline(ctx)): Promise<AcpSession> {
  signal.throwIfAborted();
  const cwd = resolve(config.cwd ?? ctx.cwd ?? process.cwd());
  const child = spawn(config.command, config.args ?? [], {
    cwd, stdio: ["pipe", "pipe", "ignore"], shell: false, detached: process.platform !== "win32", windowsHide: true,
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const advertised = new Map<string, AvailableCommand[]>();
  const commandWaiters = new Set<() => void>();
  type Capture = { updates: SessionUpdate[]; bytes: number; overflow: AbortController };
  let active: Capture | undefined;
  let sessionId: string | undefined;
  const connection = client()
    .onRequest(CLIENT_METHODS.session_request_permission, () => ({ outcome: { outcome: "cancelled" } }))
    .onNotification(CLIENT_METHODS.session_update, ({ params }) => {
      if (sessionId && params.sessionId !== sessionId) return;
      if (params.update.sessionUpdate === "available_commands_update") {
        if (advertised.size < 32 || advertised.has(params.sessionId)) {
          advertised.set(params.sessionId, params.update.availableCommands);
        }
        if (params.sessionId === sessionId) for (const wake of commandWaiters) wake();
      }
      if (active && params.sessionId === sessionId && !active.overflow.signal.aborted) {
        active.bytes += Buffer.byteLength(JSON.stringify(params.update));
        if (active.bytes > MAX_OUTPUT_BYTES || active.updates.length >= 10_000) {
          active.overflow.abort(new Error("ACP update limit exceeded"));
        } else active.updates.push(params.update);
      }
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));

  child.on("error", error => connection.close(error));
  child.stdin.on("error", error => connection.close(error));
  let stopped = false;
  const stopWorker = () => {
    if (stopped) return;
    stopped = true;
    killProcessGroupSafe(child);
  };
  // A helper can inherit stdout and keep the protocol pipe open after the agent exits.
  child.once("exit", stopWorker);
  const close = () => {
    stopWorker();
    connection.close();
    child.stdin.destroy();
    child.stdout.destroy();
    return closed;
  };
  void connection.closed.then(stopWorker, stopWorker);
  try {
    const initialization = await connection.agent.request<InitializeResponse, InitializeRequest>(AGENT_METHODS.initialize, {
      protocolVersion: PROTOCOL_VERSION, clientInfo, clientCapabilities: {},
    }, requestOptions(signal));
    if (initialization.protocolVersion !== PROTOCOL_VERSION) throw new Error("Unsupported ACP protocol version");
    const session = await connection.agent.request(AGENT_METHODS.session_new, { cwd, mcpServers: [] }, requestOptions(signal));
    sessionId = session.sessionId;
    const commands = () => advertised.get(session.sessionId) ?? [];
    return {
      connection, initialization, sessionId, commands, close,
      isAlive: () => child.exitCode === null && child.signalCode === null && !connection.signal.aborted,
      async waitForCommands(ms, signal) {
        signal.throwIfAborted();
        if (advertised.has(session.sessionId) || ms === 0) return commands();
        const timer = new AbortController();
        const id = setTimeout(() => timer.abort(), ms);
        let notify!: () => void;
        const changed = new Promise<void>(resolve => { notify = resolve; });
        commandWaiters.add(notify);
        try {
          await untilAborted(changed, AbortSignal.any([signal, timer.signal, connection.signal]));
        } catch {
          signal.throwIfAborted();
          connection.signal.throwIfAborted();
        } finally { clearTimeout(id); commandWaiters.delete(notify); }
        return commands();
      },
      async prompt(text, signal) {
        if (active) throw new Error("ACP session already has an active prompt");
        const capture: Capture = { updates: [], bytes: 0, overflow: new AbortController() };
        active = capture;
        try {
          const result = await connection.agent.request(AGENT_METHODS.session_prompt, {
            sessionId: session.sessionId, prompt: [{ type: "text", text }],
          }, requestOptions(AbortSignal.any([signal, capture.overflow.signal])));
          const rawText = capture.updates.flatMap(update => update.sessionUpdate === "agent_message_chunk" &&
            update.content.type === "text" ? [update.content.text] : []).join("");
          const ok = result.stopReason === "end_turn";
          return { ok, rawText, output: { sessionId: session.sessionId, ...result, text: rawText, updates: capture.updates },
            error: ok ? undefined : "ACP prompt stopped: " + result.stopReason };
        } finally { active = undefined; }
      },
    };
  } catch (error) { await close(); throw error; }
}

export class AcpClientDriver {
  async execute(binding: Binding<"acp-client">, args: Inputs, ctx: DriverExecutionContext): Promise<DriverOutcome> {
    let text: string;
    if (binding.mode === "prompt") text = scalarText(inputValue(args, "prompt"));
    else {
      if (!binding.commandName?.match(/^[A-Za-z0-9_.-]+$/)) throw new Error("Invalid ACP slash command");
      const payload = Object.keys(args).length === 1 && typeof args.input === "string" ? args.input :
        Object.keys(args).length ? JSON.stringify(args) : "";
      text = "/" + binding.commandName + (payload ? " " + payload : "");
    }
    if (ctx.dryRun) return { ok: true, output: { transport: "acp", mode: binding.mode, command: binding.commandName } };
    const signal = deadline(ctx);
    const key = JSON.stringify(["acp", binding.command, binding.args, resolve(binding.cwd ?? ctx.cwd ?? process.cwd())]);
    return withSession(ctx, key, current => connectAcp(binding, ctx, current), (session, current) => session.prompt(text, current), signal);
  }
}
