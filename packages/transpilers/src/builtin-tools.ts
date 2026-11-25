import { accessSync, constants } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { resolveAxProbe, resolveVisionOcr, type DriverExecutionContext } from "@everything-connect/drivers";
import { emptyInput, validateConnectPackage, type Capability, type ConnectPackage, type JsonSchema, type SafetyLevel } from "@everything-connect/ir";

const builtinPacks = [
  {
    id: "macos-vision-ocr",
    name: "Apple Vision OCR 识图与坐标定位",
    description: "Built-in Apple Silicon Neural Engine OCR (Chinese + English): extract text and click coordinates from images or live app windows.",
    category: "native-control" as const,
    platform: "darwin" as const,
  },
  {
    id: "macos-media-converter",
    name: "媒体与文档格式转换套件",
    description: "Zero-install macOS image (sips), document (textutil), and audio (afconvert) conversion tools.",
    category: "media-doc" as const,
    platform: "darwin" as const,
  },
  {
    id: "macos-dev-binary",
    name: "macOS 逆向、签名与编译工具集",
    description: "Inspect and convert plists (plutil), app signatures & entitlements (codesign), SDEF dictionaries (sdef), and Mach-O libraries/symbols (otool/nm).",
    category: "reverse-engineering" as const,
    platform: "darwin" as const,
  },
  {
    id: "macos-system-utils",
    name: "macOS 系统检索与截屏工具集",
    description: "Spotlight search (mdfind), silent screenshots (screencapture), system version (sw_vers), and listening port inspection (lsof).",
    category: "system" as const,
    platform: "darwin" as const,
  },
  {
    id: "windows-ui-ocr",
    name: "Windows UIAutomation 与 WinRT OCR 视觉定位",
    description: "Built-in Windows 10/11 UIAutomation control tree & WinRT OcrEngine text/coordinate locator via PowerShell.",
    category: "native-control" as const,
    platform: "win32" as const,
  },
  {
    id: "windows-system-utils",
    name: "Windows 系统进程、端口与信息工具集",
    description: "Zero-install Windows process inspection (tasklist), TCP port mapping (netstat), and system version info (cmd/where).",
    category: "system" as const,
    platform: "win32" as const,
  },
  {
    id: "ec-compiler-suite",
    name: "EverythingConnect 编译与解包工具集",
    description: "Invoke EverythingConnect's own converter, unpacker, and native control verifier through CLI, MCP, ACP, or OpenAPI.",
    category: "compiler" as const,
  },
] as const;

export type BuiltinToolkitId = typeof builtinPacks[number]["id"];
export interface BuiltinToolkitMeta {
  id: BuiltinToolkitId;
  name: string;
  description: string;
  category: "native-control" | "media-doc" | "reverse-engineering" | "system" | "compiler";
  platform?: "darwin" | "win32";
}

export interface BuiltinToolkitOptions {
  id?: string;
  name?: string;
  visionOcrPath?: string;
  cliLaunch?: { command: string; args?: readonly string[] };
}

export interface ToolchainEntry {
  name: string;
  category: "native-bundled" | "compiler" | "reverse-engineering" | "media-doc" | "dev-cli";
  description: string;
  available: boolean;
  path?: string;
}

export interface LocalToolchainReport {
  platform: string;
  bundled: ToolchainEntry[];
  system: ToolchainEntry[];
  builtinPacks: BuiltinToolkitMeta[];
}

export function listBuiltinToolkits(options?: { platform?: string; includeAllPlatforms?: boolean }): BuiltinToolkitMeta[] {
  const activePlatform = options?.platform ?? process.platform;
  return builtinPacks
    .filter(p => options?.includeAllPlatforms || !("platform" in p) || p.platform === activePlatform)
    .map(p => ({ ...p }));
}

export function getBuiltinToolkit(id: string): BuiltinToolkitMeta | undefined {
  return listBuiltinToolkits({ includeAllPlatforms: true }).find(p => p.id === id);
}

const str = (maxLength: number, minLength = 1): JsonSchema => ({ type: "string", minLength, maxLength });
const safeArgPath: JsonSchema = { ...str(4096), pattern: "^(?!-)[^\\u0000-\\u001f\\u007f]+$" };
const objInput = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({
  type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false,
});

