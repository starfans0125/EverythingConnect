import { createRequire } from "node:module";
import { lstat, mkdir, readFile, readdir, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { validateConnectPackage, validatePackageCatalog, serializeConnectPackage, type ConnectPackage } from "@everything-connect/ir";
import { exportSkillMarkdown } from "@everything-connect/transpilers";

export type ExportTarget = "cli" | "mcp" | "acp" | "openapi" | "all";
export interface StandaloneExportOptions { outDir: string; target: ExportTarget; bundlePackages?: readonly ConnectPackage[] }
export interface StandaloneExport { outDir: string; files: string[] }
type Protocol = Exclude<ExportTarget, "all">;
const protocols = ["cli", "mcp", "acp", "openapi"] as const;

async function versionOf(from: string, name: string, specifier = name): Promise<string> {
  const local = createRequire(from);
  let dir = dirname(local.resolve(specifier));
  for (;;) {
    try {
      const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
      if (manifest.name === name && typeof manifest.version === "string") return manifest.version;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error("Unable to identify runtime dependency " + name);
    dir = parent;
  }
}
async function runtimeDependencies(): Promise<Record<string, string>> {
  const ir = import.meta.resolve("@everything-connect/ir");
  const drivers = import.meta.resolve("@everything-connect/drivers");
  const specs = [
    [ir, "ajv"], [ir, "ajv-formats"], [ir, "yaml"], [ir, "zod"],
    [drivers, "ws"], [drivers, "@agentclientprotocol/sdk"],
    [drivers, "@modelcontextprotocol/sdk", "@modelcontextprotocol/sdk/client/index.js"],
  ] as const;
  return Object.fromEntries(await Promise.all(specs.map(async ([from, name, spec]) => [name, await versionOf(from, name, spec)])));
}
function packageName(id: string): string {
  return ("ec-" + id.toLowerCase()).replace(/[_.]+/g, "-").replace(/-+/g, "-").slice(0, 100).replace(/-$/, "");
}
function usesSqlite(pkg: ConnectPackage): boolean {
  return pkg.capabilities.some(cap => cap.binding.type === "sqlite");
}
function bundledDependencies(pkg: ConnectPackage, available: readonly ConnectPackage[]): ConnectPackage[] {
  const byId = new Map<string, ConnectPackage>();
  for (const candidate of available) {
    if (candidate.id === pkg.id) continue;
    if (byId.has(candidate.id)) throw new Error("Duplicate package ID in bundlePackages: " + candidate.id);
    byId.set(candidate.id, candidate);
  }
  const included = new Set([pkg.id]);
  const catalog = [pkg];
  for (let index = 0; index < catalog.length; index++) {
    const current = catalog[index];
    for (const cap of current.capabilities) if (cap.binding.type === "pipeline") {
      for (const step of cap.binding.steps) {
        const id = step.packageId ?? current.id;
        if (included.has(id)) continue;
        const target = byId.get(id);
        if (!target) throw new Error("Missing pipeline package in bundlePackages: " + id + " (required by " + current.id + ":" + cap.id + ")");
        included.add(id);
        catalog.push(validateConnectPackage(target));
      }
    }
  }
  validatePackageCatalog(catalog);
  return catalog.slice(1);
}
function readme(pkg: ConnectPackage, selected: readonly Protocol[], sqlite: boolean, bundled: boolean): string {
  return [
    "# " + pkg.name.replace(/[\r\n]+/g, " "), "", pkg.description, "",
    "Requires Node.js " + (sqlite ? "24.10+ (built-in SQLite)" : "22+") + " and the target software referenced by \x60connect.ir.json\x60" +
      (bundled ? " and \x60bundled-packages.json\x60." : "."),
    "Install pinned runtime dependencies with \x60npm install --omit=dev\x60. No EverythingConnect workspace or daemon is required.",
    "",
    ...(selected.includes("cli") ? ["- CLI: \x60node bin/cli.mjs --help\x60. Use \x60--dry-run\x60 to preview without driver side effects."] : []),
    ...(selected.includes("mcp") ? ["- MCP (stdio): configure \x60node src/mcp-server.mjs\x60 in your MCP host."] : []),
    ...(selected.includes("acp") ? ["- ACP (stdio): configure \x60node src/acp-agent.mjs\x60 as a deterministic agent. Destructive commands require approval."] : []),
    ...(selected.includes("openapi") ? ["- OpenAPI (loopback HTTP): run \x60npm run openapi\x60. Set \x60EC_OPENAPI_TOKEN\x60 to require bearer authentication; discover operations at the printed spec URL."] : []),
    "",
    "The bundled runtime does not include external target binaries, custom hook modules, native plugins, or an AX probe.",
    "Set \x60EC_AX_PROBE_PATH\x60 for macOS AX bindings, and use trusted local bindings and callers only.",
    "Review the IR before sharing: it may contain local paths or configured environment values.",
    "",
  ].join("\n");
}
function launcher(fn: string, mode: "cli" | "stdio" | "http" = "stdio"): string {
  const cli = mode === "cli";
  return [
    "#!/usr/bin/env node",
    "import { " + fn + " } from '" + (cli ? "../src/runtime.mjs" : "./runtime.mjs") + "';",
    "try {",
    "  " + (cli ? "process.exitCode = " : "") + "await " + fn +
      "(new URL('../connect.ir.json', import.meta.url)" + (mode !== "stdio" ? ", process.argv.slice(2)" : "") + ");",
    "} catch (error) {",
    "  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\\n');",
    "  process.exitCode = 1;",
    "}", "",
  ].join("\n");
}

export async function exportStandalonePackage(value: ConnectPackage, options: StandaloneExportOptions): Promise<StandaloneExport> {
  const pkg = validateConnectPackage(value);
  if (options.target !== "all" && !protocols.includes(options.target)) throw new Error("Unknown standalone export target");
  const selected = protocols.filter(protocol => Boolean(pkg.exposedProtocols[protocol]) &&
    (options.target === "all" || options.target === protocol));
  if (!selected.length) throw new Error("Requested export protocols are disabled in this package");
  if (!options.outDir) throw new Error("Missing export directory");
  const bundled = bundledDependencies(pkg, options.bundlePackages ?? []);
  const sqlite = [pkg, ...bundled].some(usesSqlite);
  const visiblePackage = { ...pkg, exposedProtocols: { cli: selected.includes("cli"), mcp: selected.includes("mcp"), acp: selected.includes("acp"),
    ...(pkg.exposedProtocols.openapi === undefined ? {} : { openapi: selected.includes("openapi") }) } };
  const outDir = resolve(options.outDir);
  const version = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i.test(pkg.version) ? pkg.version : "0.0.0";
  const name = packageName(pkg.id);
  const files = new Map<string, { data: string | Buffer; mode: number }>();
  const add = (path: string, data: string | Buffer, mode = 0o600) => files.set(path, { data, mode });
  add("src/runtime.mjs", await readFile(new URL("./standalone/runtime.mjs", import.meta.url)));
  add("connect.ir.json", serializeConnectPackage(visiblePackage));
  if (bundled.length) add("bundled-packages.json", JSON.stringify(bundled, null, 2) + "\n");
  add("README.md", readme(visiblePackage, selected, sqlite, bundled.length > 0));
  add("SKILL.md", exportSkillMarkdown(visiblePackage));
  if (selected.includes("cli")) add("bin/cli.mjs", launcher("runStandaloneCli", "cli"), 0o700);
  if (selected.includes("mcp")) add("src/mcp-server.mjs", launcher("serveStandaloneMcp"), 0o700);
  if (selected.includes("acp")) add("src/acp-agent.mjs", launcher("serveStandaloneAcp"), 0o700);
  if (selected.includes("openapi")) add("src/openapi-server.mjs", launcher("serveStandaloneOpenApi", "http"), 0o700);
  add("package.json", JSON.stringify({
    name, version, private: true, type: "module", engines: { node: sqlite ? ">=24.10" : ">=22" },
    ...(selected.includes("cli") ? { bin: { [name]: "./bin/cli.mjs" } } : {}),
    scripts: Object.fromEntries(selected.map(protocol => [protocol, "node " +
      ({ cli: "./bin/cli.mjs", mcp: "./src/mcp-server.mjs", acp: "./src/acp-agent.mjs", openapi: "./src/openapi-server.mjs" } as const)[protocol]])),
    dependencies: await runtimeDependencies(),
  }, null, 2) + "\n");

  if (await realpath(dirname(outDir)) !== dirname(outDir)) throw new Error("Symbolic standalone output paths are not allowed");
  const existing = await lstat(outDir).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing && (!existing.isDirectory() || (await readdir(outDir)).length)) {
    throw new Error("Standalone output must be a new or empty directory");
  }
  const createdDirs: string[] = [], createdFiles: string[] = [];
  try {
    if (!existing) { await mkdir(outDir, { mode: 0o700 }); createdDirs.push(outDir); }
    for (const dir of selected.includes("cli") ? ["src", "bin"] : ["src"]) {
      const path = join(outDir, dir);
      await mkdir(path, { mode: 0o700 });
      createdDirs.push(path);
    }
    for (const [file, { data, mode }] of files) {
      const path = join(outDir, file);
      await writeFile(path, data, { flag: "wx", mode });
      createdFiles.push(path);
    }
  } catch (error) {
    await Promise.allSettled(createdFiles.map(file => unlink(file)));
    for (const dir of createdDirs.reverse()) await rmdir(dir).catch(() => undefined);
    throw error;
  }
  return { outDir, files: [...files.keys()] };
}
