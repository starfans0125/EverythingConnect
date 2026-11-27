import manifest from "../package.json" with { type: "json" };
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { AGENT_METHODS, CLIENT_METHODS, PROTOCOL_VERSION, client, ndJsonStream,
  type RequestPermissionRequest, type RequestPermissionResponse, type SessionUpdate } from "@agentclientprotocol/sdk";
import { DriverDispatcher } from "@everything-connect/drivers";
import { interpolateArgs, serializeConnectPackage, validateConnectPackage } from "@everything-connect/ir";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import { ingestAcp, ingestCli, ingestMcp, McpGatewayServer } from "../dist/index.js";

const prefix = fileURLToPath(new URL("../../../.econnect-protocol-", import.meta.url));
const cli = fileURLToPath(new URL("../../../apps/cli/dist/index.js", import.meta.url));
const argsSchema = { properties: { flag: { type: "string", "x-ec-flag": "--flag" } } };
const requestOptions = () => ({ cancellationSignal: AbortSignal.timeout(4_000), stopWaitingOnCancel: true });

function textJson(content: unknown) {
  expect(content).toEqual([{ type: "text", text: expect.any(String) }]);
  return JSON.parse((content as [{ text: string }])[0].text);
}

function acpJson(text: string) {
  expect(text).toMatch(/^```json\n[\s\S]+\n```$/);
  return JSON.parse(text.slice(8, -4));
}

describe("ConnectIR validation and argv boundaries", () => {
  it("rejects duplicate capability IDs", () => {
    const capability = { id: "cmd", name: "cmd", description: "Fixture", safetyLevel: "read-only",
      inputSchema: { type: "object" }, binding: { type: "exec", binary: "/bin/echo", argsTemplate: [] }, evidence: [] };
    expect(() => validateConnectPackage({
      irVersion: "1.0", id: "fixture", name: "Fixture", version: "1.0.0", description: "Fixture",
      sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: true },
      capabilities: [capability, { ...capability }],
    })).toThrow(/Duplicate capability ID/);
  });

  it("rejects option-name, positional and short-flag injection while preserving safe values", () => {
    expect(() => interpolateArgs(["--{{flag}}"], { flag: "literal" })).toThrow(/cannot alter option names/);
    expect(() => interpolateArgs(["{{flag}}"], { flag: "--literal" })).toThrow(/literal -- delimiter/);
    expect(() => interpolateArgs(["-f", "{{flag}}"], { flag: "--literal" })).toThrow(/require a long flag/);
    expect(interpolateArgs(["{{...flags}}"], { flag: "--literal" }, argsSchema)).toEqual(["--flag=--literal"]);
    expect(interpolateArgs(["--", "{{flag}}"], { flag: "--literal" })).toEqual(["--", "--literal"]);
  });

  it("rejects NUL bytes before dispatch, even after the operand delimiter", () => {
    expect(() => interpolateArgs(["{{...flags}}"], { flag: "first\0second" }, argsSchema)).toThrow(/NUL bytes/);
    expect(() => interpolateArgs(["--", "{{flag}}"], { flag: "first\0second" })).toThrow(/NUL bytes/);
  });
});

