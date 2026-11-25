import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { errorMessage, validateConnectPackage, type ConnectPackage } from "@everything-connect/ir";
import {
  exportAnthropicTools, exportGeminiTools, exportOpenAiTools, exportSkillMarkdown, exportToolsManualMarkdown,
} from "./exporters.js";

export type HostProjectTarget =
  | "mcp-json"
  | "cursor"
  | "zed"
  | "skills"
  | "antigravity"
  | "claude-desktop"
  | "codex"
  | "tool-schemas";

export interface HostProjectLinkOptions {
  targetDir: string;
  targets: readonly HostProjectTarget[];
  cliCommand: string;
  cliArgsPrefix?: readonly string[];
  stateDir?: string;
  mcpHttpUrl?: string;
}
export interface HostProjectLinkFile {
  readonly target: HostProjectTarget;
  readonly path: string;
  readonly action: "create" | "merge" | "update";
  readonly content: string;
}
export interface HostProjectLinkPlan {
  readonly targetDir: string;
  readonly files: readonly HostProjectLinkFile[];
}
export interface HostProjectLinkResult { written: string[]; unchanged: string[]; warnings: string[] }

const configPaths = {
  "mcp-json": ".mcp.json",
  cursor: ".cursor/mcp.json",
  zed: ".zed/settings.json",
  antigravity: ".agent/mcp_config.json",
  "claude-desktop": "claude_desktop_config.json",
  codex: ".codex/config.toml",
} as const;
const order: readonly HostProjectTarget[] = [
  "mcp-json", "cursor", "zed", "skills", "antigravity", "claude-desktop", "codex", "tool-schemas",
];
const limit = 4 * 1024 * 1024;
const idPattern = /^[A-Za-z0-9_.-]+$/;
const reserved = new Set([".", "..", "__proto__", "constructor", "prototype"]);
const ledger = new WeakMap<HostProjectLinkPlan, { rootId: string; files: Map<string, Snapshot | undefined> }>();

interface Snapshot { id: string; mode: number; digest: string }
interface Current { snapshot: Snapshot; text: string }
const identity = (stat: Stats) => stat.dev + ":" + stat.ino;
const statIfPresent = (path: string) => {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
};
function checkRoot(root: string, id: string) {
  const info = lstatSync(root);
  if (!info.isDirectory() || identity(info) !== id || realpathSync(root) !== root) throw new Error("Workspace root changed: " + root);
}
function parentDirs(root: string, path: string): string[] {
  const rel = relative(root, path);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw new Error("File must be inside the workspace");
  const parents: string[] = [];
  let current = root;
  for (const part of rel.split(sep).slice(0, -1)) { current = join(current, part); parents.push(current); }
  return parents;
}
function checkParents(root: string, rootId: string, path: string, created?: Map<string, string>,
  expected?: ReadonlyMap<string, string>) {
  checkRoot(root, rootId);
  const identities = new Map<string, string>();
  for (const dir of parentDirs(root, path)) {
    let info = statIfPresent(dir);
    if (!info && created && !expected) {
      mkdirSync(dir, { mode: 0o755 });
      info = lstatSync(dir);
      created.set(dir, identity(info));
    }
    if (!info && !expected) break;
    if (!info?.isDirectory() || realpathSync(dir) !== dir ||
        (expected && identity(info) !== expected.get(dir))) throw new Error("Unsafe or changed workspace directory: " + dir);
    identities.set(dir, identity(info));
  }
  return identities;
}
function readCurrent(path: string): Current | undefined {
  const before = statIfPresent(path);
  if (!before) return;
  if (!before.isFile() || before.size > limit) throw new Error("Config must be a regular file at most 4 MiB: " + path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || identity(before) !== identity(info) || info.size > limit) throw new Error("Config changed while reading: " + path);
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, length);
      if (!read) break;
      length += read;
    }
    const after = fstatSync(fd);
    if (length !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
      throw new Error("Config changed while reading: " + path);
    }
    const content = bytes.subarray(0, length);
    return { snapshot: { id: identity(info), mode: info.mode & 0o777, digest: createHash("sha256").update(content).digest("hex") },
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content) };
  } finally { closeSync(fd); }
}
function object(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object in " + context);
  return value as Record<string, unknown>;
}
function mergeConfig(path: string, previous: Current | undefined, key: string, entries: Record<string, unknown>) {
  let config: Record<string, unknown> = {};
  if (previous) {
    let value: unknown;
    try { value = JSON.parse(previous.text); }
    catch { throw new Error("Cannot merge invalid JSON: " + path); }
    config = object(value, path);
  }
  const section = Object.hasOwn(config, key) ? object(config[key], path + "#" + key) : {};
  const changes = Object.entries(entries).filter(([name, value]) => !Object.hasOwn(section, name) || !isDeepStrictEqual(section[name], value));
  const action = !previous ? "create" : changes.some(([name]) => Object.hasOwn(section, name)) ? "update" : "merge";
  const content = previous && !changes.length ? previous.text :
    JSON.stringify({ ...config, [key]: { ...section, ...Object.fromEntries(changes) } }, null, 2) + "\n";
  return { action, content } as const;
}

