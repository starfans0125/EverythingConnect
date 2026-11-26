import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { exportStandalonePackage, verifyStandaloneToolkit } from "@everything-connect/codegen";
import { validateConnectPackage } from "@everything-connect/ir";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectControlMcpServer, EverythingConnectDaemon, ReceiptStore } from "../dist/index.js";

it("previews verified toolkit imports in read-only Control MCP and commits them in writable mode", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-control-import-")), stateDir = join(root, "state");
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const pkg = validateConnectPackage({ irVersion: "2.0", id: "portable", name: "Portable", description: "", version: "1", sourceType: "custom",
    sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [] });
  await exportStandalonePackage(pkg, { outDir: join(root, "kit"), target: "all" });
  for (const readOnly of [true, false]) {
    const mcp = new EverythingConnectControlMcpServer({ stateDir, readOnly, driverContext: { cwd: root } });
    const client = new Client({ name: "import-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(b); await client.connect(a);
      const call = (options: Record<string, unknown>) => client.callTool({ name: "ec_import_toolkit", arguments: { sourceDir: "kit", ...options } });
      const preview = await call({});
      const value = Array.isArray(preview.content) && preview.content.find(item => item.type === "text")?.text;
      expect(preview.isError).not.toBe(true);
      const plan = JSON.parse(value);
      expect(plan).toMatchObject({ applied: false, added: ["portable"] });
      const result = await call({ apply: true, expectedToolkitRevision: plan.toolkitRevision, expectedCatalogRevision: plan.beforeRevision });
      if (readOnly) {
        expect(result.isError).toBe(true);
        await expect(access(join(stateDir, "packages"))).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(result.isError).not.toBe(true);
        expect((await client.listTools()).tools.map(tool => tool.name)).toContain("ec_import_toolkit");
        const retry = await call({ apply: true });
        expect(JSON.parse(Array.isArray(retry.content) && retry.content.find(item => item.type === "text")?.text)).toMatchObject({ added: [], reused: ["portable"] });
      }
    } finally { await client.close(); await mcp.close(); }
  }
  for (const readOnly of [true, false]) {
    const mcp = new EverythingConnectControlMcpServer({ stateDir, readOnly });
    const client = new Client({ name: "withdraw-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(b); await client.connect(a);
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        const content = Array.isArray(result.content) && result.content.find(item => item.type === "text")?.text;
        if (result.isError) throw new Error(content);
        return JSON.parse(content);
      };
      const [item] = await call("ec_list_toolkit_installations", {});
      expect(item.rootId).toBe("portable");
      expect(await call("ec_list_toolkit_installations", { limit: 1 })).toMatchObject({ items: [{ id: item.id }] });
      expect(await call("ec_list_toolkit_installations", { installationId: item.id })).toEqual(item);
      const preview = await call("ec_uninstall_toolkit", { installationId: item.id });
      expect(preview.removed).toEqual(["portable"]);
      const request = { installationId: item.id, apply: true, expectedPlanRevision: preview.planRevision };
      if (readOnly) {
        await expect(call("ec_uninstall_toolkit", request)).rejects.toThrow(/read.only/i);
        expect(await call("ec_list_toolkit_installations", {})).toHaveLength(1);
      } else {
        expect(await call("ec_uninstall_toolkit", request)).toEqual({ ...preview, applied: true });
        expect(await call("ec_list_toolkit_installations", { history: true })).toMatchObject([{ id: item.id, status: "removed" }]);
      }
    } finally { await client.close(); await mcp.close(); }
  }
});

