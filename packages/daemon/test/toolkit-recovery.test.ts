import { access, mkdtemp, readFile, rm } from "node:fs/promises";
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
