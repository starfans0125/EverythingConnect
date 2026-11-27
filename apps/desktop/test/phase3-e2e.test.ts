import { echoBinding } from "./echo-binding.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DaemonClient, EverythingConnectDaemon, type AuditSnapshot, type DaemonOptions } from "@everything-connect/daemon";
import { deconstructTarget, type BinaryData, type ElectronData } from "@everything-connect/deconstructor";
import type { Capability, ConnectPackage } from "@everything-connect/ir";
import type { HostProjectLinkPlan, HostProjectLinkResult } from "@everything-connect/transpilers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it } from "vitest";

const exec = promisify(execFile);
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const cli = join(workspace, "apps", "cli", "dist", "index.js");
const echo: Capability = {
  id: "echo", name: "Echo", description: "", safetyLevel: "read-only", evidence: [],
  inputSchema: { type: "object", required: ["value"], properties: { value: { type: "string" } }, additionalProperties: false },
  binding: echoBinding("{{value}}"),
};
const flow: Capability = {
  ...echo, id: "flow", name: "Flow",
  binding: { type: "pipeline", steps: [
    { id: "first", capabilityId: "echo", argsTemplate: { value: "{{input.value}}" } },
    { id: "second", capabilityId: "echo", argsTemplate: { value: "{{steps.first.output}}-done" } },
  ] },
};
const pkg = (capabilities: Capability[] = [echo], id = "wave7"): ConnectPackage => ({
  irVersion: "1.0", id, name: "Wave 7", description: "", version: "1", sourceType: "custom",
  sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: true }, capabilities,
});

