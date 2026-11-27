import manifest from "../package.json" with { type: "json" };
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { EverythingConnectDaemon, type AuditSnapshot, type CallRequest, type VerifyReport } from "@everything-connect/daemon";
import type { DeconstructResult, PackageVerificationReport } from "@everything-connect/deconstructor";
import type { Capability, ConnectPackage } from "@everything-connect/ir";
import { expect, it, type TestContext } from "vitest";

const exec = promisify(execFile);
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const cli = join(workspace, "apps/cli/dist/index.js");
const timeout = 8000;
const emptyInput = { type: "object", additionalProperties: false, properties: {} };
const version: Capability = {
  id: "version", name: "Version", description: "", evidence: [], safetyLevel: "read-only", inputSchema: emptyInput,
  outputSchema: { type: "object", properties: { version: { type: "integer" } }, required: ["version"] },
  binding: { type: "exec", binary: "/usr/bin/printf", argsTemplate: ["%s", 'RESULT:{"version":5}'], jsonOutputPrefix: "RESULT:" },
};
const pkg = (id: string, capabilities: Capability[], openapi?: boolean): ConnectPackage => ({
  irVersion: "1.0", id, name: id, version: "1.0.0", description: "", sourceType: "custom", sessionStrategy: "stateless",
  exposedProtocols: { cli: true, mcp: true, acp: true, ...(openapi !== undefined && { openapi }) }, capabilities,
});

async function sandbox(context: TestContext) {
  const root = await mkdtemp(join(workspace, ".econnect-phase5-"));
  const stateDir = join(root, "state");
  context.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const options = {
    cwd: root, timeout,
    env: { ...process.env, ECONNECT_HOME: stateDir, HOME: root, TMPDIR: root, NODE_PATH: "", NODE_DISABLE_COMPILE_CACHE: "1" },
  };
  const ec = (...args: string[]) => exec(process.execPath, [cli, ...args], options);
  return { root, stateDir, ec, options };
}

const jsonRequest = (method: string, body?: unknown): RequestInit => ({
  method, signal: AbortSignal.timeout(timeout),
  ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
});

async function start({ root, stateDir }: Awaited<ReturnType<typeof sandbox>>) {
  const daemon = await new EverythingConnectDaemon({
    stateDir, workspaceDir: workspace, port: 0, openapi: { port: 0 }, driverContext: { cwd: root },
  }).start();
  try {
    const ticket = daemon.createStudioLaunchUrl();
    if (!ticket) throw new Error("Build Studio before running Phase 5 E2E");
    const response = await fetch(ticket, { redirect: "manual", signal: AbortSignal.timeout(timeout) });
    expect(response.status).toBe(303);
    const cookie = response.headers.get("set-cookie")!.split(";", 1)[0];
    const api = async <T = unknown>(path: string, method = "GET", body?: unknown, status = 200): Promise<T> => {
      const request = jsonRequest(method, body);
      const reply = await fetch(daemon.url + "/api/" + path, {
        ...request, headers: { ...request.headers, Cookie: cookie, Origin: daemon.url! },
      });
      const value = await reply.json();
      expect(reply.status, JSON.stringify(value)).toBe(status);
      return value as T;
    };
    return { daemon, api };
  } catch (error) { await daemon.close(); throw error; }
}