const MANAGED_TOML_BEGIN = "# >>> everything-connect managed mcp_servers >>>";
const MANAGED_TOML_END = "# <<< everything-connect managed mcp_servers <<<";

function renderCodexTomlBlock(
  mcpPkgs: readonly ConnectPackage[],
  cliCommand: string,
  prefix: readonly string[],
  stateDir: string | undefined,
  httpUrl: string | undefined,
): string {
  if (!mcpPkgs.length) return "";
  const lines = [MANAGED_TOML_BEGIN];
  if (httpUrl) {
    const id = mcpPkgs.length === 1 ? mcpPkgs[0].id : "everything-connect";
    lines.push(`[mcp_servers.${JSON.stringify(id)}]`, `url = ${JSON.stringify(httpUrl)}`, "");
  } else {
    for (const pkg of mcpPkgs) {
      const args = [...prefix, "serve", "mcp", "--", pkg.id];
      lines.push(
        `[mcp_servers.${JSON.stringify(pkg.id)}]`,
        `command = ${JSON.stringify(cliCommand)}`,
        `args = ${JSON.stringify(args)}`,
      );
      if (stateDir !== undefined) {
        lines.push(`[mcp_servers.${JSON.stringify(pkg.id)}.env]`, `ECONNECT_HOME = ${JSON.stringify(stateDir)}`);
      }
      lines.push("");
    }
  }
  lines.push(MANAGED_TOML_END);
  return lines.join("\n") + "\n";
}

function mergeCodexToml(previous: Current | undefined, managedBlock: string) {
  if (!previous) {
    return { action: "create" as const, content: managedBlock };
  }
  const prevText = previous.text;
  const startIdx = prevText.indexOf(MANAGED_TOML_BEGIN);
  const endIdx = prevText.indexOf(MANAGED_TOML_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = prevText.slice(0, startIdx);
    const after = prevText.slice(endIdx + MANAGED_TOML_END.length).replace(/^\r?\n/, "");
    const next = (before + managedBlock + (after ? "\n" + after : "")).replace(/\n{3,}/g, "\n\n");
    return { action: next === prevText ? "merge" as const : "update" as const, content: next };
  }
  const sep = prevText.endsWith("\n") ? "\n" : "\n\n";
  return { action: "merge" as const, content: prevText + (prevText.trim() ? sep : "") + managedBlock };
}

