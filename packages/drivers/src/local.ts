import { accessSync, constants } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inputValue, interpolateArgs, interpolateString, scalarText,
  type Binding, type Capability, type Inputs, type JsonSchema } from "@everything-connect/ir";
import { deadline, runFile, untilAborted, type DriverExecutionContext, type DriverOutcome } from "./core.js";
import { protectBatchInvocation } from "./batch-script.js";
import { javascriptWithInputs } from "./network.js";
import { MachOInspectorDriverPlugin, PeInspectorDriverPlugin } from "./l4-plugins.js";

function lastPrefixedPayload(text: string, prefix: string): string | undefined {
  for (let end = text.length; end > 0;) {
    const newline = text.lastIndexOf("\n", end - 1);
    const start = newline === -1 && text.charCodeAt(0) === 0xfeff ? 1 : newline + 1;
    const lineEnd = end < text.length && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
    if (prefix.length <= lineEnd - start && text.startsWith(prefix, start)) return text.slice(start + prefix.length, lineEnd);
    if (newline === -1) break;
    end = newline;
  }
  return undefined;
}

export class ExecDriver {
  async execute(binding: Binding<"exec">, input: Inputs, ctx: DriverExecutionContext, schema?: JsonSchema): Promise<DriverOutcome> {
    const tempParam = binding.tempDirUrlParam;
    if (tempParam && Object.hasOwn(input, tempParam)) throw new Error("Reserved temporary directory parameter: " + tempParam);
    const render = (tempUrl: string) => protectBatchInvocation(interpolateArgs(binding.argsTemplate,
      tempParam ? { ...input, [tempParam]: tempUrl } : input, schema));
    const args = render("file:///EC_TEMP_DIR");
    const binBase = basename(binding.binary);
    const isPosixShell = /^(?:ba|da|z|k|tc|c|fi)?sh$/i.test(binBase) &&
      args.some(arg => /^-[a-z]*c[a-z]*$/i.test(arg));
    const isCmdShell = /^cmd(?:\.exe)?$/i.test(binBase) &&
      args.some(arg => /^\/[ck]/i.test(arg));
    const isPwshCommand = /^(?:pwsh|powershell)(?:\.exe)?$/i.test(binBase) &&
      args.some(arg => /^-(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?|e(?:c|n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)$/i.test(arg));
    if (isPosixShell || isCmdShell || isPwshCommand) {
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
        { ...ctx, cwd, stdin, stdoutEncoding: binding.stdoutEncoding, strictStdout: !!binding.jsonOutputPrefix, env: binding.env ? { ...process.env, ...binding.env } : undefined });
      if (!result.ok || !binding.jsonOutputPrefix) return result;
      const prefix = binding.jsonOutputPrefix;
      const payload = lastPrefixedPayload(result.rawText ?? "", prefix);
      try {
        if (payload !== undefined) return { ...result, output: JSON.parse(payload) };
      } catch { /* Report malformed structured output as a driver failure. */ }
      return { ...result, ok: false, output: null, errorKind: "malformed_output", error: "Subprocess did not return valid JSON with prefix " + prefix };
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true });
    }
  }
}

const probeRelative = "native/macos-ax-probe/.build/release/ec-ax-probe";
const ocrRelative = "native/macos-vision-ocr/.build/release/ec-vision-ocr";
const winProbeRelative = "native/windows-uia-probe/ec-win-probe.ps1";

function checkProbeFile(candidate: string): boolean {
  try {
    const mode = process.platform === "win32" || candidate.toLowerCase().endsWith(".ps1") ? constants.R_OK : constants.X_OK;
    accessSync(candidate, mode);
    return true;
  } catch {
    return false;
  }
}

