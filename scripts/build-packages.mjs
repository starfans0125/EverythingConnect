import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

if (process.platform === "win32") {
  const comspec = process.env.ComSpec || "cmd.exe";
  execFileSync(comspec, ["/d", "/s", "/c", 'pnpm.cmd -r --filter "./packages/*" --filter "./apps/cli" run build'], {
    cwd: rootDir,
    stdio: "inherit",
  });
} else {
  execFileSync("pnpm", ["-r", "--filter", "./packages/*", "--filter", "./apps/cli", "run", "build"], {
    cwd: rootDir,
    stdio: "inherit",
  });
}
