import { accessSync, constants } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inputValue, interpolateArgs, interpolateString, scalarText,
  type Binding, type Capability, type Inputs, type JsonSchema } from "@everything-connect/ir";
import { deadline, runFile, untilAborted, type DriverExecutionContext, type DriverOutcome } from "./core.js";
import { javascriptWithInputs } from "./network.js";
import { MachOInspectorDriverPlugin } from "./l4-plugins.js";

export class ExecDriver {
  async execute(binding: Binding<"exec">, input: Inputs, ctx: DriverExecutionContext, schema?: JsonSchema): Promise<DriverOutcome> {
    const tempParam = binding.tempDirUrlParam;
    if (tempParam && Object.hasOwn(input, tempParam)) throw new Error("Reserved temporary directory parameter: " + tempParam);
    const render = (tempUrl: string) => interpolateArgs(binding.argsTemplate,
      tempParam ? { ...input, [tempParam]: tempUrl } : input, schema);
    const args = render("file:///EC_TEMP_DIR");
    if (/^(?:ba|da|z|k|tc|c|fi)?sh$|^(?:cmd|pwsh|powershell)(?:\.exe)?$/i.test(basename(binding.binary)) &&
      args.some(arg => /^-(?:[a-z]*c[a-z]*|command|encodedcommand)$|^\/[ck]$/i.test(arg))) {
      throw new Error("Shell command-string execution is not supported by the exec driver");
    }
    const cwd = binding.cwd ? resolve(ctx.cwd ?? process.cwd(), binding.cwd) : ctx.cwd;
    const stdin = binding.stdinParam === undefined ? undefined : inputValue(input, binding.stdinParam);
    if (stdin !== undefined && (typeof stdin !== "string" || Buffer.byteLength(stdin) > 1024 * 1024)) {
      throw new Error("Subprocess stdin must be a string of at most 1 MiB");
    }
    if (ctx.dryRun) return { ok: true, output: { binary: binding.binary, args, cwd,
      ...(stdin === undefined ? {} : { stdinParam: binding.stdinParam }) } };
    ctx.signal?.throwIfAborted();
    const tempDir = tempParam ? await mkdtemp(join(tmpdir(), "ec-exec-")) : undefined;
    try {
      const result = await runFile(binding.binary, tempDir ? render(pathToFileURL(tempDir).href) : args,
        { ...ctx, cwd, stdin, env: binding.env ? { ...process.env, ...binding.env } : undefined });
      if (!result.ok || !binding.jsonOutputPrefix) return result;
      const prefix = binding.jsonOutputPrefix;
      const line = result.rawText?.split(/\r?\n/).reverse().find(entry => entry.startsWith(prefix));
      try {
        if (line !== undefined) return { ...result, output: JSON.parse(line.slice(prefix.length)) };
      } catch { /* Report malformed structured output as a driver failure. */ }
      return { ...result, ok: false, output: null, error: "Subprocess did not return valid JSON with prefix " + prefix };
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true });
    }
  }
}

const probeRelative = "native/macos-ax-probe/.build/release/ec-ax-probe";
export function resolveAxProbe(ctx: DriverExecutionContext = {}): string {
  const explicit = ctx.axProbeBinaryPath ?? process.env.EC_AX_PROBE_PATH;
  if (explicit) {
    const bin = resolve(ctx.cwd ?? process.cwd(), explicit);
    accessSync(bin, constants.X_OK);
    return bin;
  }
  for (const root of [dirname(fileURLToPath(import.meta.url)), ctx.cwd ?? process.cwd()]) {
    let dir = resolve(root);
    for (;;) {
      const bin = join(dir, probeRelative);
      try { accessSync(bin, constants.X_OK); return bin; } catch { /* Try an ancestor. */ }
      const parent = dirname(dir);
      if (dir === parent) break;
      dir = parent;
    }
  }
  throw new Error("ec-ax-probe was not found; run pnpm run build:native or set EC_AX_PROBE_PATH");
}

export interface RunningApp { bundleId: string; name: string; pid: number; bundlePath?: string }
export interface AxNode {
  role: string; subrole?: string; title?: string; descriptionText?: string; identifier?: string;
  valuePreview?: string; actions: string[]; selectorPath: string; children: AxNode[];
}

export function isValidAxSelector(selector: string): boolean {
  return selector.split("/").every(segment => {
    const match = /^AX[A-Za-z0-9_]+(?:\[([0-9]+)\]|\[@(?:id|title)='([^/'\r\n\0]+)'\])?$/.exec(segment);
    return match?.[0] === segment && (match[1] === undefined || Number.isSafeInteger(Number(match[1])));
  });
}

type ProbeCommand = "check-permission" | "list-apps" | "dump" | "perform";
export async function runAxProbe<T>(command: ProbeCommand, args: readonly string[],
  ctx: DriverExecutionContext = {}): Promise<DriverOutcome & { output: T | null }> {
  if (ctx.dryRun) return { ok: true, output: null };
  const result = await runFile(resolveAxProbe(ctx), [command, ...args], ctx);
  const payload = result.output as { ok?: boolean; error?: string; data?: T } | null;
  const ok = result.ok && payload?.ok === true;
  return { ...result, ok, output: payload?.data ?? null,
    error: ok ? undefined : payload?.error ?? result.error ?? "AX probe returned invalid JSON" };
}

function appleLiteral(value: unknown): string {
  if (value === null) return "missing value";
  if (Array.isArray(value)) return "{" + value.map(appleLiteral).join(", ") + "}";
  if (typeof value === "string") {
    if (value.includes("\0")) throw new Error("AppleScript strings cannot contain NUL");
    return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
      .replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t") + '"';
  }
  return scalarText(value);
}