export function planHostProjectLinks(packages: readonly ConnectPackage[], options: HostProjectLinkOptions): HostProjectLinkPlan {
  const root = resolve(options.targetDir);
  if (!lstatSync(root).isDirectory()) throw new Error("Expected an existing workspace directory, not a symbolic link");
  const targetDir = realpathSync(root);
  const rootId = identity(lstatSync(targetDir));
  const targets = new Set(options.targets);
  for (const target of targets) if (!order.includes(target)) throw new Error("Unknown host link target: " + target);
  const prefix = [...options.cliArgsPrefix ?? []];
  if (!options.cliCommand.trim() || [options.cliCommand, ...prefix, options.stateDir ?? ""].some(part => /[\r\n\0]/.test(part))) {
    throw new Error("Invalid host CLI launch configuration");
  }
  const stateDir = options.stateDir === undefined ? undefined : resolve(targetDir, options.stateDir);
  const env = stateDir === undefined ? undefined : { ECONNECT_HOME: stateDir };
  let httpUrl: string | undefined;
  if (options.mcpHttpUrl !== undefined) {
    const url = new URL(options.mcpHttpUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw new Error("Expected an HTTP(S) MCP URL without credentials or fragment");
    httpUrl = url.href;
  }
  const seen = new Set<string>();
  const pkgs = packages.map(pkg => {
    const value = validateConnectPackage(pkg);
    const lower = value.id.toLowerCase();
    if (!idPattern.test(value.id) || reserved.has(lower) || seen.has(lower)) throw new Error("Unsafe or duplicate workspace package ID: " + value.id);
    seen.add(lower);
    return value;
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const stdio = (protocol: "mcp" | "acp", id: string) => ({
    command: options.cliCommand, args: [...prefix, "serve", protocol, "--", id], ...(env && { env }),
  });
  const mcp = pkgs.filter(pkg => pkg.exposedProtocols.mcp);
  const acp = pkgs.filter(pkg => pkg.exposedProtocols.acp);
  const files: HostProjectLinkFile[] = [];
  const snapshots = new Map<string, Snapshot | undefined>();
  const add = (target: HostProjectTarget, path: string, render: (previous?: Current) => Pick<HostProjectLinkFile, "action" | "content">) => {
    const absolute = join(targetDir, path);
    checkParents(targetDir, rootId, absolute);
    const current = readCurrent(absolute);
    snapshots.set(absolute, current?.snapshot);
    const file = { target, path: absolute, ...render(current) };
    if (Buffer.byteLength(file.content) > limit) throw new Error("Rendered config exceeds 4 MiB: " + absolute);
    files.push(Object.freeze(file));
  };

  const renderSkillUsage = (pkg: ConnectPackage) => {
    const shell = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    const command = [...(stateDir === undefined ? [] : ["ECONNECT_HOME=" + shell(stateDir)]),
      ...[options.cliCommand, ...prefix, "call", pkg.id].map(shell)].join(" ");
    return [
      ...(pkg.exposedProtocols.cli ? ["Run the registered workspace package with the CLI:",
        "", "~~~sh", command + " <capability-id> --dry-run --json", "~~~", ""] : []),
      ...(pkg.exposedProtocols.mcp ? ["Use the configured workspace MCP server for this package.", ""] : []),
      ...(pkg.exposedProtocols.acp ? ["Use the configured workspace ACP agent for this package.", ""] : []),
    ];
  };

  for (const target of order) {
    if (!targets.has(target)) continue;
    if (target === "skills") {
      for (const pkg of pkgs) add(target, "skills/" + pkg.id + "/SKILL.md", previous => ({
        action: previous ? "update" : "create",
        content: exportSkillMarkdown(pkg, { usage: renderSkillUsage(pkg) }),
      }));
      continue;
    }
    if (target === "antigravity") {
      const entries = httpUrl && mcp.length
        ? [[mcp.length === 1 ? mcp[0].id : "everything-connect", { serverUrl: httpUrl }] as const]
        : mcp.map(pkg => [pkg.id, stdio("mcp", pkg.id)] as const);
      add(target, configPaths.antigravity, previous => mergeConfig(configPaths.antigravity, previous, "mcpServers", Object.fromEntries<unknown>(entries)));
      for (const pkg of pkgs) {
        add(target, ".agent/skills/" + pkg.id + "/SKILL.md", previous => ({
          action: previous ? "update" : "create",
          content: exportSkillMarkdown(pkg, { usage: renderSkillUsage(pkg) }),
        }));
      }
      continue;
    }
    if (target === "codex") {
      const block = renderCodexTomlBlock(mcp, options.cliCommand, prefix, stateDir, httpUrl);
      add(target, configPaths.codex, previous => mergeCodexToml(previous, block));
      continue;
    }
    if (target === "tool-schemas") {
      for (const pkg of pkgs) {
        add(target, `schemas/${pkg.id}.openai.tools.json`, prev => ({
          action: prev ? "update" : "create", content: JSON.stringify(exportOpenAiTools(pkg), null, 2) + "\n",
        }));
        add(target, `schemas/${pkg.id}.anthropic.tools.json`, prev => ({
          action: prev ? "update" : "create", content: JSON.stringify(exportAnthropicTools(pkg), null, 2) + "\n",
        }));
        add(target, `schemas/${pkg.id}.gemini.tools.json`, prev => ({
          action: prev ? "update" : "create", content: JSON.stringify(exportGeminiTools(pkg), null, 2) + "\n",
        }));
        add(target, `schemas/${pkg.id}.TOOLS.md`, prev => ({
          action: prev ? "update" : "create", content: exportToolsManualMarkdown(pkg),
        }));
      }
      continue;
    }
    const path = configPaths[target];
    const entries = target === "zed" ? acp.map(pkg => [pkg.id, { type: "custom", ...stdio("acp", pkg.id) }] as const) :
      httpUrl && mcp.length ? [[mcp.length === 1 ? mcp[0].id : "everything-connect",
        target === "mcp-json" ? { type: "http", url: httpUrl } :
        target === "claude-desktop" ? { command: options.cliCommand, args: [...prefix, "serve", "mcp", "--upstream", httpUrl], ...(env && { env }) } :
        { url: httpUrl }] as const] :
        mcp.map(pkg => [pkg.id, target === "mcp-json" ? { type: "stdio", ...stdio("mcp", pkg.id) } : stdio("mcp", pkg.id)] as const);
    add(target, path, previous => mergeConfig(path, previous, target === "zed" ? "agent_servers" : "mcpServers",
      Object.fromEntries<unknown>(entries)));
  }
  const plan = Object.freeze({ targetDir, files: Object.freeze(files) });
  ledger.set(plan, { rootId, files: snapshots });
  return plan;
}

interface Staged {
  file: HostProjectLinkFile;
  parents: Map<string, string>;
  temp: string;
  id: string;
  backup?: string;
  committed?: boolean;
}
export function applyHostProjectLinks(plan: HostProjectLinkPlan, { overwrite = false }: { overwrite?: boolean } = {}): HostProjectLinkResult {
  const state = ledger.get(plan);
  if (!state) throw new Error("Expected a current plan from planHostProjectLinks");
  const { targetDir: root } = plan, { rootId } = state;
  const created = new Map<string, string>(), staged: Staged[] = [];
  const result: HostProjectLinkResult = { written: [], unchanged: [], warnings: [] };
  function assertCurrent(file: HostProjectLinkFile) {
    const current = readCurrent(file.path);
    if (!isDeepStrictEqual(current?.snapshot, state!.files.get(file.path))) throw new Error("Workspace changed since planning: " + file.path);
    return current;
  }
  function removeArtifact(entry: Staged, path: string, expected: string) {
    checkParents(root, rootId, entry.file.path, undefined, entry.parents);
    const info = statIfPresent(path);
    if (!info) return;
    if (!info.isFile() || identity(info) !== expected) throw new Error("Workspace artifact changed: " + path);
    unlinkSync(path);
  }
  const changed: HostProjectLinkFile[] = [];
  for (const file of plan.files) {
    checkParents(root, rootId, file.path);
    const current = assertCurrent(file);
    if (current?.text === file.content) result.unchanged.push(file.path);
    else {
      if (file.action === "update" && !overwrite) throw new Error("Pass overwrite to replace existing content: " + file.path);
      changed.push(file);
    }
  }
  try {
    for (const file of changed) {
      const parents = checkParents(root, rootId, file.path, created);
      const current = assertCurrent(file);
      const temp = join(dirname(file.path), ".everything-connect-" + randomUUID() + ".tmp");
      const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        staged.push({ file, parents, temp, id: identity(fstatSync(fd)) });
        writeFileSync(fd, file.content, "utf8");
        if (current) fchmodSync(fd, current.snapshot.mode);
        fsyncSync(fd);
      } finally { closeSync(fd); }
    }
    for (const entry of staged) {
      const { file, parents, temp } = entry;
      checkParents(root, rootId, file.path, undefined, parents);
      if (readCurrent(temp)?.snapshot.id !== entry.id) throw new Error("Workspace staging file changed: " + temp);
      const current = assertCurrent(file);
      if (current) {
        const backup = join(dirname(file.path), ".everything-connect-" + randomUUID() + ".bak");
        linkSync(file.path, backup);
        entry.backup = backup;
        checkParents(root, rootId, file.path, undefined, parents);
        assertCurrent(file);
        renameSync(temp, file.path);
      } else linkSync(temp, file.path);
      entry.committed = true;
      result.written.push(file.path);
    }
  } catch (error) {
    const failures: string[] = [];
    for (const entry of staged.reverse()) {
      try {
        const { file, parents } = entry;
        if (entry.committed) {
          checkParents(root, rootId, file.path, undefined, parents);
          const installed = readCurrent(file.path);
          if (installed?.snapshot.id !== entry.id || installed.text !== file.content) {
            throw new Error("Cannot roll back a concurrently changed file: " + file.path);
          }
          if (entry.backup) {
            if (!isDeepStrictEqual(readCurrent(entry.backup)?.snapshot, state.files.get(file.path))) {
              throw new Error("Rollback backup changed: " + entry.backup);
            }
            renameSync(entry.backup, file.path);
          } else unlinkSync(file.path);
        } else if (entry.backup) removeArtifact(entry, entry.backup, state.files.get(file.path)!.id);
        removeArtifact(entry, entry.temp, entry.id);
      } catch (recoveryError) {
        failures.push(errorMessage(recoveryError) + (entry.backup ? " (backup: " + entry.backup + ")" : ""));
      }
    }
    for (const [dir, id] of [...created].reverse()) {
      try { checkRoot(root, rootId); if (realpathSync(dir) === dir && identity(lstatSync(dir)) === id) rmdirSync(dir); }
      catch (cleanupError) { failures.push(errorMessage(cleanupError)); }
    }
    if (failures.length) throw new Error(errorMessage(error) + "; rollback incomplete: " + failures.join("; "), { cause: error });
    throw error;
  }
  for (const entry of staged) {
    try {
      removeArtifact(entry, entry.temp, entry.id);
      if (entry.backup) removeArtifact(entry, entry.backup, state.files.get(entry.file.path)!.id);
    } catch (error) { result.warnings.push(errorMessage(error)); }
  }
  return result;
}