function makeCap(id: string, name: string, description: string, safetyLevel: SafetyLevel,
  binary: string, argsTemplate: string[], inputSchema: JsonSchema = emptyInput): Capability {
  return {
    id, name, description, safetyLevel, inputSchema,
    binding: { type: "exec", binary, argsTemplate },
    evidence: [{ layer: "L1-SYSTEM", source: binary, locator: "builtin-toolkit:" + id, confidence: 1, verifiedAt: new Date().toISOString() }],
  };
}

function findExecutableOnPath(name: string): string | undefined {
  const isWin = process.platform === "win32";
  const mode = isWin ? constants.R_OK : constants.X_OK;
  if (name.startsWith("/") || /^[A-Za-z]:[\\/]/.test(name)) {
    try { accessSync(name, mode); return name; } catch { return undefined; }
  }
  const exts = isWin && !/\.[A-Za-z0-9]+$/.test(name)
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  for (const dir of (process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = resolve(dir, name + ext);
      try { accessSync(candidate, mode); return candidate; } catch { /* Try next candidate. */ }
    }
  }
  return undefined;
}

export function inspectLocalToolchain(ctx: DriverExecutionContext = {}): LocalToolchainReport {
  const probeCheck = (name: string, description: string, resolver: () => string): ToolchainEntry => {
    try {
      const bin = resolver();
      return { name, category: "native-bundled", description, available: true, path: bin };
    } catch {
      return { name, category: "native-bundled", description, available: false };
    }
  };
  const bundled: ToolchainEntry[] = [
    probeCheck("ec-ax-probe", "Native macOS Accessibility UI & Menu Bar control binary", () => resolveAxProbe(ctx)),
    probeCheck("ec-vision-ocr", "Native Apple Silicon Vision OCR & window text locator binary", () => resolveVisionOcr(ctx)),
  ];

  const probes: Array<{ name: string; bin: string; category: ToolchainEntry["category"]; description: string }> = [
    { name: "swiftc", bin: "/usr/bin/swiftc", category: "compiler", description: "Apple Swift compiler" },
    { name: "python3", bin: "python3", category: "compiler", description: "Python 3 scripting & automation runtime" },
    { name: "uv", bin: "uv", category: "compiler", description: "Fast Python package & script runner" },
    { name: "sdef", bin: "/usr/bin/sdef", category: "reverse-engineering", description: "macOS AppleScript/JXA dictionary extractor" },
    { name: "osascript", bin: "/usr/bin/osascript", category: "compiler", description: "macOS AppleScript & JXA automation engine" },
    { name: "plutil", bin: "/usr/bin/plutil", category: "reverse-engineering", description: "macOS Property List converter & validator" },
    { name: "codesign", bin: "/usr/bin/codesign", category: "reverse-engineering", description: "macOS code signature & entitlements inspector" },
    { name: "otool", bin: "/usr/bin/otool", category: "reverse-engineering", description: "Mach-O linked frameworks & sections inspector" },
    { name: "nm", bin: "/usr/bin/nm", category: "reverse-engineering", description: "Mach-O exported symbol table reader" },
    { name: "objdump", bin: "/usr/bin/objdump", category: "reverse-engineering", description: "Mach-O Objective-C metadata & disassembler" },
    { name: "sips", bin: "/usr/bin/sips", category: "media-doc", description: "macOS built-in image converter & resizer" },
    { name: "textutil", bin: "/usr/bin/textutil", category: "media-doc", description: "macOS built-in document format converter (docx/rtf/html/txt)" },
    { name: "afconvert", bin: "/usr/bin/afconvert", category: "media-doc", description: "macOS built-in audio format converter" },
    { name: "ffmpeg", bin: "ffmpeg", category: "media-doc", description: "Universal audio/video transcoder" },
    { name: "sqlite3", bin: "/usr/bin/sqlite3", category: "dev-cli", description: "SQLite database CLI" },
    { name: "jq", bin: "jq", category: "dev-cli", description: "Structured JSON query & transformation CLI" },
    { name: "git", bin: "git", category: "dev-cli", description: "Git version control CLI" },
    { name: "gh", bin: "gh", category: "dev-cli", description: "GitHub CLI" },
    { name: "curl", bin: "/usr/bin/curl", category: "dev-cli", description: "HTTP transfer CLI" },
    { name: "mdfind", bin: "/usr/bin/mdfind", category: "dev-cli", description: "macOS Spotlight instant search CLI" },
    { name: "screencapture", bin: "/usr/sbin/screencapture", category: "media-doc", description: "macOS native screen/window capture CLI" },
  ];

  const system: ToolchainEntry[] = probes.map(p => {
    const found = findExecutableOnPath(p.bin);
    return { name: p.name, category: p.category, description: p.description, available: Boolean(found), ...(found ? { path: found } : {}) };
  });

  return { platform: process.platform, bundled, system, builtinPacks: listBuiltinToolkits() };
}

