import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { exportStandalonePackage, verifyStandaloneToolkit } from "@everything-connect/codegen";
import { validateConnectPackage } from "@everything-connect/ir";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectControlMcpServer, EverythingConnectDaemon } from "../dist/index.js";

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
