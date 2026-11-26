import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "../dist/index.js";

const revision = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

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