export function materializeBuiltinToolkit(packId: string, options: BuiltinToolkitOptions = {}): ConnectPackage {
  const meta = getBuiltinToolkit(packId);
  if (!meta) throw new Error("Unknown built-in toolkit: " + packId);
  let capabilities: Capability[];

  switch (meta.id) {
    case "macos-vision-ocr": {
      const bin = options.visionOcrPath ?? (() => {
        try { return resolveVisionOcr(); } catch { return join(process.cwd(), "native/macos-vision-ocr/.build/release/ec-vision-ocr"); }
      })();
      capabilities = [
        makeCap("ocr_image", "OCR image file", "Recognize Chinese & English text and pixel coordinates from a local image file.", "read-only",
          bin, ["ocr-image", "--file", "{{file}}", "--lang", "{{lang}}"],
          objInput({ file: safeArgPath, lang: { type: "string", default: "zh-Hans,zh-Hant,en-US", minLength: 2, maxLength: 64 } }, ["file", "lang"])),
        makeCap("ocr_window", "OCR live app window", "Capture a running macOS app window and extract visible text + screen click coordinates.", "read-only",
          bin, ["ocr-window", "--bundle-id", "{{bundleId}}", "--lang", "{{lang}}"],
          objInput({ bundleId: safeArgPath, lang: { type: "string", default: "zh-Hans,zh-Hant,en-US", minLength: 2, maxLength: 64 } }, ["bundleId", "lang"])),
        makeCap("find_text_in_window", "Find text coordinates in live window", "Locate visible text rendered in a running app window (works even on Canvas/Metal/Qt/Electron apps) and return screen (cx, cy) click coordinates.", "read-only",
          bin, ["find-text", "--bundle-id", "{{bundleId}}", "--query", "{{query}}"],
          objInput({ bundleId: safeArgPath, query: str(256) })),
        makeCap("find_text_in_image", "Find text coordinates in image", "Locate matching text bounding boxes inside an image file.", "read-only",
          bin, ["find-text", "--file", "{{file}}", "--query", "{{query}}"],
          objInput({ file: safeArgPath, query: str(256) })),
      ];
      break;
    }
    case "macos-media-converter": {
      capabilities = [
        makeCap("image_info", "Inspect image metadata", "Read image pixel dimensions, format, and color profile via macOS sips.", "read-only",
          "/usr/bin/sips", ["-g", "all", "{{inputFile}}"], objInput({ inputFile: safeArgPath })),
        makeCap("image_convert", "Convert image format", "Convert an image between png, jpeg, tiff, gif, bmp, pdf, or heic using macOS sips.", "mutating",
          "/usr/bin/sips", ["-s", "format", "{{format}}", "{{inputFile}}", "--out", "{{outputFile}}"],
          objInput({ format: { type: "string", enum: ["png", "jpeg", "tiff", "gif", "bmp", "pdf", "heic"] }, inputFile: safeArgPath, outputFile: safeArgPath })),
        makeCap("image_resize", "Resize image proportionally", "Resize an image so its largest dimension matches maxPixels via macOS sips.", "mutating",
          "/usr/bin/sips", ["-Z", "{{maxPixels}}", "{{inputFile}}", "--out", "{{outputFile}}"],
          objInput({ maxPixels: { type: "integer", minimum: 16, maximum: 16384 }, inputFile: safeArgPath, outputFile: safeArgPath })),
        makeCap("document_convert", "Convert document format", "Convert local documents between txt, html, rtf, doc, docx, odt, and webarchive via macOS textutil.", "mutating",
          "/usr/bin/textutil", ["-convert", "{{format}}", "-output", "{{outputFile}}", "{{inputFile}}"],
          objInput({ format: { type: "string", enum: ["txt", "html", "rtf", "doc", "docx", "odt", "webarchive"] }, inputFile: safeArgPath, outputFile: safeArgPath })),
        makeCap("audio_convert", "Convert audio format", "Convert local audio files (m4a/wav/aiff/caf) via macOS afconvert.", "mutating",
          "/usr/bin/afconvert", ["-f", "{{format}}", "{{inputFile}}", "{{outputFile}}"],
          objInput({ format: { type: "string", enum: ["m4af", "WAVE", "AIFF", "caff"] }, inputFile: safeArgPath, outputFile: safeArgPath })),
      ];
      break;
    }
    case "macos-dev-binary": {
      capabilities = [
        makeCap("plist_to_json", "Convert Plist to JSON", "Convert any binary or XML macOS .plist file to JSON on stdout via plutil.", "read-only",
          "/usr/bin/plutil", ["-convert", "json", "-o", "-", "{{plistPath}}"], objInput({ plistPath: safeArgPath })),
        makeCap("plist_lint", "Validate Plist syntax", "Validate a macOS .plist file via plutil -lint.", "read-only",
          "/usr/bin/plutil", ["-lint", "{{plistPath}}"], objInput({ plistPath: safeArgPath })),
        makeCap("inspect_codesign", "Inspect app code signature", "Inspect macOS code signature details for an .app bundle or Mach-O binary.", "read-only",
          "/usr/bin/codesign", ["-dv", "--verbose=2", "{{targetPath}}"], objInput({ targetPath: safeArgPath })),
        makeCap("inspect_entitlements", "Extract app entitlements", "Extract declared macOS sandbox & capability entitlements from a signed app or binary.", "read-only",
          "/usr/bin/codesign", ["-d", "--entitlements", ":-", "{{targetPath}}"], objInput({ targetPath: safeArgPath })),
        makeCap("extract_sdef", "Extract AppleScript SDEF", "Extract the AppleScript/JXA scripting dictionary XML from a macOS .app bundle.", "read-only",
          "/usr/bin/sdef", ["{{appPath}}"], objInput({ appPath: safeArgPath })),
        makeCap("inspect_macho_libs", "Inspect Mach-O linked libraries", "List dynamic libraries and frameworks linked by a Mach-O executable via otool -L.", "read-only",
          "/usr/bin/otool", ["-L", "{{binaryPath}}"], objInput({ binaryPath: safeArgPath })),
        makeCap("inspect_macho_symbols", "List Mach-O exported symbols", "List exported global symbols of a Mach-O binary via nm -gU -j.", "read-only",
          "/usr/bin/nm", ["-gU", "-j", "{{binaryPath}}"], objInput({ binaryPath: safeArgPath })),
      ];
      break;
    }
    case "macos-system-utils": {
      capabilities = [
        makeCap("macos_version", "Read macOS version", "Read macOS product name, version, and build number via sw_vers.", "read-only",
          "/usr/bin/sw_vers", []),
        makeCap("spotlight_search", "Spotlight file search", "Search local files in a directory instantly via macOS Spotlight mdfind.", "read-only",
          "/usr/bin/mdfind", ["-onlyin", "{{dir}}", "{{query}}"], objInput({ dir: safeArgPath, query: str(256) })),
        makeCap("list_listening_ports", "List local listening TCP ports", "List listening TCP sockets via lsof.", "read-only",
          "/usr/sbin/lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"]),
        makeCap("capture_screen", "Capture screenshot", "Capture the current screen silently to an image file via screencapture.", "mutating",
          "/usr/sbin/screencapture", ["-x", "{{outputFile}}"], objInput({ outputFile: safeArgPath })),
      ];
      break;
    }
    case "windows-ui-ocr": {
      const probeScript = options.visionOcrPath ?? (() => {
        try { return resolveVisionOcr(); } catch { return join(process.cwd(), "native/windows-uia-probe/ec-win-probe.ps1"); }
      })();
      const psArgs = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", probeScript];
      capabilities = [
        makeCap("list_windows_apps", "List running Windows GUI apps", "Enumerate running Windows desktop applications with main window handles and PIDs.", "read-only",
          "powershell.exe", [...psArgs, "list-apps"]),
        makeCap("ocr_image", "OCR image file (WinRT)", "Recognize text and pixel coordinates from an image file using Windows.Media.Ocr.OcrEngine.", "read-only",
          "powershell.exe", [...psArgs, "ocr-image", "--file", "{{file}}"], objInput({ file: safeArgPath })),
        makeCap("ocr_window", "OCR live Windows window", "Capture a running Windows app window and extract visible text + screen click coordinates.", "read-only",
          "powershell.exe", [...psArgs, "ocr-window", "--bundle-id", "{{bundleId}}"], objInput({ bundleId: safeArgPath })),
        makeCap("find_text_in_window", "Find text coordinates in Windows window", "Locate visible text in a running Windows app window and return screen (cx, cy) click coordinates.", "read-only",
          "powershell.exe", [...psArgs, "find-text", "--bundle-id", "{{bundleId}}", "--query", "{{query}}"], objInput({ bundleId: safeArgPath, query: str(256) })),
      ];
      break;
    }
    case "windows-system-utils": {
      capabilities = [
        makeCap("list_processes", "List running Windows processes", "List active Windows processes in CSV format via tasklist.exe.", "read-only",
          "tasklist.exe", ["/FO", "CSV", "/NH"]),
        makeCap("list_listening_ports", "List Windows TCP listening ports", "Inspect local TCP sockets and owning PIDs via netstat.exe.", "read-only",
          "netstat.exe", ["-ano", "-p", "TCP"]),
        makeCap("where_binary", "Locate executable on Windows PATH", "Resolve the full path of a command on Windows PATH via where.exe.", "read-only",
          "where.exe", ["{{name}}"], objInput({ name: str(128) })),
      ];
      break;
    }
    case "ec-compiler-suite": {
      const launch = options.cliLaunch ?? { command: "ec" };
      const prefix = [...(launch.args ?? [])];
      capabilities = [
        makeCap("convert_software", "Convert any software", "Auto-detect and convert any app, CLI, OpenAPI/Swagger, HAR, Postman, cURL, script, SQLite, or Plist into ConnectIR.", "mutating",
          launch.command, [...prefix, "convert", "{{target}}", "--save", "--replace", "--json"], objInput({ target: safeArgPath })),
        makeCap("unpack_software", "Unpack software workspace", "Unpack an app/ASAR into ConnectIR, SKILL.md, OpenAPI, menus, unpacked sources, and standalone bundle.", "mutating",
          launch.command, [...prefix, "unpack", "{{target}}", "--out", "{{outDir}}", "--json"], objInput({ target: safeArgPath, outDir: safeArgPath })),
        makeCap("verify_native_control", "Verify native app control", "Verify live macOS Accessibility native control readiness on a target application.", "read-only",
          launch.command, [...prefix, "control", "verify", "{{target}}", "--json"], objInput({ target: safeArgPath })),
        makeCap("compile_har", "Compile HAR archive to ConnectIR", "Compile a browser/Charles/Proxyman .har archive into a secret-stripped ConnectIR HTTP package.", "mutating",
          launch.command, [...prefix, "tool", "har", "{{harFile}}", "--save", "--json"], objInput({ harFile: safeArgPath })),
        makeCap("compile_postman", "Compile Postman Collection to ConnectIR", "Compile a Postman v2.0/v2.1 JSON collection into a ConnectIR HTTP package.", "mutating",
          launch.command, [...prefix, "tool", "postman", "{{collectionFile}}", "--save", "--json"], objInput({ collectionFile: safeArgPath })),
      ];
      break;
    }
  }

  return validateConnectPackage({
    irVersion: "1.0",
    id: options.id ?? meta.id,
    name: options.name ?? meta.name,
    version: "1.0.0",
    description: meta.description,
    sourceType: "custom",
    sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities,
  });
}