it("round-trips a CLI through MCP and ACP SDKs, re-ingests both, and dispatches back to the CLI", async () => {
  const root = await mkdtemp(prefix);
  const dispatcher = new DriverDispatcher();
  const mcpClient = new McpClient({ name: "protocol-mesh-test", version: "1.0.0" });
  let gateway: McpGatewayServer | undefined;
  try {
    const entryFile = join(root, "fixture {{label}}.mjs");
    const marker = entryFile + ".executed";
    await writeFile(entryFile, [
      'import { writeFileSync } from "node:fs";',
      'const args = process.argv.slice(2);',
      'if (args[0] === "--help") console.log("Usage: fixture <command>\\n\\nCommands:\\n  cmd  Print arguments\\n  guarded  Write a temporary marker");',
      'else if (args[1] === "--help") console.log("Usage: fixture " + args[0] + " --flag <VALUE>\\n\\nOptions:\\n  --flag <VALUE>  Value to print");',
      'else { if (args[0] === "guarded") writeFileSync(process.argv[1] + ".executed", args[2]); console.log(args.join("\\n")); }',
    ].join("\n"));
    const ingested = await ingestCli(process.execPath, { id: "fixture", entryFile });
    expect(ingested.capabilities.map(cap => [cap.id, cap.safetyLevel])).toEqual([
      ["cmd", "destructive"], ["guarded", "destructive"],
    ]);
    const cliIR = validateConnectPackage({ ...ingested, capabilities: ingested.capabilities.map(cap =>
      cap.id === "cmd" ? { ...cap, safetyLevel: "read-only" } : cap) });
    expect(cliIR.capabilities[0]).toMatchObject({ inputSchema: { required: ["flag"] },
      evidence: [{ layer: "L0-PROTOCOL", locator: "cmd --help" }] });

    gateway = new McpGatewayServer(cliIR);
    const listener = await gateway.listen({ port: 0 });
    const transport = new StreamableHTTPClientTransport(new URL(listener.url));
    await mcpClient.connect(transport, { signal: AbortSignal.timeout(4_000) });
    const toolList = await mcpClient.listTools(undefined, { timeout: 4_000 });
    expect(toolList.tools).toMatchObject([
      { name: "cmd", annotations: { readOnlyHint: true }, inputSchema: { required: ["flag"] } },
      { name: "guarded", annotations: { destructiveHint: true } },
    ]);
    const mcpCall = await mcpClient.callTool({ name: "cmd", arguments: { flag: "from MCP" } }, undefined, { timeout: 4_000 });
    expect(mcpCall.isError).not.toBe(true);
    expect(textJson(mcpCall.content)).toMatchObject({ ok: true, rawText: "cmd\n--flag\nfrom MCP\n" });

    const mcpEndpoint = { transport: "http", endpoint: listener.url, id: "from-mcp", timeoutMs: 4_000 } as const;
    const mcpIR = await ingestMcp(mcpEndpoint);
    expect(mcpIR).toMatchObject({ sourceType: "mcp", capabilities: [
      { id: "cmd", safetyLevel: "read-only", binding: { type: "mcp-client", toolName: "cmd" },
        evidence: [{ locator: "tools/list:cmd" }] },
      { id: "guarded", safetyLevel: "destructive" },
    ] });
    const viaMcp = await dispatcher.executeCapability(mcpIR, "cmd", { flag: "dispatch MCP" }, { timeoutMs: 4_000 });
    expect(viaMcp.ok).toBe(true);
    expect(textJson((viaMcp.output as { content: unknown }).content)).toMatchObject({ rawText: "cmd\n--flag\ndispatch MCP\n" });

    // Use the built CLI to host AcpGatewayAgent over stdio, backed by the re-ingested MCP package.
    const state = join(root, "state");
    await mkdir(join(state, "packages"), { recursive: true, mode: 0o700 });
    await writeFile(join(state, "packages", "from-mcp.json"), serializeConnectPackage(mcpIR));
    const acpEndpoint = { command: process.execPath, args: [cli, "serve", "acp", "from-mcp", "--state-dir", state], cwd: root, timeoutMs: 4_000 };
    const child = spawn(acpEndpoint.command, acpEndpoint.args, { cwd: root, stdio: ["pipe", "pipe", "inherit"] });
    const exited = new Promise<void>(resolve => { child.once("close", () => resolve()); });
    const updates: SessionUpdate[] = [];
    const permissions: RequestPermissionRequest[] = [];
    let decision = "deny";
    const acpClient = client()
      .onNotification(CLIENT_METHODS.session_update, ({ params }) => { updates.push(params.update); })
      .onRequest(CLIENT_METHODS.session_request_permission, ({ params }): RequestPermissionResponse => {
        permissions.push(params);
        return { outcome: { outcome: "selected", optionId: decision } };
      })
      .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
    child.on("error", error => acpClient.close(error));
    child.stdin.on("error", error => acpClient.close(error));
    try {
      const init = await acpClient.agent.request(AGENT_METHODS.initialize,
        { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }, requestOptions());
      expect(init).toMatchObject({ protocolVersion: PROTOCOL_VERSION, agentInfo: { name: "everything-connect", version: manifest.version } });
      const session = await acpClient.agent.request(AGENT_METHODS.session_new, { cwd: root, mcpServers: [] }, requestOptions());
      const prompt = async (text: string) => {
        const start = updates.length;
        const reply = await acpClient.agent.request(AGENT_METHODS.session_prompt,
          { sessionId: session.sessionId, prompt: [{ type: "text", text }] }, requestOptions());
        const observed = updates.slice(start);
        const message = observed.flatMap(update => update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? [update.content.text] : []).join("");
        return { stop: reply.stopReason, data: acpJson(message), observed };
      };
      expect(await prompt("/help")).toMatchObject({ stop: "end_turn", data: [
        { command: "/cmd", safetyLevel: "read-only" }, { command: "/guarded", safetyLevel: "destructive" },
      ] });
      expect(await prompt("/schema")).toMatchObject({ stop: "end_turn", data: {
        cmd: { properties: { flag: { type: "string" } }, required: ["flag"] }, guarded: { required: ["flag"] },
      } });
      const command = await prompt("/cmd --flag val");
      expect(command).toMatchObject({ stop: "end_turn", data: { ok: true } });
      expect(textJson(command.data.output.content)).toMatchObject({ rawText: "cmd\n--flag\nval\n" });
      expect(permissions).toHaveLength(0);

      const refused = await prompt("/guarded --flag denied");
      expect(refused).toMatchObject({ stop: "refusal", data: { ok: false, error: "Destructive capability was not approved" } });
      expect(refused.observed).not.toContainEqual(expect.objectContaining({ status: "in_progress" }));
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
      decision = "allow";
      const approved = await prompt("/guarded --flag approved");
      expect(approved).toMatchObject({ stop: "end_turn", data: { ok: true } });
      expect(approved.observed).toContainEqual(expect.objectContaining({ sessionUpdate: "tool_call_update", status: "completed" }));
      expect(permissions).toHaveLength(2);
      expect(permissions[1].options).toMatchObject([{ kind: "allow_once" }, { kind: "reject_once" }]);
      expect(await readFile(marker, "utf8")).toBe("approved");
      await acpClient.agent.request(AGENT_METHODS.session_close, { sessionId: session.sessionId }, requestOptions());
    } finally {
      acpClient.close();
      child.kill();
      await exited;
    }

    const acpIR = await ingestAcp({ ...acpEndpoint, id: "from-acp", commandWaitMs: 2_000 });
    expect(acpIR).toMatchObject({ sourceType: "acp", capabilities: expect.arrayContaining([
      expect.objectContaining({ id: "cmd", safetyLevel: "read-only", inputSchema: { ...mcpIR.capabilities[0].inputSchema },
        binding: expect.objectContaining({ type: "acp-client", commandName: "cmd" }),
        evidence: [expect.objectContaining({ locator: "available_commands_update:cmd" })] }),
      expect.objectContaining({ id: "guarded", safetyLevel: "destructive" }),
    ]) });
    const viaAcp = await dispatcher.executeCapability(acpIR, "cmd", { flag: "dispatch ACP" }, { timeoutMs: 4_000 });
    expect(viaAcp).toMatchObject({ ok: true, output: { stopReason: "end_turn" } });
    expect(textJson(acpJson(viaAcp.rawText!).output.content)).toMatchObject({ rawText: "cmd\n--flag\ndispatch ACP\n" });
  } finally {
    try {
      await dispatcher.close();
    } finally {
      await Promise.allSettled([mcpClient.close(), gateway?.close()]);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 20_000);
