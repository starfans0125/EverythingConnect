import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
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
import { checkStandaloneIntegrity, getStandaloneClientConfig, inspectStandaloneIntegrity, type StandaloneIntegrityManifest, type StandaloneIntegrityResult } from "./standalone.js";
import { prepareOutputDirectory } from "./output-directory.js";
import { protocolEntries, protocols, toolkitClientConfig, type Protocol, type ToolkitClientProtocol } from "./layout.js";

export type { StandaloneIntegrityManifest, StandaloneIntegrityResult, ToolkitClientProtocol };
export { recoverStandaloneToolkit, renameWithoutReplacement } from "./output-directory.js";
export type ExportTarget = Protocol | "all";
export interface StandaloneExportOptions {
  outDir: string;
  target: ExportTarget;
  bundlePackages?: readonly ConnectPackage[];
  bundleNativeProbes?: boolean;
  signal?: AbortSignal;
}
export interface StandaloneExport {
  outDir: string;
  files: string[];
  configFingerprint: string;
  integrity: StandaloneIntegrityResult;
  alreadyPublished?: true;
  cleanupWarning?: string;
}

async function versionOf(from: string, name: string, specifier = name, signal?: AbortSignal): Promise<string> {
  const local = createRequire(from);
  let dir = dirname(local.resolve(specifier));
  for (;;) {
    try {
      const manifest = JSON.parse(await readFile(join(dir, "package.json"), { encoding: "utf8", signal }));
      if (manifest.name === name && typeof manifest.version === "string") return manifest.version;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error("Unable to identify runtime dependency " + name);
    dir = parent;
  }
}

async function runtimeDependencies(signal?: AbortSignal): Promise<Record<string, string>> {
  const ir = import.meta.resolve("@everything-connect/ir");
  const drivers = import.meta.resolve("@everything-connect/drivers");
  const specs = [
    [ir, "ajv"], [ir, "ajv-formats"], [ir, "yaml"], [ir, "zod"],
    [drivers, "ws"], [drivers, "@agentclientprotocol/sdk"],
    [drivers, "@modelcontextprotocol/sdk", "@modelcontextprotocol/sdk/client/index.js"],
  ] as const;
  return Object.fromEntries(await Promise.all(specs.map(async ([from, name, spec]) => [name, await versionOf(from, name, spec, signal)])));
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

function reachableBundle(pkg: ConnectPackage, available: readonly ConnectPackage[], normalize: (candidate: ConnectPackage) => ConnectPackage): ConnectPackage[] {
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
        catalog.push(normalize(target));
      }
    }
  }
  return catalog;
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
    "- Piped JSON input (UTF-8, up to 8 MiB): `node ./scripts/invoke.mjs <capabilityId> - < input.json`",
    ...(selected.includes("cli") ? ["- CLI: `node bin/cli.mjs --help`. Use `--dry-run` to preview without driver side effects."] : []),
    ...(selected.includes("mcp") ? ["- MCP (stdio): configure `node src/mcp-server.mjs` in your MCP host (see `schemas/mcp-config.json`)."] : []),
    ...(selected.includes("acp") ? ["- ACP (stdio): configure `node src/acp-agent.mjs` as a deterministic agent (see `schemas/acp-client.json`). Destructive commands require approval."] : []),
    ...(selected.includes("mcp") || selected.includes("acp") ? [
      "After moving the toolkit, run `node scripts/invoke.mjs --client-config " + (selected.includes("mcp") ? "mcp" : "acp") + "` to print a host configuration for its current location.",
    ] : []),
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
    "  getStandaloneClientConfig,",
    "  invokeStandaloneCapability,",
    "  listStandaloneCapabilities,",
    "  loadStandalonePackage,",
    "  runStandaloneInvocation,",
    "} from '../src/runtime.mjs';",
    "",
    "const irUrl = new URL('../connect.ir.json', import.meta.url);",
    "",
    "export const loadPackage = () => loadStandalonePackage(irUrl);",
    "export const listCapabilities = () => listStandaloneCapabilities(irUrl);",
    "export const checkToolkit = () => checkStandaloneIntegrity(irUrl);",
    "export const clientConfig = protocol => getStandaloneClientConfig(irUrl, protocol);",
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
    "  process.stdout.on('error', error => { if (error.code === 'EPIPE') process.exit(0); throw error; });",
    "  process.exit(await runStandaloneInvocation(irUrl, process.argv.slice(2)));",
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
    "import signal",
    "import subprocess",
    "import sys",
    "from pathlib import Path",
    "from typing import Any, Dict, List",
    "",
    "SCRIPT_DIR = Path(__file__).resolve().parent",
    "NODE_BIN = os.environ.get('NODE_BINARY', 'node')",
    "",
    "def _communicate(proc, payload, timeout):",
    "    try:",
    "        return proc.communicate(input=payload, timeout=timeout)",
    "    except (subprocess.TimeoutExpired, KeyboardInterrupt):",
    "        if proc.poll() is None:",
    "            if os.name == 'nt':",
    "                taskkill = os.path.join(os.environ.get('SystemRoot', 'C:/Windows'), 'System32', 'taskkill.exe')",
    "                try:",
    "                    subprocess.run([taskkill, '/PID', str(proc.pid), '/T', '/F'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2)",
    "                except (OSError, subprocess.TimeoutExpired):",
    "                    pass",
    "            else:",
    "                try: proc.terminate()",
    "                except ProcessLookupError: pass",
    "        try: proc.communicate(timeout=2)",
    "        except subprocess.TimeoutExpired:",
    "            proc.kill()",
    "            proc.communicate()",
    "        raise",
    "",
    "def list_capabilities() -> List[Dict[str, Any]]:",
    "    proc = subprocess.run([NODE_BIN, str(SCRIPT_DIR / 'invoke.mjs'), '--list'], capture_output=True, encoding='utf-8', check=False)",
    "    data = json.loads(proc.stdout or '{}')",
    "    if proc.returncode != 0 or not data.get('ok'):",
    "        raise RuntimeError(data.get('error') or proc.stderr.strip() or 'Failed to list capabilities')",
    "    return data.get('capabilities', [])",
    "",
    "def check_toolkit() -> Dict[str, Any]:",
    "    proc = subprocess.run([NODE_BIN, str(SCRIPT_DIR / 'invoke.mjs'), '--check'], capture_output=True, encoding='utf-8', check=False)",
    "    data = json.loads(proc.stdout or '{}')",
    "    if proc.returncode != 0 or not data.get('ok'):",
    "        raise RuntimeError(data.get('error') or proc.stderr.strip() or 'Toolkit integrity check failed')",
    "    return data",
    "",
    "def invoke_capability(capability_id: str, args: Dict[str, Any] | None = None, *, dry_run: bool = False, timeout: float = 60.0) -> Dict[str, Any]:",
    "    payload = json.dumps(args or {}, ensure_ascii=False, separators=(',', ':'))",
    "    cmd = [NODE_BIN, str(SCRIPT_DIR / 'invoke.mjs'), capability_id, '-']",
    "    if dry_run:",
    "        cmd.append('--dry-run')",
    "    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding='utf-8') as proc:",
    "        stdout, stderr = _communicate(proc, payload, timeout)",
    "    raw = stdout.strip()",
    "    if raw:",
    "        return json.loads(raw)",
    "    return {'ok': False, 'error': (stderr or 'Invocation failed').strip(), 'exitCode': proc.returncode}",
    "",
    "def _main(argv: List[str]) -> int:",
    "    with subprocess.Popen([NODE_BIN, str(SCRIPT_DIR / 'invoke.mjs'), *argv]) as proc:",
    "        status = 0",
    "        def forward(number, _frame):",
    "            nonlocal status",
    "            status = status or 128 + number",
    "            if proc.poll() is None:",
    "                try: proc.send_signal(number)",
    "                except ProcessLookupError: pass",
    "        previous = {s: signal.signal(s, forward) for s in (signal.SIGINT, signal.SIGTERM)} if os.name == 'posix' else {}",
    "        try:",
    "            _communicate(proc, None, 60.0)",
    "            return status or proc.returncode",
    "        finally:",
    "            for number, handler in previous.items(): signal.signal(number, handler)",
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
    "function Invoke-EcRunner([string]$CapabilityId, [string]$Json, [string[]]$Flags) {",
    "  $cliPath = Join-Path $RootDir 'bin/cli.mjs'",
    "  $nodeArgs = if (Test-Path -LiteralPath $cliPath) {",
    "    @($cliPath, $CapabilityId, '--input-json', '-', '--json')",
    "  } else {",
    "    @((Join-Path $ScriptDir 'invoke.mjs'), $CapabilityId, '-')",
    "  }",
    "  if ($Flags) { $nodeArgs += $Flags }",
    "  if ($Json -eq '-') { & $NodeBin @nodeArgs; return }",
    "  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "  $Json | & $NodeBin @nodeArgs",
    "}",
    "",
    "function Invoke-EcCapability([string]$CapabilityId, $Arguments = @{}, [switch]$DryRun) {",
    "  $json = if ($Arguments -is [string]) { $Arguments } else { ConvertTo-Json -InputObject $Arguments -Depth 100 -Compress }",
    "  $flags = if ($DryRun) { @('--dry-run') } else { @() }",
    "  $out = Invoke-EcRunner $CapabilityId $json $flags",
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
    "  Invoke-EcRunner $capId $argsJson $flags",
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
    'if "%~1"=="--check" goto :check',
    'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SCRIPT_DIR%invoke.ps1" %*',
    "exit /b %ERRORLEVEL%",
    ":check",
    '"%NODE_BIN%" "%SCRIPT_DIR%invoke.mjs" --check',
    "exit /b %ERRORLEVEL%",
    ":list",
    '"%NODE_BIN%" "%SCRIPT_DIR%invoke.mjs" --list',
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

