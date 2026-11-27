import manifest from "../package.json" with { type: "json" };
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";
import { agent, AGENT_METHODS, CLIENT_METHODS, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type AgentConnection, type AvailableCommand, type ClientApp, type RequestPermissionRequest,
  type RequestPermissionResponse, type SessionUpdate, type Stream } from "@agentclientprotocol/sdk";
import { DriverDispatcher, DriverSessionManager } from "@everything-connect/drivers";
import { errorMessage, validateCapabilityInput, type ConnectPackage } from "@everything-connect/ir";
import { ACP_INPUT_SCHEMA_META, ACP_SAFETY_META, gatewayCommands, parseAcpCommand } from "./commands.js";
import type { GatewayOptions } from "./mcp-gateway.js";

export interface AcpGatewayOptions extends GatewayOptions {
  requireConfirmation?: boolean;
  confirmationTimeoutMs?: number;
  maxSessions?: number;
}
function jsonBlock(data: unknown): string {
  const body = JSON.stringify(data, null, 2) ?? "null";
  let size = 3;
  for (const match of body.matchAll(/\x60+/g)) size = Math.max(size, match[0].length + 1);
  const fence = "\x60".repeat(size);
  return fence + "json\n" + body + "\n" + fence;
}

function buildAvailableCommands(commands: ReturnType<typeof gatewayCommands>): AvailableCommand[] {
  return [
    { name: "help", description: "List deterministic commands and input schemas" },
    { name: "schema", description: "Show an input schema", input: { hint: "Optional command name" } },
    ...[...commands.values()].map(({ name, capability }) => ({
      name, description: capability.description || capability.name,
      input: { hint: "JSON object or --key value --flag" },
      _meta: { [ACP_INPUT_SCHEMA_META]: capability.inputSchema, [ACP_SAFETY_META]: capability.safetyLevel },
    })),
  ];
}

export class AcpGatewayAgent {
  private commands: ReturnType<typeof gatewayCommands>;
  private readonly dispatcher = new DriverDispatcher();
  private readonly connections = new Set<AgentConnection>();
  private readonly liveNotifiers = new Set<(availableCommands: AvailableCommand[]) => void>();
  private readonly cleanup = new Set<Promise<void>>();
  private stopped = false;
  constructor(packages: ConnectPackage | readonly ConnectPackage[], private readonly options: AcpGatewayOptions = {}) {
    this.commands = gatewayCommands(packages, "acp");
    const { maxSessions = 64, confirmationTimeoutMs = 60_000 } = options;
    if (!Number.isSafeInteger(maxSessions) || maxSessions < 1 || maxSessions > 1024 ||
      !Number.isSafeInteger(confirmationTimeoutMs) || confirmationTimeoutMs < 1 || confirmationTimeoutMs > 2_147_483_647) {
      throw new Error("Invalid ACP gateway limits");
    }
  }

  updatePackages(packages: ConnectPackage | readonly ConnectPackage[]): void {
    if (this.stopped) throw new Error("ACP gateway is closed");
    this.commands = gatewayCommands(packages, "acp");
    const nextAvailable = buildAvailableCommands(this.commands);
    for (const notify of this.liveNotifiers) {
      notify(nextAvailable);
    }
  }

