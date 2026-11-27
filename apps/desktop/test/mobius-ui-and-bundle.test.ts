import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { EverythingConnectDaemon } from "@everything-connect/daemon";
import { expect, it } from "vitest";

const exec = promisify(execFile);
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const desktop = join(workspace, "apps/desktop");
const appName = "EverythingConnect.app";
const releaseApp = join(workspace, "release", appName);
const installer = join(desktop, "scripts/install-macos-app.mjs");

async function withTempDirectory(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "ec-mobius-"));
  try { await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

it("serves the Mobius Studio assets with their expected MIME types and origin policy", async () => withTempDirectory(async root => {
  const daemon = new EverythingConnectDaemon({ stateDir: root, workspaceDir: workspace, port: 0 });
  try {
    await daemon.start();
    expect(daemon.studioUrl).toBeDefined();
    for (const [asset, mime] of [
      ["theme-boot.js", "text/javascript; charset=utf-8"],
      ["fonts/geist-latin.woff2", "font/woff2"],
      ["agents/antigravity.svg", "image/svg+xml"],
      ["mark.svg", "image/svg+xml"],
    ]) {
      const response = await fetch(new URL(asset, daemon.studioUrl!), { signal: AbortSignal.timeout(4_000) });
      expect(response.status, asset).toBe(200);
      expect(response.headers.get("content-type"), asset).toBe(mime);
      expect(response.headers.get("content-security-policy")?.split(/;\s*/), asset).toContain("default-src 'self'");
      expect(Buffer.from(await response.arrayBuffer()), asset).toEqual(await readFile(join(desktop, "public", asset)));
    }
  } finally { await daemon.close(); }
}), 15_000);

it.skipIf(process.platform !== "darwin")("packages the custom macOS app icon and Studio assets", async () => {
  const contents = join(releaseApp, "Contents");
  const resources = join(contents, "Resources");
  const { stdout } = await exec("/usr/bin/plutil", ["-extract", "CFBundleIconFile", "raw", "-n", "-o", "-", join(contents, "Info.plist")]);
  expect(stdout).toBe("EverythingConnect");
  const icns = await readFile(join(resources, "EverythingConnect.icns"));
  expect(icns.subarray(0, 4).toString("ascii")).toBe("icns");
  expect(icns.length).toBeGreaterThan(10_240);
  expect(icns.readUInt32BE(4)).toBe(icns.length);
  expect(await readdir(resources)).not.toContain("electron.icns");
  for (const asset of ["fonts/geist-latin.woff2", "agents/claude.svg"]) {
    expect(await readFile(join(resources, "app/dist", asset))).toEqual(await readFile(join(desktop, "public", asset)));
  }
});

it.skipIf(process.platform !== "darwin")("installs and replaces only its own signed bundle in an isolated Applications directory", async () => withTempDirectory(async root => {
  const applications = join(root, "Applications");
  const destination = join(applications, appName);
  const env = { ...process.env, EC_INSTALL_APPLICATIONS_DIR: applications };
  // An install copies the full Electron bundle and verifies its signature on both sides of the copy.
  const installTimeout = 60_000;
  const install = (...args: string[]) => exec(process.execPath, [installer, "--skip-bundle", ...args], { env, timeout: installTimeout });
  const verify = () => exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", destination], { timeout: 15_000 });

  await install();
  await verify();
  expect(await readdir(applications)).toEqual([appName]);

  const beforeInterrupt = await stat(destination), hook = join(root, "cancel-copy.mjs"), closed = join(root, "copy-closed");
  await writeFile(hook, `
    import processes from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const spawn = processes.spawn;
    processes.spawn = (file, ...args) => {
      const child = spawn(file, ...args);
      if (file === "/usr/bin/ditto") {
        child.once("close", () => writeFileSync(process.env.EC_TEST_COPY_CLOSED, "closed"));
        child.once("spawn", () => process.kill(process.pid, "SIGTERM"));
      }
      return child;
    };
    syncBuiltinESMExports();
  `);
  await expect(exec(process.execPath, ["--import", hook, installer, "--skip-bundle"], {
    env: { ...env, EC_TEST_COPY_CLOSED: closed }, timeout: installTimeout,
  })).rejects.toMatchObject({ code: 143 });
  expect(await readFile(closed, "utf8")).toBe("closed");
  expect((await stat(destination)).ino).toBe(beforeInterrupt.ino);
  expect(await readdir(applications)).toEqual([appName]);

  await utimes(destination, 1, 1);
  await install();
  await verify();
  expect((await stat(destination)).mtimeMs).toBeGreaterThan(1_000);
  expect(await readdir(applications)).toEqual([appName]);

  const foreignDir = join(root, "Foreign");
  const foreignApp = join(foreignDir, appName);
  const contents = join(foreignApp, "Contents");
  const plist = join(contents, "Info.plist");
  await mkdir(contents, { recursive: true });
  await exec("/usr/bin/plutil", ["-create", "xml1", plist]);
  await exec("/usr/bin/plutil", ["-insert", "CFBundleIdentifier", "-string", "io.example.foreign", plist]);
  const original = await readFile(plist);
  const refusal = { stderr: expect.stringContaining("Refusing to replace") };
  await expect(install("--dir", foreignDir)).rejects.toMatchObject(refusal);
  expect(await readFile(plist)).toEqual(original);
  expect(await readdir(foreignDir)).toEqual([appName]);

  const linkedDir = join(root, "Linked");
  const link = join(linkedDir, appName);
  await mkdir(linkedDir);
  await symlink(destination, link, "dir");
  await expect(install("--dir", linkedDir)).rejects.toMatchObject(refusal);
  expect(await readlink(link)).toBe(destination);
  expect(await readdir(linkedDir)).toEqual([appName]);
  await verify();
}), 180_000);