it("hot-toggles the live OpenAPI gateway, round-trips its spec and persists the protocol audit", async context => {
  const dirs = await sandbox(context);
  const { daemon, api } = await start(dirs);
  const route = "/capabilities/local.version";
  const endpoint = daemon.openapiEndpoint!;
  const specUrl = endpoint + "/openapi.json";
  const spec = async () => {
    const reply = await fetch(specUrl, { signal: AbortSignal.timeout(timeout) });
    expect(reply.status).toBe(200);
    return reply.json() as Promise<{ paths: Record<string, unknown> }>;
  };
  try {
    expect(endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(await api("health")).toMatchObject({ openapiEndpoint: endpoint });
    await api("packages", "POST", pkg("local", [version]), 201);
    expect((await spec()).paths).toEqual({});
    expect(await api("client-configs/local")).toMatchObject({ openapi: null });
    const call: CallRequest = { packageId: "local", capabilityId: "version", protocol: "openapi" };
    await expect(daemon.call(call)).rejects.toMatchObject({ status: 403 });
    expect(await api("packages/local/protocols", "PATCH", { openapi: true })).toMatchObject({ exposedProtocols: { openapi: true } });
    expect(await api("client-configs/local")).toMatchObject({ openapi: { endpoint, specUrl, start: null } });
    expect(await spec()).toMatchObject({ openapi: "3.1.0", servers: [{ url: endpoint }], paths: { [route]: { post: { operationId: "local.version" } } } });
    expect(await api("ingest", "POST", { kind: "openapi", fileOrUrl: specUrl })).toMatchObject({
      sourceType: "openapi", capabilities: [{ binding: { type: "http", urlTemplate: endpoint + route } }],
    });
    const response = await fetch(endpoint + route, jsonRequest("POST", {}));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: 5 });
    const snapshot = await api<AuditSnapshot>("audit?protocol=openapi");
    expect(snapshot.entries).toMatchObject([{ packageId: "local", capabilityId: "version", protocol: "openapi", status: "completed" }]);
    const db = new DatabaseSync(join(dirs.stateDir, "audit.sqlite"), { readOnly: true });
    try {
      const row = db.prepare("SELECT entry FROM audit_entries WHERE json_extract(entry, '$.protocol') = 'openapi'").get();
      expect(JSON.parse(String(row?.entry))).toEqual(snapshot.entries[0]);
    } finally { db.close(); }
    await api("packages/local/protocols", "PATCH", { openapi: false });
    expect((await spec()).paths).toEqual({});
    expect((await fetch(endpoint + route, jsonRequest("POST", {}))).status).toBe(404);
  } finally { await daemon.close(); }
  expect(daemon.openapiEndpoint).toBeUndefined();
}, 25_000);

it.skipIf(process.platform !== "darwin")("deconstructs a real binary plist and verifies contracts through Studio and CLI", async context => {
  const dirs = await sandbox(context);
  const appPath = join(dirs.root, "electron-source");
  await mkdir(appPath);
  const plist = join(dirs.root, "settings.plist");
  await writeFile(plist, JSON.stringify({ Enabled: true, Label: "fixture-value" }));
  await exec("/usr/bin/plutil", ["-convert", "binary1", "--", plist], dirs.options);
  expect((await readFile(plist)).subarray(0, 8).toString("ascii")).toBe("bplist00");
  const { daemon, api } = await start(dirs);
  try {
    const draft = await api<DeconstructResult>("deconstruct", "POST", { appPath: "electron-source", plistPaths: ["settings.plist"] });
    const l1 = draft.report.probes.find(probe => probe.layer === "L1-SYSTEM");
    expect(l1?.data).toMatchObject({ plistFiles: [{ plistPath: plist, format: "binary", entries: expect.arrayContaining([
      { keyPath: "Enabled", valueType: "boolean" }, { keyPath: "Label", valueType: "string" },
    ]) }] });
    expect(JSON.stringify(l1?.data)).not.toContain("fixture-value");
    const read = draft.draftPackage.capabilities.find(cap => cap.binding.type === "plist" && cap.binding.keyPath === "Enabled")!;
    expect(read.safetyLevel).toBe("read-only");
    const valid = pkg("valid", [{ ...read, outputSchema: {
      type: "object", properties: { value: { type: "boolean" } }, required: ["value"],
    } }]);
    const broken = pkg("broken", [{ ...version, binding: { type: "exec", binary: "/usr/bin/printf", argsTemplate: ["{{missing}}"] } }]);
    for (const definition of [valid, broken]) await api("packages", "POST", definition, 201);
    const report = await api<PackageVerificationReport>("verify/valid", "POST", { liveReadOnly: true });
    expect(report).toMatchObject({ mode: "live-read-only", status: "passed", summary: { verified: 1, skipped: 0, failed: 0 },
      capabilities: [{ stage: "live-read-only", sampleInput: {}, preview: { driver: "plist" } }] });
    expect(await api<VerifyReport>("verify", "POST")).toMatchObject({ status: "failed", packages: [
      { packageId: "broken", status: "failed", capabilities: [{ stage: "dry-run", error: expect.stringContaining("Missing template parameter") }] },
      { packageId: "valid", mode: "dry-run", status: "passed" },
    ] });
    await api("verify/valid", "POST", { liveReadOnly: "yes" }, 400);
    await api("verify", "POST", { extra: true }, 400);
    expect(JSON.parse((await dirs.ec("verify", "valid", "--live-read-only", "--json")).stdout)).toMatchObject({ status: "passed", mode: "live-read-only" });
    await expect(dirs.ec("verify", "broken", "--json")).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"status": "failed"') });
  } finally { await daemon.close(); }
  expect((await dirs.ec("verify", "valid")).stdout).toContain("Verification: passed");
  await expect(dirs.ec("verify", "--json")).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"packages"') });
}, 25_000);