async function scratch(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(workspace, ".ec-wave7-"));
  try { await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

async function start(root: string, options: Partial<DaemonOptions> = {}) {
  const stateDir = join(root, "state");
  const daemon = new EverythingConnectDaemon({
    stateDir, workspaceDir: workspace, port: 0, driverContext: { cwd: root },
    cliLaunch: { command: process.execPath, args: [cli] }, ...options,
  });
  const client = new DaemonClient({ stateDir, fallback: false, requestTimeoutMs: 8000 });
  const close = async () => { await Promise.all([client.close(), daemon.close()]); };
  try {
    await daemon.start();
    const origin = daemon.url!;
    const ticket = daemon.createStudioLaunchUrl();
    if (!ticket) throw new Error("Build Studio before running Phase 3 E2E");
    const exchange = await fetch(ticket, { redirect: "manual", signal: AbortSignal.timeout(4000) });
    expect(exchange.status).toBe(303);
    const cookie = exchange.headers.get("set-cookie")!.split(";", 1)[0];
    async function api<T = unknown>(path: string, { method = "GET", body, status = 200 }: { method?: string; body?: unknown; status?: number } = {}): Promise<T> {
      const response = await fetch(origin + "/api/" + path, {
        method, headers: { Cookie: cookie, Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000),
      });
      const data: unknown = await response.json();
      expect(response.status, JSON.stringify(data)).toBe(status);
      return data as T;
    }
    const ec = (...args: string[]) => exec(process.execPath, [cli, ...args], {
      cwd: root, env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 7000,
    });
    return { daemon, client, api, ec, close };
  } catch (error) { await close(); throw error; }
}

it("retains completed, blocked, and failed audit rows across daemon restart and filters before limiting", async () => scratch(async root => {
  const guarded = { ...echo, id: "guarded", safetyLevel: "destructive" } satisfies Capability;
  const first = await start(root, { auditCapacity: 3, destructivePolicy: "deny" });
  let retained: AuditSnapshot["entries"] = [];
  try {
    await first.client.register(pkg([echo, guarded]));
    const call = (capabilityId: string, args: object) => first.api("call", { method: "POST", body: { packageId: "wave7", capabilityId, args } });
    await call("echo", { value: "pruned" });
    expect(await call("echo", { value: "retained" })).toMatchObject({ ok: true, output: "retained" });
    expect(await call("guarded", { value: "must-not-run" })).toMatchObject({ ok: false });
    expect(await call("echo", {})).toMatchObject({ ok: false });
    const reader = new DatabaseSync(join(root, "state", "audit.sqlite"), { readOnly: true });
    try {
      expect(reader.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
      expect(reader.prepare("SELECT count(*) AS count FROM audit_entries").get()).toMatchObject({ count: 3 });
    } finally { reader.close(); }
    retained = (await first.client.getAudit({ packageId: "wave7", protocol: "studio", status: "completed", limit: 1 })).entries;
    expect(retained).toMatchObject([{ status: "completed", args: { value: "retained" } }]);
  } finally { await first.close(); }
  expect(await readdir(join(root, "state"))).not.toEqual(expect.arrayContaining(["audit.sqlite-wal"]));
  const second = await start(root, { auditCapacity: 3 });
  try {
    const snapshot = await second.api<AuditSnapshot>("audit?packageId=wave7&protocol=studio&status=completed&limit=1");
    expect(snapshot.entries).toEqual(retained);
    expect((await second.client.getAudit()).entries.map(entry => entry.status)).toEqual(["failed", "blocked", "completed"]);
    expect((await second.client.getAudit({ protocol: "cli" })).entries).toEqual([]);
    expect((await second.client.getAudit({ packageId: "another" })).entries).toEqual([]);
    await second.api("audit?limit=0", { status: 400 });
  } finally { await second.close(); }
}), 20_000);

it("hot-updates the live MCP catalog, cancels stale approvals, and runs a two-step Studio pipeline", async () => scratch(async root => {
  const { daemon, client, api, ec, close } = await start(root, { mcp: { port: 0 } });
  const mcp = new Client({ name: "phase3-e2e", version: "1.0.0" });
  let pending: Promise<unknown> | undefined;
  try {
    const guarded = { ...echo, id: "guarded", safetyLevel: "destructive" } satisfies Capability;
    const initial = await client.register(pkg([echo, guarded]));
    await mcp.connect(new StreamableHTTPClientTransport(new URL(daemon.mcpEndpoint!)), { timeout: 4000 });
    const tools = async () => (await mcp.listTools()).tools.map(tool => tool.name);
    expect(await tools()).toEqual(["wave7.echo", "wave7.guarded"]);
    await api("packages/missing", { method: "PUT", body: initial, status: 404 });
    await api("packages/wave7", { method: "PUT", body: pkg([echo], "different"), status: 400 });
    await api("packages/wave7", { method: "PUT", body: pkg([flow]), status: 400 });
    expect(await client.getPackage("wave7")).toEqual(initial);

    const approval = once(daemon.safetyGuard, "approval:pending", { signal: AbortSignal.timeout(4000) });
    pending = api("call", { method: "POST", body: { packageId: "wave7", capabilityId: "guarded", args: { value: "pending" } } });
    const [{ id }] = await approval;
    const changed = pkg([echo, flow]);
    const event = once(daemon, "event", { signal: AbortSignal.timeout(4000) });
    // The guard may emit approval:resolved before the package event.
    const updates: string[] = [];
    daemon.on("event", data => { if (data.type === "package:updated") updates.push(data.action); });
    expect(await api("packages/wave7", { method: "PUT", body: changed })).toEqual(changed);
    await event;
    expect(updates).toEqual(["updated"]);
    await api("approvals/" + id, { method: "POST", body: { approve: true }, status: 404 });
    expect(await pending).toMatchObject({ ok: false, error: expect.stringContaining("Capability changed") });
    expect(await tools()).toEqual(["wave7.echo", "wave7.flow"]);
    const resource = await mcp.readResource({ uri: "econnect://packages/wave7/ir" });
    expect(resource.contents[0]).toMatchObject({ text: expect.stringContaining('"pipeline"') });
    const prompt = await mcp.getPrompt({ name: "use-wave7" });
    expect(prompt.messages[0].content).toMatchObject({ text: expect.stringContaining("wave7.flow") });
    expect(await api("call", { method: "POST", body: { packageId: "wave7", capabilityId: "flow", args: { value: "linked" } } }))
      .toMatchObject({ ok: true, output: { steps: { first: "linked", second: "linked-done" }, lastOutput: "linked-done" } });
    expect(JSON.parse(await readFile(join(root, "state", "packages", "wave7.json"), "utf8"))).toEqual(changed);
    const irFile = join(root, "replace.json");
    await writeFile(irFile, JSON.stringify({ ...changed, name: "CLI replacement" }));
    await expect(ec("register", irFile)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("already registered") });
    await ec("register", irFile, "--replace");
    expect(await client.getPackage("wave7")).toMatchObject({ name: "CLI replacement" });
  } finally {
    try { await mcp.close(); }
    finally { await close(); await pending?.catch(() => undefined); }
  }
}), 20_000);

it("reports real executable drift in Studio and exits nonzero through ec doctor", async () => scratch(async root => {
  const path = join(root, process.platform === "win32" ? "health-fixture.exe" : "health-fixture");
  await copyFile(process.execPath, path, constants.COPYFILE_FICLONE);
  const { client, api, ec, close } = await start(root);
  try {
    await client.register(pkg([{ ...echo, binding: { type: "exec", binary: path, argsTemplate: [] } }]));
    expect(await api("doctor/wave7")).toMatchObject({ packageId: "wave7", status: "healthy" });
    expect(await client.doctorPackage("wave7")).toMatchObject({ status: "healthy" });
    expect(JSON.parse((await ec("doctor", "--json")).stdout)).toMatchObject({ status: "healthy" });
    await rename(path, path + ".moved");
    const report = await api("doctor/wave7");
    expect(report).toMatchObject({ packageId: "wave7", status: "broken", capabilities: [{ checks: [{ ok: false }] }] });
    expect(await api("doctor")).toEqual(expect.objectContaining({ status: "broken", packages: [expect.objectContaining({ packageId: "wave7" })] }));
    await expect(ec("doctor", "wave7", "--json")).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"status": "broken"') });
  } finally { await close(); }
}), 20_000);

it("previews without writing and assembles all four host configs through Studio and ec link", async () => scratch(async root => {
  const { client, api, ec, close } = await start(root);
  try {
    await client.register(pkg());
    await client.register(pkg([echo], "unselected"));
    const targetDir = join(root, "project"), other = join(root, "cli-project");
    await mkdir(targetDir); await mkdir(other);
    const body = { targetDir, packageIds: ["wave7"], targets: ["mcp-json", "cursor", "zed", "skills"] };
    const plan = await api<HostProjectLinkPlan>("host-links/plan", { method: "POST", body });
    expect(plan.files.map(file => file.action)).toEqual(["create", "create", "create", "create"]);
    expect(await readdir(targetDir)).toEqual([]);
    await api("host-links/apply", { method: "POST", body: { ...body, expectedPlan: "0".repeat(64) }, status: 409 });
    expect(await readdir(targetDir)).toEqual([]);
    const expectedPlan = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
    const result = await api<HostProjectLinkResult>("host-links/apply", { method: "POST", body: { ...body, expectedPlan } });
    expect(result).toEqual({ written: plan.files.map(file => file.path), unchanged: [], warnings: [] });

    await writeFile(join(other, ".mcp.json"), '{"mcpServers":{"existing":{"command":"keep"}}}');
    const args = ["link", "--dir", other, "--pkg", "wave7", "--json"];
    const cliPlan = JSON.parse((await ec(...args)).stdout) as HostProjectLinkPlan;
    expect(cliPlan.files.map(file => file.action)).toEqual(["merge", "create", "create", "create"]);
    expect(await readdir(other)).toEqual([".mcp.json"]);
    expect(JSON.parse((await ec(...args, "--apply")).stdout)).toMatchObject({ written: cliPlan.files.map(file => file.path), warnings: [] });
    for (const dir of [targetDir, other]) {
      const mcp = JSON.parse(await readFile(join(dir, ".mcp.json"), "utf8"));
      expect(mcp).toMatchObject({ mcpServers: { wave7: { type: "stdio", args: expect.arrayContaining(["serve", "mcp", "wave7"]) } } });
      expect(mcp.mcpServers).not.toHaveProperty("unselected");
      if (dir === other) expect(mcp.mcpServers).toHaveProperty("existing.command", "keep");
      expect(JSON.parse(await readFile(join(dir, ".cursor", "mcp.json"), "utf8")).mcpServers).toHaveProperty("wave7");
      expect(JSON.parse(await readFile(join(dir, ".zed", "settings.json"), "utf8")).agent_servers).toHaveProperty("wave7.type", "custom");
      expect(await readdir(join(dir, "skills"))).toEqual(["wave7"]);
      expect(await readFile(join(dir, "skills", "wave7", "SKILL.md"), "utf8")).toContain("echo");
    }
  } finally { await close(); }
}), 20_000);

const obsidian = "/Applications/Obsidian.app";
it.skipIf(process.platform !== "darwin" || !existsSync(obsidian))("reads the installed Obsidian L1/L4 and both ASAR archives", async () => {
  const { report } = await deconstructTarget({ appPath: obsidian });
  const l1 = report.probes.find(probe => probe.layer === "L1-SYSTEM");
  const l2 = report.probes.find(probe => probe.layer === "L2-ELECTRON");
  const l4 = report.probes.find(probe => probe.layer === "L4-BINARY");
  expect(["ok", "partial"]).toContain(l1?.status);
  expect(["ok", "partial"]).toContain(l2?.status);
  expect(["ok", "partial"]).toContain(l4?.status);
  const data = l2?.data as ElectronData;
  expect(data.sources?.filter(source => source.kind === "asar").map(source => basename(source.path)))
    .toEqual(expect.arrayContaining(["app.asar", "obsidian.asar"]));
  expect(data.filesScanned).toBeGreaterThan(0);
  expect((l4!.data as BinaryData).helperBinaries.length).toBeGreaterThan(0);
  expect((l4!.data as BinaryData).automationHints).toEqual(expect.any(Array));
}, 35_000);
