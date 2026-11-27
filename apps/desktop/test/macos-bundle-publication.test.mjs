import { execFile } from "node:child_process";
import { copyFile, link, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { pruneMacBundleStage, recoverMacBundleStage, withMacBundleStage } from "../scripts/macos-bundle-publication.mjs";
import { listMacBundleStages } from "../scripts/macos-publication-record.mjs";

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

async function cutHook(hook) {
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
}

async function signedApp(path, version, links = false) {
  const contents = join(path, "Contents");
  await mkdir(join(contents, "MacOS"), { recursive: true });
  const metadata = plist.replace("</dict>", "<key>CFBundleExecutable</key><string>Fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>" + version + "</string></dict>");
  await writeFile(join(contents, "Info.plist"), metadata);
  await copyFile("/usr/bin/true", join(contents, "MacOS/Fixture"));
  if (links) {
    const resources = join(contents, "Resources");
    await mkdir(join(resources, "sub"), { recursive: true });
    await writeFile(join(resources, "linked"), "same bytes");
    await link(join(resources, "linked"), join(resources, "sub/deep-alias"));
  }
  await exec("/usr/bin/codesign", ["--force", "--sign", "-", path]);
}

async function installerFixture(ctx) {
  const root = await mkdtemp(join(tmpdir(), "ec-source-install-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "release", name), dest = join(root, "Applications", name), alternate = join(root, "other", name);
  const scripts = join(root, "apps/desktop/scripts"), realScripts = new URL("../scripts/", import.meta.url);
  await mkdir(scripts, { recursive: true });
  for (const file of await readdir(realScripts)) {
    if (file === "install-macos-app.mjs" || file.startsWith("macos-") && file.endsWith(".mjs")) await copyFile(new URL(file, realScripts), join(scripts, file));
  }
  const binary = "ec-publish-directory-darwin-" + process.arch, native = join(root, "packages/codegen/dist/native");
  await mkdir(native, { recursive: true });
  await copyFile(new URL("../../../packages/codegen/dist/native/" + binary, import.meta.url), join(native, binary));
  await signedApp(source, "1"); await signedApp(alternate, "2"); await signedApp(dest, "0");
  return { root, dest, source, alternate, installer: join(scripts, "install-macos-app.mjs") };
}

async function signedStage(ctx, cut = "before") {
  const root = await mkdtemp(join(tmpdir(), "ec-signed-recovery-"));
  ctx.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const apps = join(root, "Applications"), dest = join(apps, name), source = join(root, "release", name);
  await signedApp(dest, "1", true); await signedApp(source, "2");
  const original = (await stat(dest, { bigint: true })).ino, hook = join(root, "cut.mjs");
  await cutHook(hook);
  await expect(exec(process.execPath, ["--import", hook, "--input-type=module", "-e", `
    import { cp } from "node:fs/promises";
    const [lib, dest, prefix, src] = process.argv.slice(1);
    const { withMacBundleStage } = await import(lib);
    await withMacBundleStage(dest, prefix, candidate => cp(src, candidate, { recursive: true }));
  `, publication, dest, prefix, source], { env: { ...process.env, EC_TEST_CUT: cut } })).rejects.toMatchObject({ signal: "SIGKILL" });
  const [{ name: stage }] = (await listMacBundleStages(dest, prefix)).stages;
  return { root, apps, dest, stage, original };
}

describe.skipIf(process.platform !== "darwin")("macOS directory publication", () => {
  it("restores an explicitly selected signed legacy backup only into an unoccupied app path", async ctx => {
    const { root, dest, alternate, installer } = await installerFixture(ctx);
    const directory = join(root, "Applications"), legacy = join(directory, prefix + "Old123"), backup = join(legacy, "previous.app");
    await mkdir(legacy, { mode: 0o700 }); await rename(dest, backup); await writeFile(join(legacy, "note"), "mine");
    const original = (await stat(backup, { bigint: true })).ino;
    const restore = dir => exec(process.execPath, [installer, "--restore-copy", backup, "--dir", dir]);
    expect((await listMacBundleStages(dest, prefix)).stages).toMatchObject([{ state: "unverified" }]);
    await restore(directory); await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", dest]);
    expect((await stat(dest, { bigint: true })).ino).not.toBe(original); expect((await stat(backup, { bigint: true })).ino).toBe(original);
    await expect(restore(directory)).rejects.toMatchObject({ stderr: expect.stringContaining("already occupied") });
    const arriving = join(root, "arriving"), target = join(arriving, name), hook = join(root, "arrival.mjs");
    const actual = (await stat(alternate, { bigint: true })).ino;
    await writeFile(hook, `
      import cp from "node:child_process"; import { renameSync } from "node:fs"; import { promisify } from "node:util";
      import { syncBuiltinESMExports } from "node:module";
      const base = cp.execFile, run = base[promisify.custom]; cp.execFile = (...args) => base(...args);
      cp.execFile[promisify.custom] = (file, args, ...rest) => {
        if (args[0] === "--publish-app") renameSync(process.env.EC_TEST_ARRIVAL, process.env.EC_TEST_TARGET);
        return run(file, args, ...rest);
      }; syncBuiltinESMExports();
    `);
    await expect(exec(process.execPath, ["--import", hook, installer, "--restore-copy", backup, "--dir", arriving], {
      env: { ...process.env, EC_TEST_ARRIVAL: alternate, EC_TEST_TARGET: target },
    })).rejects.toMatchObject({ stderr: expect.stringContaining("changed before publication") });
    expect((await stat(target, { bigint: true })).ino).toBe(actual);
    const metadata = join(backup, "Contents/Info.plist");
    await writeFile(metadata, (await readFile(metadata, "utf8")) + "\n");
    const absent = join(root, "missing");
    await expect(restore(absent)).rejects.toMatchObject({ code: 1 });
    await expect(stat(absent)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(legacy, "note"), "utf8")).toBe("mine");
  });

  it("rejects nested install destinations before creating them and verifies a source already in place", async ctx => {
    const { root, source, installer } = await installerFixture(ctx), alias = join(root, "alias");
    await symlink(join(source, "Contents"), alias, "dir");
    for (const directory of [join(source, "Contents/new/output"), join(alias, "elsewhere/output")]) {
      await expect(exec(process.execPath, [installer, "--dir", directory])).rejects.toMatchObject({ stderr: expect.stringContaining("overlaps the source app") });
      await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    }
    const before = (await stat(source, { bigint: true })).ino;
    const { stdout } = await exec(process.execPath, [installer, "--skip-bundle", "--dir", join(root, "release")]);
    expect(stdout).toContain("Verified existing app at ");
    expect((await stat(source, { bigint: true })).ino).toBe(before);
    expect(await readdir(join(root, "release"))).toEqual([name]);
    await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", source]);
  });

  it.for(["advance", "swap-back"])("rejects a signed release change during the actual installation copy (%s)", async (mode, ctx) => {
    const { root, dest, source, alternate, installer } = await installerFixture(ctx);
    const original = (await stat(dest, { bigint: true })).ino, hook = join(root, "change-source.mjs");
    await writeFile(hook, `
      import cp from "node:child_process";
      import { renameSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const spawn = cp.spawn;
      cp.spawn = (file, args, ...rest) => {
        if (file !== "/usr/bin/ditto") return spawn(file, args, ...rest);
        const source = args[0], other = process.env.EC_TEST_OTHER, saved = source + ".saved";
        renameSync(source, saved); renameSync(other, source);
        const child = spawn(file, args, ...rest);
        if (process.env.EC_TEST_CHANGE === "swap-back") child.once("close", () => { renameSync(source, other); renameSync(saved, source); });
        return child;
      };
      syncBuiltinESMExports();
    `);
    const directory = join(root, "Applications");
    await expect(exec(process.execPath, ["--import", hook, installer, "--dir", directory, "--skip-bundle"], {
      env: { ...process.env, EC_TEST_OTHER: alternate, EC_TEST_CHANGE: mode },
    })).rejects.toMatchObject({ stderr: expect.stringContaining("Source app changed during installation") });
    expect((await stat(dest, { bigint: true })).ino).toBe(original); expect(await readdir(directory)).toEqual([name]);
    await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", source]);
  });
  it.for(["before", "after"])("keeps a complete app visible when the publisher dies %s the commit", async (cut, ctx) => {
    const { root, apps, destination } = await fixture(ctx), hook = join(root, "cut.mjs");
    const original = (await stat(destination, { bigint: true })).ino;
    await cutHook(hook);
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
    const describe = () => listMacBundleStages(destination, prefix);
    const stage = join(apps, stages[0]), lease = join(stage, ".ec-app-lock");
    const files = await readdir(stage), leaseTime = (await stat(lease, { bigint: true })).mtimeNs;
    expect((await describe()).stages).toEqual([{ name: stages[0], state: cut === "before" ? "ready" : "published", preparedAt: expect.any(String) }]);
    expect(await readdir(stage)).toEqual(files);
    expect((await stat(lease, { bigint: true })).mtimeNs).toBe(leaseTime);
    await writeFile(join(apps, stages[0], "note"), "keep this");
    expect((await describe()).stages[0]).toMatchObject({ state: "changed" });
    expect(await readFile(join(apps, stages[0], "note"), "utf8")).toBe("keep this");
  });

  it("distinguishes a live reservation from an unrecorded older stage and leaves an absent target directory absent", async ctx => {
    const { root, apps, destination } = await fixture(ctx);
    const absent = join(root, "absent");
    expect((await listMacBundleStages(join(absent, name), prefix)).stages).toEqual([]);
    await expect(stat(absent)).rejects.toMatchObject({ code: "ENOENT" });
    const legacy = prefix + "Old123";
    await mkdir(join(apps, legacy), { mode: 0o700 });
    await writeFile(join(apps, legacy, "note"), "untouched");
    await withMacBundleStage(destination, prefix, async candidate => {
      const { stages } = await listMacBundleStages(destination, prefix);
      expect(stages.map(item => item.state).sort()).toEqual(["active", "unverified"]);
      await app(candidate, "current");
    });
    expect((await listMacBundleStages(destination, prefix)).stages).toMatchObject([{ name: legacy, state: "unverified" }]);
    expect(await readFile(join(apps, legacy, "note"), "utf8")).toBe("untouched");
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

  it("resumes and reverses the same signed generations, and rejects a modified retained app", async ctx => {
    const { apps, dest, stage, original } = await signedStage(ctx);
    const recover = restore => recoverMacBundleStage(dest, prefix, stage, restore);
    expect(await recover(false)).toMatchObject({ state: "published", changed: true });
    const installed = (await stat(dest, { bigint: true })).ino;
    expect(installed).not.toBe(original);
    expect(await recover(false)).toMatchObject({ state: "published", changed: false });
    expect(await recover(true)).toMatchObject({ state: "ready", changed: true });
    expect((await stat(dest, { bigint: true })).ino).toBe(original);
    expect(await recover(true)).toMatchObject({ state: "ready", changed: false });
    const edited = join(apps, stage, name, "Contents/note");
    await writeFile(edited, "preserve me");
    await expect(recover(false)).rejects.toThrow("changed stage");
    expect(await readFile(edited, "utf8")).toBe("preserve me");
    expect((await stat(dest, { bigint: true })).ino).toBe(original);
    await expect(recoverMacBundleStage(dest, prefix, "../" + stage, false)).rejects.toThrow("stage name");
  });

  it("resumes pruning after a hard link and again during final cleanup, preserving late arrivals", async ctx => {
    const { root, apps, dest, stage } = await signedStage(ctx, "after"), visible = (await stat(dest, { bigint: true })).ino;
    const hook = join(root, "cut-retirement.mjs"), staged = join(apps, stage, name);
    await writeFile(hook, `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const remove = fs.unlink;
      fs.unlink = async path => {
        await remove(path);
        if (process.env.EC_TEST_PRUNE === "entries" ? path.endsWith("/sub/deep-alias") :
            path.includes(".done-") && path.endsWith("/.ec-app-publication.json")) process.kill(process.pid, "SIGKILL");
      };
      syncBuiltinESMExports();
    `);
    const interrupt = phase => expect(exec(process.execPath, ["--import", hook, "--input-type=module", "-e", `
      const [lib, dest, prefix, stage] = process.argv.slice(1);
      await (await import(lib)).pruneMacBundleStage(dest, prefix, stage);
    `, publication, dest, prefix, stage], { env: { ...process.env, EC_TEST_PRUNE: phase } })).rejects.toMatchObject({ signal: "SIGKILL" });
    await interrupt("entries");
    expect(await readFile(join(staged, "Contents/Resources/linked"), "utf8")).toBe("same bytes");
    expect((await listMacBundleStages(dest, prefix)).stages).toMatchObject([{ state: "pruning", from: "published" }]);
    await expect(recoverMacBundleStage(dest, prefix, stage, true)).rejects.toThrow("retirement has started");
    const note = join(staged, "my-note");
    await writeFile(note, "new file");
    await expect(pruneMacBundleStage(dest, prefix, stage)).rejects.toThrow("changed stage");
    expect(await readFile(note, "utf8")).toBe("new file"); await unlink(note);
    await interrupt("metadata");
    expect((await listMacBundleStages(dest, prefix)).stages).toMatchObject([{ state: "finishing" }]);
    expect(await pruneMacBundleStage(dest, prefix, stage)).toMatchObject({ state: "pruned", changed: true });
    expect(await pruneMacBundleStage(dest, prefix, stage)).toMatchObject({ state: "absent", changed: false });
    expect((await stat(dest, { bigint: true })).ino).toBe(visible);
    expect(await readdir(apps)).toEqual([name]);
    await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", dest]);
  });

  it("completes an interrupted inventory write only from its exact recorded prefix", async ctx => {
    const { root, apps, dest, stage } = await signedStage(ctx, "after"), hook = join(root, "cut-plan.mjs");
    await writeFile(hook, `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const open = fs.open;
      fs.open = async (path, ...args) => {
        const file = await open(path, ...args);
        if (args[0] === "wx" && path.includes("/.ec-app-prune-")) {
          const write = file.writeFile.bind(file);
          file.writeFile = async bytes => { await write(bytes.subarray(0, 37)); process.kill(process.pid, "SIGKILL"); };
        }
        return file;
      };
      syncBuiltinESMExports();
    `);
    await expect(exec(process.execPath, ["--import", hook, "--input-type=module", "-e", `
      const [lib, dest, prefix, stage] = process.argv.slice(1);
      await (await import(lib)).pruneMacBundleStage(dest, prefix, stage);
    `, publication, dest, prefix, stage])).rejects.toMatchObject({ signal: "SIGKILL" });
    const path = join(apps, stage), file = join(path, (await readdir(path)).find(name => name.startsWith(".ec-app-prune-")));
    const bytes = await readFile(file); expect(bytes.length).toBe(37);
    expect((await listMacBundleStages(dest, prefix)).stages[0].state).toBe("pruning");
    await writeFile(file, "my note");
    await expect(pruneMacBundleStage(dest, prefix, stage)).rejects.toThrow("changed stage");
    expect(await readFile(file, "utf8")).toBe("my note");
    await writeFile(file, bytes);
    expect(await pruneMacBundleStage(dest, prefix, stage)).toMatchObject({ state: "pruned" });
    expect(await readdir(apps)).toEqual([name]);
  });

  it("keeps the backup if the visible app is replaced while verifying a resumed retirement", async ctx => {
    const { root, apps, dest, stage } = await signedStage(ctx, "after");
    const hook = join(root, "prune-boundary.mjs");
    await writeFile(hook, `
      import fs from "node:fs/promises";
      import cp from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import { promisify } from "node:util";
      const unlink = fs.unlink, base = cp.execFile, run = base[promisify.custom];
      fs.unlink = path => {
        if (process.env.EC_TEST_CUT === "stop") process.kill(process.pid, "SIGKILL");
        return unlink(path);
      };
      cp.execFile = (...args) => base(...args);
      cp.execFile[promisify.custom] = async (file, args, ...rest) => {
        const result = await run(file, args, ...rest);
        if (process.env.EC_TEST_CUT === "replace" && file === "/usr/bin/codesign") {
          const dest = args.at(-1); await fs.rename(dest, dest + ".saved"); await fs.rename(process.env.EC_TEST_SOURCE, dest);
        }
        return result;
      };
      syncBuiltinESMExports();
    `);
    const prune = cut => exec(process.execPath, ["--import", hook, "--input-type=module", "-e", `
      const [lib, dest, prefix, stage] = process.argv.slice(1);
      await (await import(lib)).pruneMacBundleStage(dest, prefix, stage);
    `, publication, dest, prefix, stage], { env: { ...process.env, EC_TEST_CUT: cut, EC_TEST_SOURCE: join(root, "release", name) } });
    await expect(prune("stop")).rejects.toMatchObject({ signal: "SIGKILL" });
    expect((await listMacBundleStages(dest, prefix)).stages[0].state).toBe("pruning");
    await expect(prune("replace")).rejects.toMatchObject({ stderr: expect.stringContaining("Visible app changed") });
    expect(await readFile(join(apps, stage, name, "Contents/Resources/linked"), "utf8")).toBe("same bytes");
  });
});
