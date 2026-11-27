import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { withMacBundleStage } from "../scripts/macos-bundle-publication.mjs";

const exec = promisify(execFile);
const publication = new URL("../scripts/macos-bundle-publication.mjs", import.meta.url).href;
const name = "EverythingConnect.app", prefix = ".EverythingConnect.install-";
const plist = '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>io.everythingconnect.desktop</string></dict></plist>';
async function app(path, version) {
  await mkdir(join(path, "Contents"), { recursive: true });
  await writeFile(join(path, "Contents/Info.plist"), plist);
  await writeFile(join(path, "version"), version);
}
async function fixture(ctx) {
  const root = await mkdtemp(join(tmpdir(), "ec-bundle-exchange-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const apps = join(root, "Applications"), destination = join(apps, name);
  await app(destination, "old");
  return { root, apps, destination };
}

describe.skipIf(process.platform !== "darwin")("macOS directory publication", () => {
  it.for(["before", "after"])("keeps a complete app visible when the publisher dies %s the commit", async (cut, ctx) => {
    const { root, apps, destination } = await fixture(ctx), hook = join(root, "cut.mjs");
    const original = (await stat(destination, { bigint: true })).ino;
    await writeFile(hook, `
      import cp from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import { promisify } from "node:util";
      const original = cp.execFile, run = original[promisify.custom];
      cp.execFile = (...args) => original(...args);
      cp.execFile[promisify.custom] = async (command, args, ...rest) => {
        if (args[0] === "--publish-app" && process.env.EC_TEST_CUT === "before") process.kill(process.pid, "SIGKILL");
        const result = await run(command, args, ...rest);
        if (args[0] === "--publish-app" && process.env.EC_TEST_CUT === "after") process.kill(process.pid, "SIGKILL");
        return result;
      };
      syncBuiltinESMExports();
    `);
    await expect(exec(process.execPath, ["--import", hook, "--input-type=module", "-e", `
      import { cp, writeFile } from "node:fs/promises";
      import { join } from "node:path";
      const [lib, dest, prefix] = process.argv.slice(1);
      const { withMacBundleStage } = await import(lib);
      await withMacBundleStage(dest, prefix, async candidate => {
        await cp(dest, candidate, { recursive: true });
        await writeFile(join(candidate, "version"), "new");
      });
    `, publication, destination, prefix], { env: { ...process.env, EC_TEST_CUT: cut } })).rejects.toMatchObject({ signal: "SIGKILL" });
    expect(await readFile(join(destination, "version"), "utf8")).toBe(cut === "before" ? "old" : "new");
    expect((await stat(destination, { bigint: true })).ino === original).toBe(cut === "before");
    const stages = (await readdir(apps)).filter(item => item.startsWith(prefix));
    expect(stages).toHaveLength(1);
    expect(await readFile(join(apps, stages[0], name, "version"), "utf8")).toBe(cut === "before" ? "new" : "old");
  });

  it("preserves a different app generation installed during preparation", async ctx => {
    const { root, apps, destination } = await fixture(ctx);
    const work = withMacBundleStage(destination, prefix, async candidate => {
      await app(candidate, "mine");
      await rename(destination, join(root, "saved"));
      await app(destination, "new arrival");
    });
    await expect(work).rejects.toThrow("changed during preparation");
    expect(await readFile(join(destination, "version"), "utf8")).toBe("new arrival");
    expect(await readdir(apps)).toEqual([name]);
  });

  it("preserves nested edits to the original directory during preparation", async ctx => {
    const { apps, destination } = await fixture(ctx);
    const work = withMacBundleStage(destination, prefix, async candidate => {
      await app(candidate, "new");
      await writeFile(join(destination, "Contents/user-note"), "edited during the build");
    });
    await expect(work).rejects.toThrow("changed during preparation");
    expect(await readFile(join(destination, "Contents/user-note"), "utf8")).toBe("edited during the build");
    expect(await readdir(apps)).toEqual([name]);
  });

  it("restores the original inode and its edit if the old bundle changes at the commit boundary", async ctx => {
    const { root, apps, destination } = await fixture(ctx);
    const ino = (await stat(destination, { bigint: true })).ino, hook = join(root, "edit.mjs");
    await writeFile(hook, `
      import cp from "node:child_process";
      import { writeFile } from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      import { promisify } from "node:util";
      const base = cp.execFile, run = base[promisify.custom];
      let changed = false;
      cp.execFile = (...args) => base(...args);
      cp.execFile[promisify.custom] = async (file, args, ...rest) => {
        if (args[0] === "--publish-app" && !changed) {
          changed = true; await writeFile(process.env.EC_TEST_NOTE, "mine");
        }
        return run(file, args, ...rest);
      };
      syncBuiltinESMExports();
    `);
    const note = join(destination, "Contents/user-note");
    await expect(exec(process.execPath, ["--import", hook, "--input-type=module", "-e", `
      import { cp } from "node:fs/promises";
      const [module, dest, prefix] = process.argv.slice(1);
      const { withMacBundleStage } = await import(module);
      await withMacBundleStage(dest, prefix, candidate => cp(dest, candidate, { recursive: true }));
    `, publication, destination, prefix], { env: { ...process.env, EC_TEST_NOTE: note } })).rejects.toMatchObject({
      stderr: expect.stringContaining("original directory was restored"),
    });
    expect((await stat(destination, { bigint: true })).ino).toBe(ino);
    expect(await readFile(note, "utf8")).toBe("mine");
    expect(await readdir(apps)).toEqual([name]);
  });

  it("allows one writer to replace an observed generation across competing commits", async ctx => {
    const { apps, destination } = await fixture(ctx);
    let prepared = 0, release;
    const bothReady = new Promise(resolve => { release = resolve; });
    const writers = ["one", "two"].map(version => withMacBundleStage(destination, prefix, async candidate => {
      await app(candidate, version);
      if (++prepared === 2) release();
      await bothReady;
    }));
    const results = await Promise.allSettled(writers);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(await readFile(join(destination, "version"), "utf8")).toBe(results[0].status === "fulfilled" ? "one" : "two");
    expect(await readdir(apps)).toEqual([name]);
  });
});
