import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageDirs = readdirSync(join(rootDir, "packages"), { withFileTypes: true })
  .filter(entry => entry.isDirectory() && existsSync(join(rootDir, "packages", entry.name, "package.json")))
  .map(entry => `./packages/${entry.name}`)
  .sort();
packageDirs.push("./apps/cli");

const args = ["-r", ...packageDirs.flatMap(dir => ["--filter", dir]), "run", "build"];
if (process.platform === "win32") {
  execFileSync("pnpm.cmd", args, { cwd: rootDir, stdio: "inherit", shell: true });
} else {
  execFileSync("pnpm", args, { cwd: rootDir, stdio: "inherit" });
}