  start(stream?: Stream | ClientApp): AgentConnection {
    if (this.stopped) throw new Error("ACP gateway is closed");
    const settings = this.options;
    type State = { cwd: string; pool: DriverSessionManager; active?: AbortController; notifyCommands: (cmds: AvailableCommand[]) => void };
    const sessions = new Map<string, State>();
    const cleanupTasks = new Set<Promise<void>>();
    const cleanup = (state: State) => {
      state.active?.abort(new Error("ACP session closed"));
      const task = state.pool.close();
      cleanupTasks.add(task);
      void task.finally(() => cleanupTasks.delete(task));
      return task;
    };
    const broadcastToConnection = (availableCommands: AvailableCommand[]) => {
      for (const state of sessions.values()) {
        state.notifyCommands(availableCommands);
      }
    };
    this.liveNotifiers.add(broadcastToConnection);

    const app = agent()
      .onRequest(AGENT_METHODS.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: "everything-connect", version: manifest.version },
        agentCapabilities: { loadSession: false, sessionCapabilities: { close: {} } },
        authMethods: [],
      }))
      .onRequest(AGENT_METHODS.session_new, ({ params, client }) => {
        if (!isAbsolute(params.cwd)) throw RequestError.invalidParams(undefined, "cwd must be absolute");
        if (params.mcpServers.length) throw RequestError.invalidParams(undefined, "Additional MCP servers are not supported");
        if (sessions.size >= (settings.maxSessions ?? 64)) throw RequestError.invalidParams(undefined, "ACP session limit reached");
        const sessionId = randomUUID();
        const notifyCommands = (availableCommands: AvailableCommand[]) => {
          if (sessions.has(sessionId)) void client.notify(CLIENT_METHODS.session_update, {
            sessionId, update: { sessionUpdate: "available_commands_update", availableCommands },
          }).catch(() => undefined);
        };
        sessions.set(sessionId, { cwd: settings.context?.cwd ?? params.cwd, pool: new DriverSessionManager(), notifyCommands });
        // Announce after the session/new response has been queued.
        setImmediate(() => notifyCommands(buildAvailableCommands(this.commands)));
        return { sessionId };
      })
      .onRequest(AGENT_METHODS.session_close, async ({ params }) => {
        const state = sessions.get(params.sessionId);
        if (state) { sessions.delete(params.sessionId); await cleanup(state); }
        return {};
      })
      .onNotification(AGENT_METHODS.session_cancel, ({ params }) => {
        sessions.get(params.sessionId)?.active?.abort(new Error("ACP prompt cancelled"));
      })
      .onRequest(AGENT_METHODS.session_prompt, async ({ params, client, signal: requestSignal }) => {
        const { sessionId, prompt } = params;
        const state = sessions.get(sessionId);
        if (!state) throw RequestError.resourceNotFound(sessionId);
        if (state.active) throw RequestError.invalidParams(undefined, "Session already has an active prompt");
        const active = new AbortController();
        state.active = active;
        const signal = AbortSignal.any([requestSignal, active.signal, ...(settings.context?.signal ? [settings.context.signal] : [])]);
        const update = (update: SessionUpdate) => client.notify(CLIENT_METHODS.session_update, { sessionId, update });
        const message = (value: unknown) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: jsonBlock(value) } });
        let toolCallId: string | undefined;
        try {
          signal.throwIfAborted();
          if (prompt.some(block => block.type !== "text")) throw new Error("The deterministic gateway accepts text commands only");
          const text = prompt.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
          if (Buffer.byteLength(text) > 256 * 1024) throw new Error("ACP prompt exceeds 256 KiB");
          const parsed = parseAcpCommand(text, this.commands);
          if (parsed.kind === "info") { await message(parsed.data); return { stopReason: "end_turn" }; }
          const { pkg, capability, name } = parsed.command;
          const args = validateCapabilityInput(capability, parsed.args);
          toolCallId = randomUUID();
          const call = { toolCallId, title: capability.name, name, rawInput: args, status: "pending" as const };
          await update({ sessionUpdate: "tool_call", ...call });
          if (!settings.context?.dryRun && capability.safetyLevel === "destructive" && settings.requireConfirmation !== false) {
            const confirm = AbortSignal.any([signal, AbortSignal.timeout(settings.confirmationTimeoutMs ?? 60_000)]);
            const response = await client.request<RequestPermissionResponse, RequestPermissionRequest>(CLIENT_METHODS.session_request_permission, {
              sessionId, toolCall: call, options: [
                { optionId: "allow", name: "Allow once", kind: "allow_once" },
                { optionId: "deny", name: "Reject", kind: "reject_once" },
              ],
            }, { cancellationSignal: confirm, stopWaitingOnCancel: true }).catch(() => undefined);
            signal.throwIfAborted();
            if (confirm.aborted || response?.outcome.outcome !== "selected" || response.outcome.optionId !== "allow") {
              throw new Error("Destructive capability was not approved");
            }
          }
          signal.throwIfAborted();
          await update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
          signal.throwIfAborted();
          const exec = settings.executor ?? this.dispatcher.executeCapability.bind(this.dispatcher);
          const result = await exec(pkg, capability.id, args, { ...settings.context, cwd: state.cwd, signal,
            sessionPool: settings.context?.sessionPool ?? (pkg.sessionStrategy === "daemon-pooled" ? state.pool : undefined) });
          signal.throwIfAborted();
          const rendered = jsonBlock(result);
          await update({ sessionUpdate: "tool_call_update", toolCallId, status: result.ok ? "completed" : "failed",
            content: [{ type: "content", content: { type: "text", text: rendered } }] });
          toolCallId = undefined;
          await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: rendered } });
          return { stopReason: result.ok ? "end_turn" : "refusal" };
        } catch (error) {
          if (toolCallId) await update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" }).catch(() => undefined);
          if (!signal.aborted) await message({ ok: false, error: errorMessage(error) }).catch(() => undefined);
          return { stopReason: signal.aborted ? "cancelled" : "refusal" };
        } finally { if (state.active === active) state.active = undefined; }
      });
    const connection = !stream ? app.connect(ndJsonStream(Writable.toWeb(process.stdout),
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)) :
      "readable" in stream ? app.connect(stream) : app.connect(stream);
    this.connections.add(connection);
    const done = async () => {
      this.liveNotifiers.delete(broadcastToConnection);
      this.connections.delete(connection);
      await Promise.allSettled([...sessions.values()].map(cleanup));
      sessions.clear();
      await Promise.allSettled(cleanupTasks);
    };
    const finished = connection.closed.then(done, done);
    this.cleanup.add(finished);
    void finished.finally(() => this.cleanup.delete(finished));
    return connection;
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.liveNotifiers.clear();
    const connections = [...this.connections];
    connections.forEach(connection => connection.close());
    await Promise.allSettled(connections.map(connection => connection.closed));
    await Promise.allSettled(this.cleanup);
    await this.dispatcher.close();
  }
}