it("previews and replays upgrades through read-only Control MCP while reserving application for writable mode", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-upgrade-mcp-")), stateDir = join(root, "state");
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  for (const version of ["1", "2"]) {
    const p = validateConnectPackage({ irVersion: "2.0", id: "portable", name: "Portable", version, description: "", sourceType: "custom",
      sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [] });
    await exportStandalonePackage(p, { outDir: join(root, version), target: "all" });
  }
  const local = new DaemonClient({ stateDir });
  let id: string;
  try {
    const original = await local.importToolkit({ sourceDir: join(root, "1"), apply: true });
    if (!original.installationId) throw new Error("No original receipt");
    id = original.installationId;
  } finally { await local.close(); }
  for (const mode of ["preview", "apply", "history"]) {
    const mcp = new EverythingConnectControlMcpServer({ stateDir, readOnly: mode !== "apply", driverContext: { cwd: root } });
    const client = new Client({ name: "upgrade-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(b); await client.connect(a);
      const call = async (args: Record<string, unknown>) => {
        const reply = await client.callTool({ name: "ec_upgrade_toolkit", arguments: { installationId: id, ...args } });
        const value = Array.isArray(reply.content) && reply.content.find(item => item.type === "text")?.text;
        if (reply.isError) throw new Error(value);
        return JSON.parse(value);
      };
      if (mode === "history") expect(await call({})).toMatchObject({ alreadyApplied: true, updated: [{ id: "portable" }] });
      else {
        const preview = await call({ sourceDir: "2", keepPrevious: true });
        expect(preview.applied).toBe(false);
        const apply = { sourceDir: "2", keepPrevious: true, apply: true, expectedPlanRevision: preview.planRevision, expectedToolkitRevision: preview.toolkitRevision };
        if (mode === "preview") await expect(call(apply)).rejects.toThrow(/read.only/i);
        else expect(await call(apply)).toMatchObject({ applied: true, fromInstallationId: id, updated: [{ fromVersion: "1", toVersion: "2" }] });
      }
    } finally { await client.close(); await mcp.close(); }
  }
  for (const readOnly of [true, false]) {
    const mcp = new EverythingConnectControlMcpServer({ stateDir, readOnly, driverContext: { cwd: root } });
    const client = new Client({ name: "rollback-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(b); await client.connect(a);
      const call = async (name: string, args: Record<string, unknown>) => {
        const reply = await client.callTool({ name, arguments: args });
        const value = Array.isArray(reply.content) && reply.content.find(item => item.type === "text")?.text;
        if (reply.isError) throw new Error(value);
        return JSON.parse(value);
      };
      const { installationId } = await call("ec_upgrade_toolkit", { installationId: id });
      const info = await call("ec_toolkit_rollback_point", { installationId });
      expect(info).toMatchObject({ retained: true, rootId: "portable", previousInstallationId: id });
      const plan = await call("ec_rollback_toolkit", { installationId });
      expect(plan.applied).toBe(false);
      const apply = { installationId, apply: true, expectedPlanRevision: plan.planRevision };
      if (readOnly) {
        await expect(call("ec_rollback_toolkit", apply)).rejects.toThrow(/read.only/i);
        await expect(call("ec_toolkit_rollback_point", { installationId, discard: true })).rejects.toThrow(/read.only/i);
      } else {
        expect(await call("ec_rollback_toolkit", apply)).toMatchObject({ restoresInstallationId: id, applied: true });
        expect(await call("ec_toolkit_rollback_point", { installationId, discard: true })).toMatchObject({ retained: false, discarded: false });
      }
    } finally { await client.close(); await mcp.close(); }
  }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps recovery and receipts available on cold start while catalog files cannot be read", async () => {
  const root = await mkdtemp(join(tmpdir(), "ec-degraded-recovery-")), stateDir = join(root, "state"), source = join(root, "source");
  const dir = join(stateDir, "packages"), file = join(dir, "portable.json");
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 }), http = new DaemonClient({ stateDir, fallback: false });
  const mcp = new EverythingConnectControlMcpServer({ stateDir }), agent = new Client({ name: "observer", version: "1" });
  const store = new ReceiptStore();
  const pkg = validateConnectPackage({ irVersion: "2.0", id: "portable", name: "Portable", description: "", version: "1", sourceType: "custom",
    sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [{ id: "read", name: "read", description: "",
      safetyLevel: "read-only", inputSchema: { type: "object" }, evidence: [], binding: { type: "exec", binary: process.execPath, argsTemplate: ["--version"] } }] });
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 }); await writeFile(file, JSON.stringify(pkg)); await chmod(file, 0);
    await exportStandalonePackage(pkg, { outDir: source, target: "cli" });
    store.open(join(stateDir, "receipts.sqlite"));
    const receipt = store.create({ packageId: "portable", capabilityId: "read", protocol: "cli" }); store.finish(receipt.id, { state: "completed" });
    await daemon.start();
    expect((await http.health())?.registryObservation?.state).toBe("unavailable");
    await expect(http.listPackages()).rejects.toMatchObject({ status: 503 });
    await expect(http.verify()).rejects.toMatchObject({ status: 503 });
    expect(await http.recoverToolkit({ sourceDir: source })).toMatchObject({ alreadyPublished: true });
    const [a, b] = InMemoryTransport.createLinkedPair(); await mcp.connect(b); await agent.connect(a);
    const names = async () => (await agent.listTools()).tools.map(t => t.name);
    expect(await names()).toContain("ec_recover_toolkit"); expect(await names()).not.toContain("portable.read");
    const overview = await agent.readResource({ uri: "econnect://control/overview" });
    const content = overview.contents[0];
    if (!("text" in content)) throw new Error("Missing overview text");
    expect(JSON.parse(content.text)).toMatchObject({ packageCount: null, registryObservation: { state: "unavailable" } });
    expect((await agent.callTool({ name: "ec_list_packages", arguments: {} })).isError).toBe(true);
    const detail = await agent.callTool({ name: "ec_get_receipt", arguments: { receiptId: receipt.id } });
    expect(JSON.stringify(detail.content)).toContain(receipt.id);
    expect((await agent.callTool({ name: "ec_recover_toolkit", arguments: { sourceDir: source, outDir: join(root, "copy") } })).isError).not.toBe(true);
    await chmod(file, 0o600);
    expect(await names()).toContain("portable.read");
    await expect.poll(async () => (await http.health())?.registryObservation?.state, { timeout: 7000 }).toBe("ready");
    expect((await http.listPackages()).map(p => p.id)).toEqual(["portable"]);
  } finally {
    await chmod(file, 0o600).catch(() => undefined); await agent.close(); await mcp.close(); await http.close(); await daemon.close(); store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 12_000);