export function quoteAppleScript(value: string): string { return appleLiteral(value); }

export interface SdefInputMapping { key: string; term?: string }
function prepareAppleScript(template: string, args: Inputs, schema?: JsonSchema): string {
  const definitions = new Map<string, string>();
  function assign(value: unknown, key: string) {
    const name = definitions.get(key)?.split(" ")[1] ?? "ecParam" + definitions.size;
    definitions.set(key, "set " + name + " to " + appleLiteral(value));
    return name;
  }
  const mapping = schema?.["x-ec-sdef"] as unknown as SdefInputMapping[] | undefined;
  const mapped = mapping?.flatMap(({ key, term }) => {
    if (term && !/^[A-Za-z][A-Za-z0-9_]*(?: [A-Za-z][A-Za-z0-9_]*)*$/.test(term)) {
      throw new Error("Invalid AppleScript term");
    }
    return Object.hasOwn(args, key) ? [(term ? term + " " : "") + assign(args[key], key)] : [];
  }) ?? [];
  const source = interpolateString(template.replace("{{...sdef}}", mapped.join(" ")), args, assign);
  return [...definitions.values(), source].join("\n");
}

export class OsAutomationDriver {
  openUrl(url: string, ctx: DriverExecutionContext = {}): Promise<DriverOutcome> {
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /[\r\n\0]/.test(url)) throw new Error("Invalid URL to open");
    return new ExecDriver().execute({ type: "exec", binary: "/usr/bin/open", argsTemplate: ["-g", url] }, {}, ctx);
  }

  async execute(binding: Binding<"applescript" | "os-ax">, args: Inputs, ctx: DriverExecutionContext,
    schema?: JsonSchema): Promise<DriverOutcome> {
    if (binding.type === "applescript") {
      const script = binding.language === "jxa" ? javascriptWithInputs(binding.scriptTemplate, args, false) :
        prepareAppleScript(binding.scriptTemplate, args, schema);
      if (ctx.dryRun) return { ok: true, output: { binary: "/usr/bin/osascript", language: binding.language } };
      return runFile("/usr/bin/osascript", [
        ...(binding.language === "jxa" ? ["-l", "JavaScript"] : []), "-e", script,
      ], ctx);
    }
    if (!isValidAxSelector(binding.selectorPath)) throw new Error("Invalid AX selector syntax");
    const params = ["--bundle-id", binding.bundleId, "--selector", binding.selectorPath, "--action", binding.action];
    if (binding.valueParam) params.push("--value", scalarText(inputValue(args, binding.valueParam)));
    if (ctx.dryRun) return { ok: true, output: { bundleId: binding.bundleId, action: binding.action, selector: binding.selectorPath } };
    return runAxProbe("perform", params, ctx);
  }
}

export type ScriptHook = (args: Inputs, ctx: DriverExecutionContext) => unknown | Promise<unknown>;
export class ScriptHookDriver {
  async execute(binding: Binding<"script">, args: Inputs, ctx: DriverExecutionContext): Promise<DriverOutcome> {
    const file = isAbsolute(binding.entryFile) ? binding.entryFile : resolve(ctx.cwd ?? process.cwd(), binding.entryFile);
    if (![".mjs", ".js"].includes(extname(file))) throw new Error("A script hook must be a .mjs or .js module");
    const name = binding.exportFunction ?? "default";
    if (ctx.dryRun) return { ok: true, output: { entryFile: file, exportFunction: name } };
    const signal = deadline(ctx);
    signal.throwIfAborted();
    const module = await untilAborted(import(pathToFileURL(file).href), signal) as Record<string, unknown>;
    const hook = module[name];
    if (!Object.hasOwn(module, name) || typeof hook !== "function") throw new Error("Script export is not a function: " + name);
    signal.throwIfAborted();
    return { ok: true, output: await untilAborted(Promise.resolve((hook as ScriptHook)(args, { ...ctx, signal })), signal) };
  }
}

export interface L4ReverseDriverPlugin {
  readonly id: string;
  execute(binding: Binding<"l4-hook">, args: Inputs, ctx: DriverExecutionContext,
    capability: Capability): Promise<DriverOutcome>;
}
export class L4PluginRegistry {
  private readonly plugins = new Map<string, L4ReverseDriverPlugin>();
  constructor(builtIns = true) { if (builtIns) this.register(new MachOInspectorDriverPlugin()); }
  get(id: string): L4ReverseDriverPlugin | undefined { return this.plugins.get(id); }
  register(plugin: L4ReverseDriverPlugin): () => void {
    if (!plugin.id || this.plugins.has(plugin.id)) throw new Error("Missing or duplicate L4 plugin ID: " + plugin.id);
    const id = plugin.id;
    this.plugins.set(id, plugin);
    return () => { if (this.plugins.get(id) === plugin) this.plugins.delete(id); };
  }
}
export class L4HookDriver {
  constructor(private readonly registry: L4PluginRegistry) {}
  async execute(binding: Binding<"l4-hook">, args: Inputs, ctx: DriverExecutionContext,
    capability: Capability): Promise<DriverOutcome> {
    if (ctx.dryRun) return { ok: true, output: { pluginId: binding.pluginId, symbolOrOffset: binding.symbolOrOffset } };
    const plugin = this.registry.get(binding.pluginId);
    if (!plugin) throw new Error("No L4 plugin mounted for '" + binding.pluginId + "'; register it explicitly before execution");
    const signal = deadline(ctx);
    signal.throwIfAborted();
    return untilAborted(plugin.execute(binding, args, { ...ctx, signal }, capability), signal);
  }
}
