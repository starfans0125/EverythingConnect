import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, lstat, mkdir, readFile, readdir, realpath, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveAxProbe, resolveVisionOcr } from "@everything-connect/drivers";
import {
  compileConnectPackage, serializeConnectPackage, validateConnectPackage, validatePackageCatalog,
  type ConnectPackage,
} from "@everything-connect/ir";
import {
  exportAnthropicTools, exportGeminiTools, exportOpenAiTools, exportOpenApiSpec,
  exportSkillMarkdown, exportToolsManualMarkdown,
} from "@everything-connect/transpilers";
import { checkStandaloneIntegrity, type StandaloneIntegrityManifest, type StandaloneIntegrityResult } from "./standalone.js";

export type { StandaloneIntegrityManifest, StandaloneIntegrityResult };
export type ExportTarget = "cli" | "mcp" | "acp" | "openapi" | "all";
export interface StandaloneExportOptions {
  outDir: string;
  target: ExportTarget;
  bundlePackages?: readonly ConnectPackage[];
  bundleNativeProbes?: boolean;
}
export interface StandaloneExport {
  outDir: string;
  files: string[];
  configFingerprint: string;
}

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

function usesOsAx(pkg: ConnectPackage): boolean {
  return pkg.capabilities.some(cap => cap.binding.type === "os-ax");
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
    "Zero-install standalone protocol toolkit requiring Node.js " + (sqlite ? "24.10+ (built-in SQLite)" : "22+") +
      " and the target software referenced by `connect.ir.json`" + (bundled ? " and `bundled-packages.json`." : "."),
    "All JavaScript runtime dependencies are pre-bundled into `src/runtime.mjs` — **no `npm install` or EverythingConnect daemon is required**.",
    "",
    "See [`TOOLS.md`](./TOOLS.md) for the complete AI Agent invocation manual, parameter schemas, and copy-paste examples, and [`SKILL.md`](./SKILL.md) for Agent Skill instructions.",
    "",
    "- Integrity check: `node ./scripts/invoke.mjs --check`" + (selected.includes("cli") ? " or `node ./bin/cli.mjs --check`" : ""),
    "- Shell runner (macOS/Linux): `./scripts/invoke.sh <capabilityId> '<jsonArgs>' [--dry-run]`",
    "- PowerShell / CMD runner (Windows): `powershell -ExecutionPolicy Bypass -File .\\scripts\\invoke.ps1 <capabilityId> '<jsonArgs>' [--dry-run]` or `.\\scripts\\invoke.cmd <capabilityId> \"<jsonArgs>\"`",
    "- Python 3 SDK & CLI: `python3 ./scripts/invoke.py <capabilityId> '<jsonArgs>' [--dry-run]`",
    "- Node ESM SDK & CLI: `node ./scripts/invoke.mjs <capabilityId> '<jsonArgs>' [--dry-run]`",
    ...(selected.includes("cli") ? ["- CLI: `node bin/cli.mjs --help`. Use `--dry-run` to preview without driver side effects."] : []),
    ...(selected.includes("mcp") ? ["- MCP (stdio): configure `node src/mcp-server.mjs` in your MCP host (see `schemas/mcp-config.json`)."] : []),
    ...(selected.includes("acp") ? ["- ACP (stdio): configure `node src/acp-agent.mjs` as a deterministic agent (see `schemas/acp-client.json`). Destructive commands require approval."] : []),
    ...(selected.includes("openapi") ? ["- OpenAPI (loopback HTTP): run `node src/openapi-server.mjs`. Set `EC_OPENAPI_TOKEN` to require bearer authentication; discover operations at `schemas/openapi.json`."] : []),
    "- Function-Calling Schemas: `schemas/tools.openai.json`, `schemas/tools.anthropic.json`, `schemas/tools.gemini.json`.",
    "",
    "Review `connect.ir.json` before sharing: it may contain local paths or configured environment values.",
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

function buildInvokeMjs(): string {
  return [
    "#!/usr/bin/env node",
    "import { realpathSync } from 'node:fs';",
    "import { fileURLToPath } from 'node:url';",
    "import {",
    "  checkStandaloneIntegrity,",
    "  invokeStandaloneCapability,",
    "  listStandaloneCapabilities,",
    "  loadStandalonePackage,",
    "} from '../src/runtime.mjs';",
    "",
    "const irUrl = new URL('../connect.ir.json', import.meta.url);",
    "",
    "export const loadPackage = () => loadStandalonePackage(irUrl);",
    "export const listCapabilities = () => listStandaloneCapabilities(irUrl);",
    "export const checkToolkit = () => checkStandaloneIntegrity(irUrl);",
    "export const invokeCapability = (capabilityId, args = {}, options = {}) =>",
    "  invokeStandaloneCapability(irUrl, capabilityId, args, options);",
    "",
    "const isMain = (() => {",
    "  try {",
    "    return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));",
    "  } catch {",
    "    return false;",
    "  }",
    "})();",
    "",
    "if (isMain) {",
    "  const argv = process.argv.slice(2);",
    "  try {",
    "    if (argv.includes('--check')) {",
    "      const res = await checkToolkit();",
    "      process.stdout.write(JSON.stringify(res, null, 2) + '\\n');",
    "      process.exit(0);",
    "    }",
    "    if (argv.includes('--list') || argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {",
    "      const caps = await listCapabilities();",
    "      process.stdout.write(JSON.stringify({ ok: true, capabilities: caps }, null, 2) + '\\n');",
    "      process.exit(0);",
    "    }",
    "    const dryRun = argv.includes('--dry-run');",
    "    const positional = argv.filter(a => a !== '--dry-run' && a !== '--json');",
    "    const capabilityId = positional[0];",
    "    const rawJson = positional[1] ?? '{}';",
    "    const parsed = JSON.parse(rawJson);",
    "    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {",
    "      throw new Error('Arguments JSON must be an object');",
    "    }",
    "    const result = await invokeCapability(capabilityId, parsed, { dryRun });",
    "    process.stdout.write(JSON.stringify(result, null, 2) + '\\n');",
    "    process.exit(result.ok ? 0 : 1);",
    "  } catch (error) {",
    "    process.stdout.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }, null, 2) + '\\n');",
    "    process.exit(2);",
    "  }",
    "}",
    "",
  ].join("\n");
}

function buildInvokeSh(): string {
  return [
    "#!/bin/sh",
    "set -eu",
    'SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    'ROOT_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"',
    'if [ "${1:-}" = "--check" ]; then',
    '  exec node "$SCRIPT_DIR/invoke.mjs" --check',
    "fi",
    'if [ "${1:-}" = "--list" ] || [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ] || [ "$#" -eq 0 ]; then',
    '  exec node "$SCRIPT_DIR/invoke.mjs" --list',
    "fi",
    'CAP_ID="$1"',
    "shift",
    'ARGS_JSON="{}"',
    'if [ "$#" -gt 0 ] && [ "${1#--}" = "$1" ]; then',
    '  ARGS_JSON="$1"',
    "  shift",
    "fi",
    'if [ -f "$ROOT_DIR/bin/cli.mjs" ]; then',
    '  exec node "$ROOT_DIR/bin/cli.mjs" "$CAP_ID" --input-json "$ARGS_JSON" --json "$@"',
    "fi",
    'exec node "$SCRIPT_DIR/invoke.mjs" "$CAP_ID" "$ARGS_JSON" "$@"',
    "",
  ].join("\n");
}

function buildInvokePy(): string {
  return [
    "#!/usr/bin/env python3",
    '"""Zero-dependency Python 3 wrapper & SDK for EverythingConnect standalone protocol toolkit."""',
    "from __future__ import annotations",
    "import json",
    "import os",
    "import subprocess",
    "import sys",
    "from pathlib import Path",
    "from typing import Any, Dict, List",
    "",
    "SCRIPT_DIR = Path(__file__).resolve().parent",
    "ROOT_DIR = SCRIPT_DIR.parent",
    "NODE_BIN = os.environ.get('NODE_BINARY', 'node')",
    "",
    "def list_capabilities() -> List[Dict[str, Any]]:",
    "    proc = subprocess.run([NODE_BIN, str(SCRIPT_DIR / 'invoke.mjs'), '--list'], capture_output=True, text=True, check=False)",
    "    data = json.loads(proc.stdout or '{}')",
    "    if proc.returncode != 0 or not data.get('ok'):",
    "        raise RuntimeError(data.get('error') or proc.stderr.strip() or 'Failed to list capabilities')",
    "    return data.get('capabilities', [])",
    "",
    "def check_toolkit() -> Dict[str, Any]:",
    "    proc = subprocess.run([NODE_BIN, str(SCRIPT_DIR / 'invoke.mjs'), '--check'], capture_output=True, text=True, check=False)",
    "    data = json.loads(proc.stdout or '{}')",
    "    if proc.returncode != 0 or not data.get('ok'):",
    "        raise RuntimeError(data.get('error') or proc.stderr.strip() or 'Toolkit integrity check failed')",
    "    return data",
    "",
    "def invoke_capability(capability_id: str, args: Dict[str, Any] | None = None, *, dry_run: bool = False, timeout: float = 60.0) -> Dict[str, Any]:",
    "    payload = json.dumps(args or {}, ensure_ascii=False)",
    "    cli_path = ROOT_DIR / 'bin' / 'cli.mjs'",
    "    if cli_path.is_file():",
    "        cmd = [NODE_BIN, str(cli_path), capability_id, '--input-json', payload, '--json']",
    "    else:",
    "        cmd = [NODE_BIN, str(SCRIPT_DIR / 'invoke.mjs'), capability_id, payload]",
    "    if dry_run:",
    "        cmd.append('--dry-run')",
    "    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)",
    "    raw = (proc.stdout or '').strip()",
    "    if raw:",
    "        return json.loads(raw)",
    "    return {'ok': False, 'error': (proc.stderr or 'Invocation failed').strip(), 'exitCode': proc.returncode}",
    "",
    "def _main(argv: List[str]) -> int:",
    "    if '--check' in argv:",
    "        res = check_toolkit()",
    "        sys.stdout.write(json.dumps(res, ensure_ascii=False, indent=2) + '\\n')",
    "        return 0",
    "    if not argv or '--list' in argv or '--help' in argv or '-h' in argv:",
    "        caps = list_capabilities()",
    "        sys.stdout.write(json.dumps({'ok': True, 'capabilities': caps}, ensure_ascii=False, indent=2) + '\\n')",
    "        return 0",
    "    dry_run = '--dry-run' in argv",
    "    pos = [a for a in argv if a not in ('--dry-run', '--json')]",
    "    cap_id = pos[0]",
    "    args_obj = json.loads(pos[1]) if len(pos) > 1 else {}",
    "    if not isinstance(args_obj, dict):",
    "        sys.stdout.write(json.dumps({'ok': False, 'error': 'Arguments JSON must be an object'}) + '\\n')",
    "        return 2",
    "    res = invoke_capability(cap_id, args_obj, dry_run=dry_run)",
    "    sys.stdout.write(json.dumps(res, ensure_ascii=False, indent=2) + '\\n')",
    "    return 0 if res.get('ok') else 1",
    "",
    "if __name__ == '__main__':",
    "    try:",
    "        raise SystemExit(_main(sys.argv[1:]))",
    "    except Exception as exc:",
    "        sys.stdout.write(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=False, indent=2) + '\\n')",
    "        raise SystemExit(2)",
    "",
  ].join("\n");
}

function buildInvokePs1(): string {
  return [
    "# EverythingConnect Zero-Install PowerShell Runner & SDK (Windows PowerShell 5.1+ / PowerShell 7+)",
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path",
    "$RootDir = Split-Path -Parent $ScriptDir",
    "$NodeBin = if ($env:NODE_BINARY) { $env:NODE_BINARY } else { 'node' }",
    "",
    "function Get-EcCapabilities {",
    "  $out = & $NodeBin (Join-Path $ScriptDir 'invoke.mjs') '--list'",
    "  return ($out | Out-String | ConvertFrom-Json).capabilities",
    "}",
    "",
    "function Test-EcToolkit {",
    "  $out = & $NodeBin (Join-Path $ScriptDir 'invoke.mjs') '--check'",
    "  if ($LASTEXITCODE -ne 0) { throw ('Toolkit integrity check failed: ' + ($out | Out-String)) }",
    "  return ($out | Out-String | ConvertFrom-Json)",
    "}",
    "",
    "function Invoke-EcCapability([string]$CapabilityId, $Arguments = @{}, [switch]$DryRun) {",
    "  $json = if ($Arguments -is [string]) { $Arguments } else { $Arguments | ConvertTo-Json -Depth 16 -Compress }",
    "  $cliPath = Join-Path $RootDir 'bin/cli.mjs'",
    "  $nodeArgs = if (Test-Path -LiteralPath $cliPath) {",
    "    @($cliPath, $CapabilityId, '--input-json', $json, '--json')",
    "  } else {",
    "    @((Join-Path $ScriptDir 'invoke.mjs'), $CapabilityId, $json)",
    "  }",
    "  if ($DryRun) { $nodeArgs += '--dry-run' }",
    "  $out = & $NodeBin @nodeArgs",
    "  return ($out | Out-String | ConvertFrom-Json)",
    "}",
    "",
    "if ($MyInvocation.InvocationName -ne '.') {",
    "  if ($args.Count -eq 0 -or $args -contains '--list' -or $args -contains '--help' -or $args -contains '-h') {",
    "    & $NodeBin (Join-Path $ScriptDir 'invoke.mjs') '--list'",
    "    exit $LASTEXITCODE",
    "  }",
    "  if ($args -contains '--check') {",
    "    & $NodeBin (Join-Path $ScriptDir 'invoke.mjs') '--check'",
    "    exit $LASTEXITCODE",
    "  }",
    "  $capId = [string]$args[0]",
    "  $rest = @()",
    "  if ($args.Count -gt 1) { $rest = $args[1..($args.Count - 1)] }",
    "  $argsJson = '{}'",
    "  $flags = @()",
    "  if ($rest.Count -gt 0 -and -not ([string]$rest[0]).StartsWith('--')) {",
    "    $argsJson = [string]$rest[0]",
    "    if ($rest.Count -gt 1) { $flags = $rest[1..($rest.Count - 1)] }",
    "  } else {",
    "    $flags = $rest",
    "  }",
    "  $cliPath = Join-Path $RootDir 'bin/cli.mjs'",
    "  if (Test-Path -LiteralPath $cliPath) {",
    "    & $NodeBin $cliPath $capId '--input-json' $argsJson '--json' @flags",
    "  } else {",
    "    & $NodeBin (Join-Path $ScriptDir 'invoke.mjs') $capId $argsJson @flags",
    "  }",
    "  exit $LASTEXITCODE",
    "}",
    "",
  ].join("\n");
}

function buildInvokeCmd(): string {
  return [
    "@echo off",
    "setlocal",
    'set "SCRIPT_DIR=%~dp0"',
    'set "NODE_BIN=%NODE_BINARY%"',
    'if "%NODE_BIN%"=="" set "NODE_BIN=node"',
    'if "%~1"=="" goto :list',
    'if "%~1"=="--list" goto :list',
    'if "%~1"=="--help" goto :list',
    'if "%~1"=="-h" goto :list',
    'if "%~1"=="--check" (',
    '  "%NODE_BIN%" "%SCRIPT_DIR%invoke.mjs" --check',
    "  exit /b %ERRORLEVEL%",
    ")",
    'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SCRIPT_DIR%invoke.ps1" %*',
    "exit /b %ERRORLEVEL%",
    ":list",
    '"%NODE_BIN%" "%SCRIPT_DIR%invoke.mjs" --list',
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

async function readOptionalNativeProbe(probePath: string, requireExecBit = true): Promise<Buffer | undefined> {
  try {
    if (!existsSync(probePath)) return undefined;
    const info = await stat(probePath);
    if (!info.isFile()) return undefined;
    await access(probePath, requireExecBit && process.platform !== "win32" ? constants.X_OK : constants.R_OK);
    return await readFile(probePath);
  } catch {
    return undefined;
  }
}

export async function verifyStandaloneToolkit(outDir: string): Promise<StandaloneIntegrityResult> {
  const irFile = join(resolve(outDir), "connect.ir.json");
  return checkStandaloneIntegrity(pathToFileURL(irFile));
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
  const needsProbes = options.bundleNativeProbes ?? [pkg, ...bundled].some(usesOsAx);

  const visiblePackage: ConnectPackage = {
    ...pkg,
    exposedProtocols: {
      cli: selected.includes("cli"),
      mcp: selected.includes("mcp"),
      acp: selected.includes("acp"),
      ...(pkg.exposedProtocols.openapi === undefined ? {} : { openapi: selected.includes("openapi") }),
    },
  };
  const compiled = compileConnectPackage(visiblePackage);
  const rawOutDir = resolve(options.outDir);
  const parentReal = await realpath(dirname(rawOutDir));
  const outDir = join(parentReal, rawOutDir.slice(dirname(rawOutDir).length + 1));
  const version = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i.test(pkg.version) ? pkg.version : "0.0.0";
  const name = packageName(pkg.id);

  const files = new Map<string, { data: string | Buffer; mode: number }>();
  const add = (path: string, data: string | Buffer, mode = 0o600) => files.set(path, { data, mode });

  add("src/runtime.mjs", await readFile(new URL("./standalone/runtime.mjs", import.meta.url)));
  add("connect.ir.json", serializeConnectPackage(visiblePackage));
  if (bundled.length) add("bundled-packages.json", JSON.stringify(bundled, null, 2) + "\n");
  add("README.md", readme(visiblePackage, selected, sqlite, bundled.length > 0));
  add("SKILL.md", exportSkillMarkdown(visiblePackage));
  add("TOOLS.md", exportToolsManualMarkdown(visiblePackage));

  if (selected.includes("cli")) add("bin/cli.mjs", launcher("runStandaloneCli", "cli"), 0o700);
  if (selected.includes("mcp")) add("src/mcp-server.mjs", launcher("serveStandaloneMcp"), 0o700);
  if (selected.includes("acp")) add("src/acp-agent.mjs", launcher("serveStandaloneAcp"), 0o700);
  if (selected.includes("openapi")) add("src/openapi-server.mjs", launcher("serveStandaloneOpenApi", "http"), 0o700);

  if (needsProbes) {
    if (process.platform === "darwin") {
      const [axBuf, ocrBuf] = await Promise.all([
        readOptionalNativeProbe(resolveAxProbe()),
        readOptionalNativeProbe(resolveVisionOcr()),
      ]);
      if (axBuf) add("bin/ec-ax-probe", axBuf, 0o700);
      if (ocrBuf) add("bin/ec-vision-ocr", ocrBuf, 0o700);
    }
    const winProbeCandidate = (() => {
      try {
        if (process.platform === "win32") return resolveAxProbe();
      } catch { /* Look up repo-relative fallback */ }
      let dir = dirname(fileURLToPath(import.meta.url));
      for (let i = 0; i < 6; i++) {
        for (const rel of [join("native", "windows-uia-probe", "ec-win-probe.ps1"), join("bin", "ec-win-probe.ps1")]) {
          const candidate = join(dir, rel);
          if (existsSync(candidate)) return candidate;
        }
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      return undefined;
    })();
    if (winProbeCandidate) {
      const winBuf = await readOptionalNativeProbe(winProbeCandidate, false);
      if (winBuf) add("bin/ec-win-probe.ps1", winBuf, 0o600);
    }
  }

  add("scripts/invoke.mjs", buildInvokeMjs(), 0o700);
  add("scripts/invoke.sh", buildInvokeSh(), 0o700);
  add("scripts/invoke.ps1", buildInvokePs1(), 0o600);
  add("scripts/invoke.cmd", buildInvokeCmd(), 0o600);
  add("scripts/invoke.py", buildInvokePy(), 0o700);

  add("schemas/tools.openai.json", JSON.stringify(exportOpenAiTools(visiblePackage), null, 2) + "\n");
  add("schemas/tools.anthropic.json", JSON.stringify(exportAnthropicTools(visiblePackage), null, 2) + "\n");
  add("schemas/tools.gemini.json", JSON.stringify(exportGeminiTools(visiblePackage), null, 2) + "\n");
  add("schemas/openapi.json", JSON.stringify(exportOpenApiSpec(visiblePackage), null, 2) + "\n");
  add("schemas/mcp-config.json", JSON.stringify({
    mcpServers: {
      [visiblePackage.id]: {
        command: "node",
        args: [join(outDir, "src", "mcp-server.mjs")],
      },
    },
  }, null, 2) + "\n");
  add("schemas/acp-client.json", JSON.stringify({
    agent_servers: {
      [visiblePackage.id]: {
        type: "custom",
        command: "node",
        args: [join(outDir, "src", "acp-agent.mjs")],
      },
    },
  }, null, 2) + "\n");

  const scriptsObj: Record<string, string> = Object.fromEntries(selected.map(protocol => [protocol, "node " +
    ({ cli: "./bin/cli.mjs", mcp: "./src/mcp-server.mjs", acp: "./src/acp-agent.mjs", openapi: "./src/openapi-server.mjs" } as const)[protocol]]));

  add("package.json", JSON.stringify({
    name,
    version,
    private: true,
    type: "module",
    ecZeroInstall: true,
    engines: { node: sqlite ? ">=24.10" : ">=22" },
    ...(selected.includes("cli") ? { bin: { [name]: "./bin/cli.mjs" } } : {}),
    scripts: scriptsObj,
    dependencies: await runtimeDependencies(),
  }, null, 2) + "\n");

  const integrityEntries: StandaloneIntegrityManifest["files"] = {};
  for (const [rel, { data, mode }] of files) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    integrityEntries[rel] = {
      sha256: createHash("sha256").update(buf).digest("hex"),
      bytes: buf.byteLength,
      executable: (mode & 0o111) !== 0,
    };
  }
  const integrityManifest: StandaloneIntegrityManifest = {
    schemaVersion: "1.0",
    packageId: visiblePackage.id,
    irVersion: compiled.package.irVersion,
    configFingerprint: compiled.configFingerprint,
    generatedAt: new Date().toISOString(),
    files: integrityEntries,
  };
  add("package-integrity.json", JSON.stringify(integrityManifest, null, 2) + "\n");

  const existing = await lstat(outDir).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing?.isSymbolicLink()) throw new Error("Symbolic standalone output paths are not allowed");
  if (existing && (!existing.isDirectory() || (await readdir(outDir)).length)) {
    throw new Error("Standalone output must be a new or empty directory");
  }

  const subdirs = [...new Set([...files.keys()].map(f => dirname(f)).filter(d => d !== "."))].sort();
  const createdDirs: string[] = [], createdFiles: string[] = [];
  try {
    if (!existing) { await mkdir(outDir, { mode: 0o700 }); createdDirs.push(outDir); }
    for (const dir of subdirs) {
      const path = join(outDir, dir);
      await mkdir(path, { recursive: true, mode: 0o700 });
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
  return { outDir, files: [...files.keys()], configFingerprint: compiled.configFingerprint };
}