function findBundledNativeBinary(explicit: string | undefined, binaryName: string, repoRelative: string, ctx: DriverExecutionContext): string | undefined {
  if (explicit) {
    const bin = resolve(ctx.cwd ?? process.cwd(), explicit);
    const mode = process.platform === "win32" || bin.toLowerCase().endsWith(".ps1") ? constants.R_OK : constants.X_OK;
    accessSync(bin, mode);
    return bin;
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const directCandidates = [
    join(moduleDir, "..", "bin", binaryName),
    join(moduleDir, "bin", binaryName),
    join(homedir(), ".econnect", "bin", binaryName),
  ];
  for (const candidate of directCandidates) {
    if (checkProbeFile(candidate)) return candidate;
  }
  for (const root of [moduleDir, ctx.cwd ?? process.cwd()]) {
    let dir = resolve(root);
    for (;;) {
      for (const rel of [repoRelative, join("bin", binaryName)]) {
        const bin = join(dir, rel);
        if (checkProbeFile(bin)) return bin;
      }
      const parent = dirname(dir);
      if (dir === parent) break;
      dir = parent;
    }
  }
  return undefined;
}

function runNativeProbeFile(probePath: string, args: readonly string[], ctx: DriverExecutionContext): Promise<DriverOutcome> {
  if (probePath.toLowerCase().endsWith(".ps1")) {
    const psBin = process.env.EC_POWERSHELL_BINARY ?? (process.platform === "win32" ? "powershell.exe" : "pwsh");
    return runFile(psBin, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", probePath, ...args], ctx);
  }
  return runFile(probePath, args, ctx);
}

export function resolveAxProbe(ctx: DriverExecutionContext = {}): string {
  const isWin = process.platform === "win32";
  const found = findBundledNativeBinary(
    ctx.axProbeBinaryPath ?? process.env.EC_AX_PROBE_PATH,
    isWin ? "ec-win-probe.ps1" : "ec-ax-probe",
    isWin ? winProbeRelative : probeRelative,
    ctx,
  );
  if (found) return found;
  throw new Error(isWin
    ? "ec-win-probe.ps1 was not found; run pnpm run build:native or set EC_AX_PROBE_PATH"
    : "ec-ax-probe was not found; run pnpm run build:native or set EC_AX_PROBE_PATH");
}

export function resolveVisionOcr(ctx: DriverExecutionContext = {}): string {
  const isWin = process.platform === "win32";
  const found = findBundledNativeBinary(
    ctx.visionOcrBinaryPath ?? process.env.EC_VISION_OCR_PATH,
    isWin ? "ec-win-probe.ps1" : "ec-vision-ocr",
    isWin ? winProbeRelative : ocrRelative,
    ctx,
  );
  if (found) return found;
  throw new Error(isWin
    ? "ec-win-probe.ps1 was not found; run pnpm run build:native or set EC_VISION_OCR_PATH"
    : "ec-vision-ocr was not found; run pnpm run build:native or set EC_VISION_OCR_PATH");
}

export interface VisionOcrBlock { text: string; confidence: number; x: number; y: number; width: number; height: number; cx: number; cy: number }
export interface VisionOcrResult {
  source: string; width: number; height: number; windowX?: number; windowY?: number;
  pixelWidth?: number; pixelHeight?: number; count: number; text: string; blocks: VisionOcrBlock[];
}
export interface VisionFindResult { source: string; query: string; count: number; matches: VisionOcrBlock[] }

export async function runVisionOcr<T = VisionOcrResult>(
  command: "ocr-image" | "ocr-window" | "find-text",
  args: readonly string[],
  ctx: DriverExecutionContext = {},
): Promise<DriverOutcome & { output: T | null }> {
  if (ctx.dryRun) return { ok: true, output: null };
  const result = await runNativeProbeFile(resolveVisionOcr(ctx), [command, ...args], ctx);
  const payload = result.output as { ok?: boolean; error?: string; data?: T } | null;
  const ok = result.ok && payload?.ok === true;
  return { ...result, ok, output: payload?.data ?? null,
    error: ok ? undefined : payload?.error ?? result.error ?? "Vision OCR returned invalid JSON" };
}

export interface RunningApp { bundleId: string; name: string; pid: number; bundlePath?: string }
export interface AxNode {
  role: string; subrole?: string; title?: string; descriptionText?: string; identifier?: string;
  valuePreview?: string; actions: string[]; selectorPath: string; children: AxNode[];
}

export function isValidAxSelector(selector: string): boolean {
  return selector.split("/").every(segment => {
    const match = /^AX[A-Za-z0-9_]+(?:\[([0-9]+)\]|\[@(?:id|title|desc)='([^/'\r\n\0]+)'\])?$/.exec(segment);
    return match?.[0] === segment && (match[1] === undefined || Number.isSafeInteger(Number(match[1])));
  });
}

export interface AxMenuEntry { path: string; title: string; enabled: boolean; shortcut?: string }
export interface AxMenuDump { bundleId: string; count: number; items: AxMenuEntry[] }

export type ProbeCommand = "check-permission" | "list-apps" | "dump" | "dump-menus" | "perform" | "click-point" | "type-point";
export async function runAxProbe<T>(command: ProbeCommand, args: readonly string[],
  ctx: DriverExecutionContext = {}): Promise<DriverOutcome & { output: T | null }> {
  if (ctx.dryRun) return { ok: true, output: null };
  const result = await runNativeProbeFile(resolveAxProbe(ctx), [command, ...args], ctx);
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

export interface SdefInputMapping { key: string; term?: string; kind?: "scalar" | "file" | "enum" }
const safeEnumTerm = /^[A-Za-z][A-Za-z0-9_]*(?: [A-Za-z][A-Za-z0-9_]*)*$/;
function prepareAppleScript(template: string, args: Inputs, schema?: JsonSchema): string {
  const definitions = new Map<string, string>();
  function assign(value: unknown, key: string, kind: SdefInputMapping["kind"] = "scalar") {
    if (kind === "enum") {
      const literal = scalarText(value);
      if (!safeEnumTerm.test(literal)) throw new Error("Invalid AppleScript enumerator value");
      return literal;
    }
    const name = definitions.get(key)?.split(" ")[1] ?? "ecParam" + definitions.size;
    const expr = kind === "file" ? "POSIX file " + appleLiteral(scalarText(value)) : appleLiteral(value);
    definitions.set(key, "set " + name + " to " + expr);
    return name;
  }
  const mapping = schema?.["x-ec-sdef"] as unknown as SdefInputMapping[] | undefined;
  const mapped = mapping?.flatMap(({ key, term, kind }) => {
    if (term && !/^[A-Za-z][A-Za-z0-9_]*(?: [A-Za-z][A-Za-z0-9_]*)*$/.test(term)) {
      throw new Error("Invalid AppleScript term");
    }
    return Object.hasOwn(args, key) && args[key] !== undefined ? [(term ? term + " " : "") + assign(args[key], key, kind)] : [];
  }) ?? [];
  const source = interpolateString(template.replace("{{...sdef}}", mapped.join(" ")), args, (v, k) => assign(v, k));
  return [...definitions.values(), source].join("\n");
}

function bestOcrMatch(matches: readonly VisionOcrBlock[], query: string): VisionOcrBlock | undefined {
  if (!matches.length) return undefined;
  const needle = query.trim().toLowerCase();
  return [...matches].sort((a, b) => {
    const aExact = a.text.trim().toLowerCase() === needle ? 1 : 0;
    const bExact = b.text.trim().toLowerCase() === needle ? 1 : 0;
    if (aExact !== bExact) return bExact - aExact;
    return b.confidence - a.confidence;
  })[0];
}

export class OsAutomationDriver {
  openUrl(url: string, ctx: DriverExecutionContext = {}): Promise<DriverOutcome> {
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /[\r\n\0]/.test(url)) throw new Error("Invalid URL to open");
    if (process.platform === "win32") {
      return new ExecDriver().execute({ type: "exec", binary: "rundll32.exe", argsTemplate: ["url.dll,FileProtocolHandler", url] }, {}, ctx);
    }
    if (process.platform === "linux") {
      return new ExecDriver().execute({ type: "exec", binary: "xdg-open", argsTemplate: [url] }, {}, ctx);
    }
    return new ExecDriver().execute({ type: "exec", binary: "/usr/bin/open", argsTemplate: ["-g", url] }, {}, ctx);
  }

  async execute(binding: Binding<"applescript" | "os-ax">, args: Inputs, ctx: DriverExecutionContext,
    schema?: JsonSchema): Promise<DriverOutcome> {
    if (binding.type === "applescript") {
      const script = binding.language === "jxa" ? javascriptWithInputs(binding.scriptTemplate, args, false) :
        prepareAppleScript(binding.scriptTemplate, args, schema);
      if (ctx.dryRun) return { ok: true, output: { binary: "/usr/bin/osascript", language: binding.language } };
      if (process.platform !== "darwin") {
        return { ok: false, output: null, errorKind: "driver_error", error: "AppleScript/JXA execution requires macOS" };
      }
      const appleCtx = ctx.timeoutMs !== undefined ? ctx : { ...ctx, timeoutMs: 12_000 };
      const outcome = await runFile("/usr/bin/osascript", [
        ...(binding.language === "jxa" ? ["-l", "JavaScript"] : []), "-e", script,
      ], appleCtx);
      if (!outcome.ok && (outcome.errorKind === "timeout" || /-1743\b|Not authorized to send Apple events/i.test(outcome.error ?? ""))) {
        return {
          ...outcome,
          error: (outcome.error ?? "AppleEvents failed") +
            " — macOS Automation TCC permission or a modal dialog in the target app blocked AppleEvents; use 'ax-*' or 'ocr-*' capabilities when UI-gated.",
        };
      }
      return outcome;
    }

    // Vision OCR + Native CGEvent Coordinate Fusion (works on Flutter/Qt/CEF/Canvas/Metal windows with 0 AX nodes)
    if (binding.action === "OCRReadWindow" || binding.action === "OCRClickText" || binding.action === "OCRFillText") {
      const lang = binding.langParam && Object.hasOwn(args, binding.langParam)
        ? scalarText(inputValue(args, binding.langParam)) : undefined;
      const query = binding.queryParam
        ? scalarText(inputValue(args, binding.queryParam))
        : binding.staticValue;
      const value = binding.valueParam
        ? scalarText(inputValue(args, binding.valueParam))
        : undefined;

      if (ctx.dryRun) {
        return {
          ok: true,
          output: {
            bundleId: binding.bundleId,
            action: binding.action,
            engine: "vision-ocr",
            ...(query !== undefined ? { query } : {}),
          },
        };
      }

      if (binding.action === "OCRReadWindow") {
        return runVisionOcr("ocr-window", [
          "--bundle-id", binding.bundleId,
          ...(lang ? ["--lang", lang] : []),
        ], { ...ctx, timeoutMs: Math.max(ctx.timeoutMs ?? 0, 20_000) });
      }

      if (!query || !query.trim()) throw new Error(`${binding.action} requires a non-empty text query`);
      const found = await runVisionOcr<VisionFindResult>("find-text", [
        "--bundle-id", binding.bundleId,
        "--query", query,
        ...(lang ? ["--lang", lang] : []),
      ], { ...ctx, timeoutMs: Math.max(ctx.timeoutMs ?? 0, 20_000) });
      if (!found.ok || !found.output) {
        return { ok: false, output: null, errorKind: found.errorKind ?? "driver_error", error: found.error ?? "Vision OCR window capture failed" };
      }
      const winner = bestOcrMatch(found.output.matches, query);
      if (!winner) {
        return { ok: false, output: found.output, errorKind: "driver_error", error: `OCR_TEXT_NOT_FOUND: '${query}' not visible in ${binding.bundleId}` };
      }
      if (binding.action === "OCRClickText") {
        const clicked = await runAxProbe("click-point", [
          "--bundle-id", binding.bundleId, "--x", String(winner.cx), "--y", String(winner.cy),
        ], ctx);
        return {
          ...clicked,
          output: clicked.ok ? { bundleId: binding.bundleId, action: binding.action, matchedText: winner.text, confidence: winner.confidence, cx: winner.cx, cy: winner.cy } : null,
        };
      }
      if (value === undefined) throw new Error("OCRFillText requires a text value");
      const typed = await runAxProbe("type-point", [
        "--bundle-id", binding.bundleId, "--x", String(winner.cx), "--y", String(winner.cy), "--value", value,
      ], ctx);
      return {
        ...typed,
        output: typed.ok ? { bundleId: binding.bundleId, action: binding.action, matchedText: winner.text, cx: winner.cx, cy: winner.cy, length: value.length } : null,
      };
    }

    const selectorPath = binding.selectorPath.includes("{{")
      ? interpolateString(binding.selectorPath, args)
      : binding.selectorPath;
    if (!isValidAxSelector(selectorPath)) throw new Error("Invalid AX selector syntax");
    const params = ["--bundle-id", binding.bundleId, "--selector", selectorPath, "--action", binding.action];
    if (binding.queryParam) params.push("--query", scalarText(inputValue(args, binding.queryParam)));
    if (binding.staticValue !== undefined) params.push("--value", binding.staticValue);
    else if (binding.valueParam) params.push("--value", scalarText(inputValue(args, binding.valueParam)));
    if (binding.timeoutParam && Object.hasOwn(args, binding.timeoutParam)) {
      params.push("--timeout-ms", scalarText(inputValue(args, binding.timeoutParam)));
    }
    if (ctx.dryRun) return { ok: true, output: { bundleId: binding.bundleId, action: binding.action, selector: selectorPath,
      ...(binding.staticValue !== undefined ? { value: binding.staticValue } : {}) } };
    const axResult = await runAxProbe("perform", params, ctx);
    // Automatic OCR visual fallback when AXClickText finds an empty/canvas AX tree on a custom-rendered GUI app!
    if (!axResult.ok && binding.action === "AXClickText" && binding.queryParam &&
        /AX_TEXT_NOT_FOUND|AX_CLICK_TEXT_EMPTY_TREE/i.test(axResult.error ?? "")) {
      const query = scalarText(inputValue(args, binding.queryParam));
      const ocrFallback = await this.execute({ ...binding, action: "OCRClickText" }, { ...args, [binding.queryParam]: query }, ctx, schema)
        .catch(() => undefined);
      if (ocrFallback?.ok) {
        return {
          ...ocrFallback,
          output: { ...(ocrFallback.output as Record<string, unknown>), method: "VisionOCR+CGEventFallback" },
        };
      }
    }
    return axResult;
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
  constructor(builtIns = true) {
    if (builtIns) {
      this.register(new MachOInspectorDriverPlugin());
      this.register(new PeInspectorDriverPlugin());
    }
  }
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
