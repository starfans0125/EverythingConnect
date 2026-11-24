import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EverythingConnectDaemon, type DaemonEvent } from "@everything-connect/daemon";
import { expect, it } from "vitest";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const prefix = join(workspace, ".econnect-studio-");

it("discovers the built Studio and serves authenticated package APIs and live WebSocket events", async () => {
  const index = await readFile(join(desktop, "dist", "index.html"), "utf8");
  for (const bundle of ["main.cjs", "preload.cjs"]) {
    expect((await stat(join(desktop, "dist-electron", bundle))).size).toBeGreaterThan(0);
  }

  const root = await mkdtemp(prefix);
  const daemon = new EverythingConnectDaemon({ stateDir: join(root, "state"), workspaceDir: workspace, port: 0 });
  let socket: WebSocket | undefined;
  try {
    await daemon.start();
    const origin = daemon.url!;
    expect(daemon.port).toBeGreaterThan(0);
    expect(daemon.studioUrl).toBe(origin + "/");
    const request = (path: string, init?: RequestInit) =>
      fetch(new URL(path, origin), { signal: AbortSignal.timeout(4_000), ...init });
    const anonymous = await request("/api/packages");
    expect(anonymous.status).toBe(401);
    await anonymous.json();

    const launch = daemon.createStudioLaunchUrl();
    expect(Boolean(launch)).toBe(true);
    const exchange = await request(launch!, { redirect: "manual" });
    expect(exchange.status).toBe(303);
    expect(exchange.headers.get("location")).toBe("/");
    expect(exchange.headers.get("cache-control")).toBe("no-store");
    const [cookie, ...attributes] = (exchange.headers.get("set-cookie") ?? "").split(/;\s*/);
    expect(new RegExp(`^econnect_studio_${daemon.port}=[a-f0-9]{64}$`).test(cookie)).toBe(true);
    expect(attributes).toEqual(expect.arrayContaining(["Path=/", "HttpOnly", "SameSite=Strict"]));
    const reused = await request(launch!, { redirect: "manual" });
    expect(reused.status).toBe(403);
    await reused.json();

    const page = await request(exchange.headers.get("location")!);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/^text\/html/);
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    const csp = new Map((page.headers.get("content-security-policy") ?? "").split(/;\s*/).map(part => {
      const [name, ...values] = part.split(/\s+/);
      return [name, values];
    }));
    expect(csp.get("default-src")).toEqual(["'self'"]);
    expect(csp.get("script-src") ?? csp.get("default-src")).toEqual(["'self'"]);
    for (const directive of ["base-uri", "frame-ancestors", "object-src"]) expect(csp.get(directive)).toEqual(["'none'"]);
    const wsOrigin = origin.replace(/^http:/, "ws:");
    expect(csp.get("connect-src")).toEqual(["'self'", wsOrigin]);
    expect(await page.text()).toBe(index);
    const scripts = [...index.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts[0]?.[1]).toContain('src="/theme-boot.js"');
    expect(scripts.every(([, attributes, content]) => /\bsrc="\//.test(attributes) && !content.trim())).toBe(true);
    const boot = await request("/theme-boot.js");
    expect(boot.status).toBe(200);
    expect(boot.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(await boot.text()).toContain("econnect.theme.v1");
    for (const [path, type] of [
      ["/fonts/geist-latin.woff2", "font/woff2"],
      ["/fonts/geist-mono-latin.woff2", "font/woff2"],
      ["/fonts/instrument-serif-latin-italic.woff2", "font/woff2"],
      ["/fonts/noto-serif-sc-119-600.woff2", "font/woff2"],
      ["/agents/claude.svg", "image/svg+xml"],
      ["/agents/zed.svg", "image/svg+xml"],
    ]) {
      const response = await request(path, { method: "HEAD" });
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type")).toBe(type);
    }
    const entry = index.match(/<script[^>]+src="(\/assets\/[^"\s]+\.js)"/)?.[1];
    expect(entry).toBeDefined();
    const asset = await request(entry!);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(await asset.text()).toBe(await readFile(join(desktop, "dist", entry!), "utf8"));

    const events: DaemonEvent[] = [];
    // Node's WebSocket client accepts headers, so the upgrade uses only the Studio cookie, not a control token.
    socket = new WebSocket(wsOrigin + "/ws", { headers: { Cookie: cookie, Origin: origin } });
    socket.addEventListener("message", message => { events.push(JSON.parse(String(message.data))); });
    await once(socket, "open", { signal: AbortSignal.timeout(4_000) });
    const studio = async (path: string, method = "GET", body?: unknown) => {
      const response = await request(path, {
        method, headers: { Cookie: cookie, Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(response.status, `${method} ${path}`).toBe(200);
      return response.json();
    };
    const waitFor = (event: Partial<DaemonEvent>) => expect.poll(() => events, { timeout: 3_000 })
      .toContainEqual(expect.objectContaining(event));

    expect(await studio("/api/packages")).toEqual([]);
    const spec = join(root, "openapi.json");
    await writeFile(spec, JSON.stringify({ openapi: "3.1.0", info: { title: "Studio Fixture", version: "1.0.0" },
      servers: [{ url: "https://example.invalid" }], paths: { "/items": { get: { operationId: "listItems",
        responses: { 200: { description: "Success" } } } } } }));
    const packageId = "studio-fixture";
    const pkg = await studio("/api/ingest", "POST", { kind: "openapi", fileOrUrl: spec, id: packageId, register: true });
    expect(pkg).toMatchObject({ id: packageId, sourceType: "openapi", capabilities: [{ id: "listItems" }] });
    await waitFor({ type: "package:updated", action: "registered", packageId });

    const patched = await studio(`/api/packages/${packageId}/protocols`, "PATCH", { mcp: false, acp: false });
    expect(patched).toMatchObject({ id: packageId, exposedProtocols: { cli: true, mcp: false, acp: false } });
    await waitFor({ type: "package:updated", action: "updated", packageId });
    expect(await studio("/api/packages")).toEqual([patched]);

    const appPath = join(root, "electron-fixture");
    await mkdir(appPath);
    await writeFile(join(appPath, "preload.js"), "contextBridge.exposeInMainWorld('fixture', { read: () => 'ok' });\n");
    const id = randomUUID();
    const draft = await studio("/api/deconstruct", "POST", { appPath, requestId: id });
    expect(draft).toMatchObject({ draftPackage: { id: "electron-fixture", capabilities: [{ id: "inspect-fixture" }] } });
    await waitFor({ type: "deconstruct:progress", id, stage: "completed" });
    const progress = events.filter(event => event.type === "deconstruct:progress").filter(event => event.id === id);
    expect(progress[0]).toMatchObject({ stage: "started", appPath });
    expect(progress.filter(event => event.stage === "probe" && event.status === "running")).toMatchObject(
      ["L1-SYSTEM", "L2-ELECTRON", "L3-UI-AX", "L4-BINARY"].map(layer => ({ layer })),
    );
    expect(progress).toContainEqual(expect.objectContaining({ layer: "L2-ELECTRON", status: "ok", summary: expect.objectContaining({ count: 1 }) }));
    expect(progress.at(-1)).toMatchObject({ stage: "completed" });
  } finally {
    try {
      const disconnected = socket && socket.readyState !== WebSocket.CLOSED
        ? once(socket, "close", { signal: AbortSignal.timeout(4_000) }) : undefined;
      await Promise.all([daemon.close(), disconnected]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  await expect(fetch(daemon.studioUrl!, { signal: AbortSignal.timeout(4_000) })).rejects.toMatchObject({
    cause: { code: "ECONNREFUSED" },
  });
}, 15_000);
