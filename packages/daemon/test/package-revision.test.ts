import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "../dist/index.js";

const revision = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

it("does not fall back to an unconditional mutation on a daemon without the guarded routes", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-older-catalog-")), client = new DaemonClient({ stateDir });
  let unguarded = 0;
  const server = createServer((request, response) => {
    request.resume();
    const path = new URL(request.url!, "http://localhost").pathname;
    if (path === "/api/packages/shared" || path === "/api/packages/shared/protocols") unguarded++;
    response.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Unknown API route or method" }));
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture port");
    await writeFile(join(stateDir, "daemon.json"), JSON.stringify({ pid: process.pid, port: address.port, token: randomBytes(32).toString("hex") }), { mode: 0o600 });
    const options = { expectedRevision: "a".repeat(64) };
    await expect(client.updatePackage("shared", {}, options)).rejects.toMatchObject({ status: 404 });
    await expect(client.setProtocolExposure("shared", { mcp: true }, options)).rejects.toMatchObject({ status: 404 });
    await expect(client.remove("shared", options)).rejects.toMatchObject({ status: 404 });
    expect(unguarded).toBe(0);
  } finally {
    await client.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  }
});

it.each(["direct", "HTTP"])("keeps a newer package intact on stale exposure changes and removal in %s mode", async mode => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-conditional-mutation-"));
  const a = new DaemonClient({ stateDir, fallback: mode === "direct" });
  const b = new DaemonClient({ stateDir, fallback: mode === "direct" });
  const daemon = mode === "HTTP" ? new EverythingConnectDaemon({ stateDir, port: 0 }) : undefined;
  try {
    await daemon?.start();
    const pkg = await a.register({ irVersion: "2.0", id: "shared", name: "Original", description: "", version: "1",
      sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [] });
    const old = { expectedRevision: revision(pkg) };
    const saved = await b.updatePackage(pkg.id, { ...pkg, description: "second window" }, old);
    await expect(a.setProtocolExposure(pkg.id, { mcp: true }, old)).rejects.toMatchObject({ status: 412 });
    await expect(a.remove(pkg.id, old)).rejects.toMatchObject({ status: 412 });
    expect(await a.getPackage(pkg.id)).toEqual(saved);
    const base = { expectedRevision: revision(saved) };
    const changes = await Promise.allSettled([a.setProtocolExposure(pkg.id, { mcp: true }, base),
      b.setProtocolExposure(pkg.id, { acp: true }, base)]);
    expect(changes.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(changes.find(r => r.status === "rejected")).toMatchObject({ reason: { status: 412 } });
    const current = (await a.getPackage(pkg.id))!;
    expect(await b.remove(pkg.id, { expectedRevision: revision(current) })).toBe(true);
    await expect(a.remove(pkg.id, base)).rejects.toMatchObject({ status: 412 });
    await expect(a.setProtocolExposure(pkg.id, { cli: false }, base)).rejects.toMatchObject({ status: 412 });
    await expect(a.remove(pkg.id, { expectedRevision: "bad" })).rejects.toMatchObject({ status: 400 });
    expect(await a.remove(pkg.id)).toBe(false);
  } finally { await Promise.all([a.close(), b.close()]); await daemon?.close(); await rm(stateDir, { recursive: true, force: true }); }
});

it.each(["direct", "HTTP"])("checks editor revisions while holding the registry writer in %s mode", async mode => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-package-revision-"));
  const a = new DaemonClient({ stateDir, fallback: mode === "direct" });
  const b = new DaemonClient({ stateDir, fallback: mode === "direct" });
  const daemon = mode === "HTTP" ? new EverythingConnectDaemon({ stateDir, port: 0 }) : undefined;
  try {
    await daemon?.start();
    const original = await a.register({ irVersion: "1.0", id: "editor", name: "Original", version: "1",
      description: "草稿", sourceType: "custom", sessionStrategy: "stateless", capabilities: [],
      exposedProtocols: { cli: true, mcp: false, acp: false } });
    const options = { expectedRevision: revision(original) };
    if (daemon) {
      const { token } = JSON.parse(await readFile(join(stateDir, "daemon.json"), "utf8"));
      const response = await fetch(daemon.url + "/api/packages/editor", { headers: { Authorization: "Bearer " + token } });
      expect(response.headers.get("X-EC-Package-Revision")).toBe(options.expectedRevision);
      expect(await response.json()).toEqual(original);
    }
    const results = await Promise.allSettled([a.updatePackage("editor", { ...original, name: "First" }, options),
      b.updatePackage("editor", { ...original, name: "Second" }, options)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { status: 412 } });
    const current = (await a.getPackage("editor"))!;
    expect(current).toEqual(results.find(result => result.status === "fulfilled")?.value);
    await expect(a.updatePackage("editor", original, { expectedRevision: "invalid" })).rejects.toMatchObject({ status: 400 });
    await b.updatePackage("editor", { ...current, description: "merged" }, { expectedRevision: revision(current) });
    expect((await a.getPackage("editor"))?.description).toBe("merged");
    await a.updatePackage("editor", original);
    await a.remove("editor");
    await expect(b.updatePackage("editor", original, options)).rejects.toMatchObject({ status: 412 });
    expect(await b.getPackage("editor")).toBeUndefined();
  } finally {
    await Promise.all([a.close(), b.close()]);
    await daemon?.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
