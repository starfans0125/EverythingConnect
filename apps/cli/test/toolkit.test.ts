import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "@everything-connect/daemon";

const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const run = promisify(execFile);
const source = { irVersion: "2.0", id: "toolkit-input", name: "From file", version: "1.0.0", description: "Standalone conversion",
  sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: false },
  capabilities: [{ id: "version", name: "Version", description: "Node version", safetyLevel: "read-only",
    inputSchema: { type: "object" }, binding: { type: "exec", binary: process.execPath, argsTemplate: ["--version"] }, evidence: [] }] };

it.for(["direct", "HTTP"])("exports the raw conversion with --no-save and preserves a same-ID registry entry in %s mode", { timeout: 20_000 }, async (mode, ctx) => {
  const root = await mkdtemp(join(tmpdir(), "ec-toolkit-cli-"));
  const stateDir = join(root, "state");
  const client = new DaemonClient({ stateDir });
  const daemon = mode === "HTTP" ? new EverythingConnectDaemon({ stateDir, port: 0 }) : undefined;
  ctx.onTestFinished(async () => { await client.close(); await daemon?.close(); await rm(root, { recursive: true, force: true }); });
  await daemon?.start();
  const file = join(root, "source.json");
  await writeFile(file, JSON.stringify(source));
  const toolkit = async (target: string, name: string, ...options: string[]) => {
    const { stdout } = await run(process.execPath, [cli, "toolkit", target, "--out", join(root, name), "--target", "cli", "--json", ...options],
      { cwd: root, env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 10_000 });
    return JSON.parse(stdout);
  };
  const detached = await toolkit(file, "absolute path", "--no-save");
  expect(detached).toMatchObject({ packageId: source.id, configFingerprint: detached.integrity.configFingerprint, integrity: { ok: true } });
  expect(await client.listPackages()).toEqual([]);
  await client.register({ ...source, name: "From registry" });
  const unregistered = await toolkit("source.json", "relative", "--no-save");
  const registered = await toolkit(source.id, "by-id");
  const exportedName = async (dir: string) => JSON.parse(await readFile(join(dir, "connect.ir.json"), "utf8")).name;
  expect(await exportedName(unregistered.outDir)).toBe("From file");
  expect(await exportedName(registered.outDir)).toBe("From registry");
  expect((await client.getPackage(source.id))?.name).toBe("From registry");
  await mkdir(join(root, "occupied"));
  await writeFile(join(root, "occupied", "note"), "user file");
  await expect(toolkit(file, "occupied")).rejects.toMatchObject({ stderr: expect.stringContaining("empty") });
  expect((await client.getPackage(source.id))?.name).toBe("From registry");
  expect(await readFile(join(root, "occupied", "note"), "utf8")).toBe("user file");
  await expect(client.convert({ target: file, cwd: root, register: true, replace: false, exportOutDir: join(root, "conflict") }))
    .rejects.toMatchObject({ status: 409, message: expect.stringContaining("Package registration failed") });
  expect(JSON.parse((await run(process.execPath, [cli, "check-package", join(root, "conflict"), "--json"])).stdout).ok).toBe(true);
  await toolkit(file, "saved");
  expect((await client.getPackage(source.id))?.name).toBe("From file");
});