it("recovers a toolkit through HTTP and Control MCP without its registry entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "ec-remote-recovery-")), stateDir = join(root, "state");
  const source = join(root, "source"), destination = join(root, "restored"), archive = join(root, "archive");
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 }), http = new DaemonClient({ stateDir, fallback: false });
  try {
    await exportStandalonePackage(validateConnectPackage({ irVersion: "2.0", id: "portable", name: "Portable", description: "",
      version: "1.0.0", sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [] }),
    { outDir: source, target: "all" });
    await daemon.start();
    expect(await http.listPackages()).toEqual([]);
    const { token } = JSON.parse(await readFile(join(stateDir, "daemon.json"), "utf8"));
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const reservation = await fetch(daemon.url + "/api/toolkits/operations", { method: "POST", headers });
    expect(reservation.status).toBe(201);
    const { id } = await reservation.json() as { id: string };
    const stopped = await fetch(daemon.url + "/api/toolkits/operations/" + id, { method: "DELETE", headers });
    expect(await stopped.json()).toEqual({ state: "cancelled-before-start" });
    const late = await fetch(daemon.url + "/api/toolkits/recover", { method: "POST", headers: { ...headers, "X-EC-Toolkit-Operation": id },
      body: JSON.stringify({ sourceDir: source, outDir: destination }) });
    expect(late.status).toBe(409);
    await late.text();
    await expect(access(destination)).rejects.toMatchObject({ code: "ENOENT" });
    const next = await fetch(daemon.url + "/api/toolkits/operations", { method: "POST", headers });
    const { id: active } = await next.json() as { id: string };
    const body = JSON.stringify({ sourceDir: source, outDir: destination });
    const pending = request(daemon.url + "/api/toolkits/recover", { method: "POST", headers: { ...headers,
      Expect: "100-continue", "Content-Length": Buffer.byteLength(body), "X-EC-Toolkit-Operation": active } });
    const continued = once(pending, "continue"), response = once(pending, "response");
    try {
      pending.flushHeaders(); await continued;
      const ack = await fetch(daemon.url + "/api/toolkits/operations/" + active, { method: "DELETE", headers });
      expect(await ack.json()).toEqual({ state: "cancellation-requested" });
      const [reply] = await response;
      expect(reply.statusCode).toBe(409); reply.resume();
      pending.end();
      await expect(access(destination)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { pending.destroy(); }
    await expect(http.recoverToolkit({ sourceDir: source, exact: true })).rejects.toMatchObject({ status: 400 });
    expect(await http.recoverToolkit({ sourceDir: source, outDir: destination })).toMatchObject({ integrity: { ok: true, packageId: "portable" } });
    expect((await verifyStandaloneToolkit(destination)).ok).toBe(true);
    for (const readOnly of [true, false]) {
      const server = new EverythingConnectControlMcpServer({ stateDir, readOnly, driverContext: { cwd: root } });
      const client = new Client({ name: "toolkit-reader", version: "1" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(b); await client.connect(a);
        const result = await client.callTool({ name: "ec_recover_toolkit", arguments: { sourceDir: "source", outDir: "archive", exact: true } });
        const text = Array.isArray(result.content) && result.content.find(item => item.type === "text")?.text;
        if (readOnly) {
          expect(result.isError).toBe(true); expect(text).toMatch(/read.only/i);
          await expect(access(archive)).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          expect(result.isError).not.toBe(true);
          expect(JSON.parse(text)).toMatchObject({ integrity: { ok: true, packageId: "portable" } });
          expect(await readFile(join(archive, "package-integrity.json"), "utf8")).toBe(await readFile(join(source, "package-integrity.json"), "utf8"));
        }
      } finally { await client.close(); await server.close(); }
    }
    expect(await http.listPackages()).toEqual([]);
  } finally { await http.close(); await daemon.close(); await rm(root, { recursive: true, force: true }); }
}, 10_000);