it("hot-updates a guarded, projected cross-package pipeline and exports all four entry points", async context => {
  const dirs = await sandbox(context);
  const { api, daemon } = await start(dirs);
  const source = pkg("source", [version]);
  const flow: Capability = {
    id: "flow", name: "Flow", description: "", safetyLevel: "read-only", evidence: [], inputSchema: emptyInput,
    binding: { type: "pipeline", steps: [{ id: "read", packageId: "source", capabilityId: "version" }] },
  };
  const workflow = pkg("workflow", [flow], true);
  try {
    await api("packages", "POST", source, 201);
    await api("packages", "POST", workflow, 201);
    const call = () => api("call", "POST", { packageId: workflow.id, capabilityId: flow.id });
    expect(await call()).toMatchObject({ ok: true, output: { lastOutput: { version: 5 } } });
    const revised: Capability = { ...flow, binding: { type: "pipeline", steps: [
      { id: "read", packageId: "source", capabilityId: "version" },
      { id: "skip", packageId: "source", capabilityId: "version", when: { path: "steps.read.output.version", gt: 10 } },
    ], outputTemplate: { release: "{{steps.read.output.version}}" } } };
    await api("packages/workflow", "PUT", { ...workflow, capabilities: [revised] });
    expect(await call()).toMatchObject({ ok: true, output: {
      steps: { read: { version: 5 } }, skippedSteps: ["skip"], projected: { release: 5 }, lastOutput: { release: 5 },
    } });
    const outDir = join(dirs.root, "export");
    expect(await api("export", "POST", { packageId: workflow.id, target: "all", outDir })).toMatchObject({
      files: expect.arrayContaining(["bin/cli.mjs", "src/mcp-server.mjs", "src/acp-agent.mjs", "src/openapi-server.mjs"]),
    });
    for (const file of ["bin/cli.mjs", "src/mcp-server.mjs", "src/acp-agent.mjs", "src/openapi-server.mjs"]) {
      expect((await readFile(join(outDir, file), "utf8")).length).toBeGreaterThan(0);
    }
    expect(JSON.parse(await readFile(join(outDir, "bundled-packages.json"), "utf8"))).toEqual([source]);
  } finally { await daemon.close(); }
}, 25_000);

it.skipIf(process.platform !== "darwin")("ships the current CLI commands and AXReadValue in the macOS app", async context => {
  const dirs = await sandbox(context);
  const bin = join(workspace, "release/EverythingConnect.app/Contents/Resources/bin");
  const ec = (...args: string[]) => exec(join(bin, "ec"), args, dirs.options);
  expect((await ec("--version")).stdout.trim()).toBe(manifest.version);
  expect(JSON.parse((await ec("verify", "--json")).stdout)).toEqual({ status: "passed", packages: [] });
  expect((await ec("serve", "openapi", "--help")).stdout).toContain("--token <token>");
  const completion = (await ec("completion", "zsh")).stdout;
  expect(completion).toMatch(/'ec verify'\) candidates='[^']*--live-read-only/);
  expect(completion).toMatch(/'ec serve openapi'\) candidates='[^']*--token/);
  await exec("/bin/zsh", ["-n", "-c", completion], dirs.options);
  const probe = await exec(join(bin, "ec-ax-probe"), ["help"], dirs.options);
  expect(probe.stdout).toContain("AXReadValue");
}, 25_000);
