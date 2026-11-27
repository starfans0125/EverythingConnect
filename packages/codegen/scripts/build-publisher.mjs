import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (["darwin", "linux", "win32"].includes(process.platform)) {
  const windows = process.platform === "win32";
  const dir = process.argv[2] ?? fileURLToPath(new URL("../dist/native/", import.meta.url));
  const source = fileURLToPath(new URL("../native/publish-directory.c", import.meta.url));
  mkdirSync(dir, { recursive: true });
  const binary = join(dir, `ec-publish-directory-${process.platform}-${process.arch}${windows ? ".exe" : ""}`);
  const work = mkdtempSync(join(tmpdir(), "ec-publisher-build-"));
  try {
    const result = spawnSync(windows ? "cl.exe" : "cc", windows
      ? ["/nologo", "/O2", source, "/Fe:" + binary]
      : ["-std=c11", "-O2", "-Wall", "-Wextra", source, "-o", binary], { cwd: work, stdio: "inherit" });
    if (result.error?.code === "ENOENT") {
      process.stdout.write("C compiler unavailable; toolkit publication will use exclusive directory reservation.\n");
    } else if (result.error || result.status !== 0) {
      throw result.error ?? new Error("Could not build the exclusive directory publisher");
    } else if (process.platform === "darwin") {
      const signed = spawnSync("/usr/bin/codesign", ["--force", "--sign", "-", binary], { stdio: "inherit" });
      if (signed.error || signed.status !== 0) throw signed.error ?? new Error("Could not sign the directory publisher");
    }
  } finally { rmSync(work, { recursive: true, force: true }); }
}