async function readOptionalNativeProbe(probePath: string, requireExecBit = true, signal?: AbortSignal): Promise<Buffer | undefined> {
  try {
    if (!existsSync(probePath)) return undefined;
    const info = await stat(probePath);
    if (!info.isFile()) return undefined;
    await access(probePath, requireExecBit && process.platform !== "win32" ? constants.X_OK : constants.R_OK);
    return await readFile(probePath, { signal });
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

export async function verifyStandaloneToolkit(outDir: string, signal?: AbortSignal): Promise<StandaloneIntegrityResult> {
  const irFile = join(resolve(outDir), "connect.ir.json");
  return checkStandaloneIntegrity(pathToFileURL(irFile), signal);
}

/** Read the root and its transitive package dependencies from one verified toolkit snapshot. */
export async function readVerifiedToolkitCatalog(outDir: string, signal?: AbortSignal) {
  const ir = pathToFileURL(join(resolve(outDir), "connect.ir.json"));
  const { manifest, integrity, packages } = await inspectStandaloneIntegrity(ir, signal);
  const reachable = reachableBundle(packages[0], packages, item => item);
  if (reachable.length !== packages.length) throw new Error("Toolkit contains packages outside the root dependency graph");
  const toolkitRevision = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  return { integrity, packages: reachable, toolkitRevision };
}

export function generateToolkitClientConfig(outDir: string, protocol: ToolkitClientProtocol, signal?: AbortSignal) {
  return getStandaloneClientConfig(pathToFileURL(join(resolve(outDir), "connect.ir.json")), protocol, signal);
}

export async function exportStandalonePackage(value: ConnectPackage, options: StandaloneExportOptions): Promise<StandaloneExport> {
  const { signal } = options;
  signal?.throwIfAborted();
  const pkg = validateConnectPackage(value);
  if (options.target !== "all" && !protocols.includes(options.target)) throw new Error("Unknown standalone export target");
  const selected = protocols.filter(protocol => Boolean(pkg.exposedProtocols[protocol]) &&
    (options.target === "all" || options.target === protocol));
  if (!selected.length) throw new Error("Requested export protocols are disabled in this package");
  if (!options.outDir) throw new Error("Missing export directory");
  const { outDir, publish } = await prepareOutputDirectory(options.outDir, signal);
  const catalog = reachableBundle(pkg, options.bundlePackages ?? [], validateConnectPackage);
  validatePackageCatalog(catalog);
  const bundled = catalog.slice(1);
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
  const version = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i.test(pkg.version) ? pkg.version : "0.0.0";
  const name = packageName(pkg.id);

  const files = new Map<string, { data: string | Buffer; mode: number }>();
  const add = (path: string, data: string | Buffer, mode = 0o600) => files.set(path, { data, mode });

  add("src/runtime.mjs", await readFile(new URL("./standalone/runtime.mjs", import.meta.url), { signal }));
  add("connect.ir.json", serializeConnectPackage(visiblePackage));
  if (bundled.length) add("bundled-packages.json", JSON.stringify(bundled, null, 2) + "\n");
  add("README.md", readme(visiblePackage, selected, sqlite, bundled.length > 0));
  add("SKILL.md", exportSkillMarkdown(visiblePackage));
  add("TOOLS.md", exportToolsManualMarkdown(visiblePackage));

  if (selected.includes("cli")) add(protocolEntries.cli, launcher("runStandaloneCli", "cli"), 0o700);
  if (selected.includes("mcp")) add(protocolEntries.mcp, launcher("serveStandaloneMcp"), 0o700);
  if (selected.includes("acp")) add(protocolEntries.acp, launcher("serveStandaloneAcp"), 0o700);
  if (selected.includes("openapi")) add(protocolEntries.openapi, launcher("serveStandaloneOpenApi", "http"), 0o700);

  if (needsProbes) {
    if (process.platform === "darwin") {
      const [axBuf, ocrBuf] = await Promise.all([
        readOptionalNativeProbe(resolveAxProbe(), true, signal),
        readOptionalNativeProbe(resolveVisionOcr(), true, signal),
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
      const winBuf = await readOptionalNativeProbe(winProbeCandidate, false, signal);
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
  add("schemas/mcp-config.json", JSON.stringify(toolkitClientConfig(pkg.id, outDir, "mcp", selected.includes("mcp")), null, 2) + "\n");
  add("schemas/acp-client.json", JSON.stringify(toolkitClientConfig(pkg.id, outDir, "acp", selected.includes("acp")), null, 2) + "\n");

  const scriptsObj = Object.fromEntries(selected.map(protocol => [protocol, "node ./" + protocolEntries[protocol]]));

  add("package.json", JSON.stringify({
    name,
    version,
    private: true,
    type: "module",
    ecZeroInstall: true,
    engines: { node: sqlite ? ">=24.10" : ">=22" },
    ...(selected.includes("cli") ? { bin: { [name]: "./bin/cli.mjs" } } : {}),
    scripts: scriptsObj,
    dependencies: await runtimeDependencies(signal),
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

  const subdirs = [...new Set([...files.keys()].map(f => dirname(f)).filter(d => d !== "."))].sort();
  return publish(async stage => {
    for (const dir of subdirs) {
      await mkdir(join(stage, dir), { recursive: true, mode: 0o700 });
    }
    for (const [file, { data, mode }] of files) {
      signal?.throwIfAborted();
      await writeFile(join(stage, file), data, { flag: "wx", mode, signal });
    }
    return verifyStandaloneToolkit(stage, signal);
  }, integrityManifest);
}
