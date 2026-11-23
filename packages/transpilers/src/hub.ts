import { resolve } from "node:path";
import { inspectSqliteDatabase, sqliteTableCapabilities } from "@everything-connect/drivers";
import { emptyInput, validateConnectPackage, type Capability, type ConnectPackage, type JsonSchema, type SafetyLevel } from "@everything-connect/ir";
import { blenderSummary, blenderSummaryPrefix, vaultHelper } from "./hub-helpers.js";

const templates = [
  { id: "macos-notes", name: "Apple Notes", description: "List, find and create notes.", platform: "darwin", parameters: [] },
  { id: "macos-finder", name: "Finder", description: "Read selected items and common folders or reveal a path.", platform: "darwin", parameters: [] },
  { id: "macos-clipboard-notify", name: "Clipboard and Notifications", description: "Read or replace clipboard text and post local notifications.", platform: "darwin", parameters: [] },
  { id: "macos-safari-tabs", name: "Safari Tabs", description: "List open Safari tabs and open an HTTP(S) URL.", platform: "darwin", parameters: [] },
  { id: "git-essentials", name: "Git Essentials", description: "Inspect repository status, log, changes and branches.", parameters: ["cwd"] },
  { id: "sqlite-explorer", name: "SQLite Explorer", description: "List tables and read rows from a local SQLite database.", parameters: ["dbPath"] },
  { id: "obsidian-vault", name: "Obsidian Vault", description: "List, search, read and write Markdown notes in a local vault.", parameters: ["vaultDir"] },
  { id: "blender-headless", name: "Blender Headless", description: "Inspect Blender scenes and render a PNG frame without a GUI.", platform: "darwin", parameters: [] },
  { id: "libreoffice-headless", name: "LibreOffice Headless", description: "Convert local documents using an isolated LibreOffice profile.", platform: "darwin", parameters: [] },
  { id: "chrome-tabs", name: "Google Chrome Tabs", description: "List open Chrome tabs and open an HTTP(S) URL.", platform: "darwin", parameters: [] },
] as const;

export type HubTemplateId = typeof templates[number]["id"];
export interface HubTemplate {
  id: HubTemplateId; name: string; description: string; platform?: "darwin"; parameters: readonly string[];
}
export interface HubTemplateOverrides {
  id?: string; name?: string; cwd?: string; dbPath?: string;
  vaultDir?: string; blenderPath?: string; sofficePath?: string;
}

export function listHubTemplates(): HubTemplate[] { return templates.map(template => ({ ...template, parameters: [...template.parameters] })); }
export function getHubTemplate(id: string): HubTemplate | undefined { return listHubTemplates().find(template => template.id === id); }

const string = (maxLength: number, minLength = 1): JsonSchema => ({ type: "string", minLength, maxLength });
const input = (properties: Record<string, JsonSchema>): JsonSchema => ({ type: "object", properties,
  required: Object.keys(properties), additionalProperties: false });
const argPath = { ...string(4096), pattern: "^(?!-)[^\\u0000-\\u001f\\u007f]+$" };
const blendFile = { ...argPath, pattern: "^(?!-)[^\\u0000-\\u001f\\u007f]+\\.[bB][lL][eE][nN][dD]$" };

function recipe(id: string, name: string, description: string, safetyLevel: SafetyLevel,
  binding: Capability["binding"], inputSchema = emptyInput): Capability {
  return { id, name, description, safetyLevel, binding, inputSchema, evidence: [] };
}
const jxa = (scriptTemplate: string) => ({ type: "applescript" as const, language: "jxa" as const, scriptTemplate });
const exec = (binary: string, argsTemplate: string[]) => ({ type: "exec" as const, binary, argsTemplate });

const notesSummary = "const titles = items.name(), ids = items.id();\n" +
  "JSON.stringify(titles.slice(0, 200).map((title, i) => ({ title, id: ids[i] })));";

function buildCapabilities(id: HubTemplateId, options: HubTemplateOverrides): Capability[] {
  switch (id) {
    case "macos-notes": return [
      recipe("list_notes", "List notes", "List up to 200 note titles and IDs.", "read-only",
        jxa('const items = Application("com.apple.Notes").notes;\n' + notesSummary)),
      recipe("search_notes", "Search notes", "Find notes by a substring of the title.", "read-only",
        jxa('const items = Application("com.apple.Notes").notes.whose({ name: { _contains: ecInputs.query } });\n' + notesSummary),
        input({ query: string(256) })),
      recipe("create_note", "Create note", "Create a plain-text note in the default Notes folder.", "mutating", jxa(`
const app = Application("com.apple.Notes");
const escape = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\\r\\n|[\\r\\n]/g, "<br>");
const folder = app.defaultAccount().defaultFolder();
const note = app.Note({ name: ecInputs.title, body: "<div>" + escape(ecInputs.title) + "</div><div>" + escape(ecInputs.body) + "</div>" });
folder.notes.push(note);
JSON.stringify({ id: note.id(), title: note.name() });`), input({ title: string(256), body: string(32_768, 0) })),
    ];
    case "macos-finder": return [
      recipe("get_selection", "Get selection", "Read file URLs for the current Finder selection.", "read-only",
        jxa('JSON.stringify(Application("com.apple.finder").selection().slice(0, 200).map(item => ({ name: item.name(), url: item.url() })));')),
      recipe("reveal_path", "Reveal path", "Select an existing absolute path in Finder.", "mutating",
        exec("/usr/bin/open", ["-R", "{{path}}"]), input({ path: { ...string(4096), pattern: "^/[^\\u0000]+$" } })),
      ...([["desktop", 12], ["downloads", 15]] as const).map(([folder, directory]) =>
        recipe("list_" + folder, "List " + folder, "Read up to 500 entry names from the user's " + folder + " folder.", "read-only", jxa(`
ObjC.import("Foundation");
const path = ObjC.deepUnwrap($.NSSearchPathForDirectoriesInDomains(${directory}, 1, true))[0];
const entries = $.NSFileManager.defaultManager.contentsOfDirectoryAtPathError(path, null);
if (entries.isNil()) throw Error("Cannot read folder: " + path);
JSON.stringify({ path, entries: ObjC.deepUnwrap(entries).sort().slice(0, 500) });`))),
    ];
    case "macos-clipboard-notify": return [
      recipe("read_clipboard", "Read clipboard", "Read the clipboard's plain text. Its contents may be sensitive.", "read-only", exec("/usr/bin/pbpaste", ["-Prefer", "txt"])),
      recipe("write_clipboard", "Write clipboard", "Replace the clipboard with the supplied text.", "mutating",
        { ...exec("/usr/bin/pbcopy", []), stdinParam: "text" }, input({ text: string(100_000, 0) })),
      recipe("notify", "Post notification", "Show a local macOS notification with the supplied title and message.", "mutating", jxa(`
const app = Application.currentApplication();
app.includeStandardAdditions = true;
app.displayNotification(ecInputs.message, { withTitle: ecInputs.title });
JSON.stringify({ submitted: true });`), input({ title: string(256), message: string(1024) })),
    ];
    case "macos-safari-tabs": return [
      recipe("list_tabs", "List tabs", "Read the titles and URLs of open Safari tabs.", "read-only", jxa(`
const safari = Application("com.apple.Safari");
JSON.stringify(safari.running() ? safari.windows().slice(0, 30).map(window =>
  window.tabs().slice(0, 100).map(tab => ({ title: tab.name(), url: tab.url() }))) : []);`)),
      recipe("open_url", "Open URL", "Open an HTTP(S) URL in a new Safari tab or window.", "mutating", jxa(`
const safari = Application("com.apple.Safari");
if (safari.windows.length) safari.windows[0].tabs.push(safari.Tab({ url: ecInputs.url }));
else safari.documents.push(safari.Document({ url: ecInputs.url }));
safari.activate();
JSON.stringify({ opened: true });`), input({ url: { ...string(4096), pattern: "^https?://[^/@?#\\s\\\\]+(?:[/?#][^\\s\\u0000-\\u001f\\u007f]*)?$" } })),
    ];
    case "git-essentials": {
      const git = (...args: string[]) => ({ ...exec("git", ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args]),
        cwd: resolve(options.cwd ?? process.cwd()) });
      return [
        recipe("status", "Git status", "Read short status and branch summary.", "read-only", git("status", "--short", "--branch")),
        recipe("recent_log", "Recent history", "Read up to 20 recent commit summaries.", "read-only", git("log", "-20", "--format=%h%x09%as%x09%s", "--")),
        recipe("diff_stat", "Diff statistics", "Read the unstaged diff summary without external diff commands.", "read-only", git("diff", "--stat", "--no-ext-diff", "--no-textconv", "--")),
        recipe("branch_list", "Branch list", "Read local branches and their tip commit IDs.", "read-only", git("branch", "--list", "--format=%(refname:short)%09%(objectname:short)")),
      ];
    }
    case "sqlite-explorer": {
      if (!options.dbPath) throw new Error("sqlite-explorer requires a dbPath pointing to an existing SQLite database");
      const schema = inspectSqliteDatabase(options.dbPath);
      return [{ ...recipe("list_tables", "List tables", "List ordinary user tables in the database.", "read-only", {
        type: "sqlite", dbPath: schema.dbPath, mode: "read-only", sql: "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND substr(name, 1, 7) != 'sqlite_' ORDER BY name COLLATE BINARY LIMIT 500",
      }), evidence: [schema.evidence] }, ...sqliteTableCapabilities(schema, ["list_tables"])];
    }
    case "obsidian-vault": {
      if (!options.vaultDir) throw new Error("obsidian-vault requires a vaultDir pointing to an existing directory");
      const vaultDir = resolve(options.cwd ?? process.cwd(), options.vaultDir);
      const vault = (action: string, ...args: string[]) => ({
        ...exec(process.execPath, ["--input-type=commonjs", "-e", vaultHelper, "--", action, ...args]),
        env: { EC_VAULT_DIR: vaultDir, ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: "1" }) },
      });
      return [
        recipe("list_notes", "List notes", "List up to 1,000 Markdown notes and modification times.", "read-only", vault("list")),
        recipe("search_notes", "Search notes", "Find up to 200 matching lines in Markdown notes up to 1 MiB.", "read-only",
          vault("search", "{{query}}"), input({ query: string(256) })),
        recipe("read_note", "Read note", "Read Markdown from a relative vault path.", "read-only",
          vault("read", "{{path}}"), input({ path: string(4096) })),
        recipe("upsert_note", "Upsert note", "Create, replace, or append Markdown at a relative vault path.", "mutating",
          { ...vault("upsert", "{{path}}", "{{?mode}}"), stdinParam: "content" },
          { ...input({ path: string(4096), content: string(100_000, 0), mode: { enum: ["overwrite", "append"] } }),
            required: ["path", "content"] }),
      ];
    }
    case "blender-headless": {
      const binary = options.blenderPath ?? "/Applications/Blender.app/Contents/MacOS/Blender";
      const background = ["--background", "--factory-startup", "--disable-autoexec"];
      return [
        recipe("blender_version", "Blender version", "Read the installed Blender version.", "read-only", exec(binary, ["--version"])),
        recipe("inspect_scene", "Inspect scene", "Summarize a .blend file or the factory startup scene.", "read-only", {
          ...exec(binary, [...background, "{{?blendFile}}", "--python-exit-code", "1", "--python-expr", blenderSummary]),
          jsonOutputPrefix: blenderSummaryPrefix,
        }, { ...input({ blendFile }), required: [] }),
        recipe("render_frame", "Render frame", "Render a single PNG frame from a .blend file.", "mutating",
          exec(binary, [...background, "{{blendFile}}", "--render-output", "{{outputPrefix}}", "--render-format", "PNG", "--render-frame", "{{frame}}"]),
          input({ blendFile, outputPrefix: argPath, frame: { type: "integer", minimum: 1, maximum: 1_048_574 } })),
      ];
    }
    case "libreoffice-headless": {
      const binary = options.sofficePath ?? "/Applications/LibreOffice.app/Contents/MacOS/soffice";
      return [
        recipe("office_version", "LibreOffice version", "Read the installed LibreOffice version.", "read-only", exec(binary, ["--version"])),
        recipe("convert_document", "Convert document", "Convert a local document using a private temporary profile.", "mutating", {
          ...exec(binary, ["-env:UserInstallation={{profileUrl}}", "--headless", "--nologo", "--nofirststartwizard",
            "--convert-to", "{{format}}", "--outdir", "{{outDir}}", "{{inputFile}}"]),
          tempDirUrlParam: "profileUrl",
        }, input({ format: { enum: ["pdf", "txt", "html", "docx", "csv"] }, outDir: argPath, inputFile: argPath })),
      ];
    }
    case "chrome-tabs": return [
      recipe("list_tabs", "List tabs", "Read window and tab indexes, titles, and URLs from open Chrome tabs.", "read-only", jxa(`
const chrome = Application("com.google.Chrome");
const tabs = [];
if (chrome.running()) chrome.windows().slice(0, 30).forEach((window, w) =>
  window.tabs().slice(0, 100).forEach((tab, t) =>
    tabs.push({ windowIndex: w + 1, tabIndex: t + 1, title: tab.title(), url: tab.url() })));
JSON.stringify(tabs);`)),
      recipe("open_url", "Open URL", "Open an HTTP(S) URL in Google Chrome.", "mutating", jxa(`
const chrome = Application("com.google.Chrome");
chrome.activate();
if (chrome.windows.length === 0) chrome.windows.push(chrome.Window());
chrome.windows[0].tabs.push(chrome.Tab({ url: ecInputs.url }));
JSON.stringify({ opened: true });`), input({ url: { ...string(4096), format: "uri",
          pattern: "^https?://[^/@?#\\s\\\\\\u0000-\\u001f\\u007f]+(?:[/?#][^\\s\\\\\\u0000-\\u001f\\u007f]*)?$" } })),
    ];
  }
}

export function materializeHubTemplate(id: string, overrides: HubTemplateOverrides = {}): ConnectPackage {
  const template = getHubTemplate(id);
  if (!template) throw new Error("Unknown ConnectHub recipe: " + id);
  return validateConnectPackage({ irVersion: "1.0", id: overrides.id ?? template.id,
    name: overrides.name ?? template.name, version: "1.0.0", description: template.description,
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: true },
    capabilities: buildCapabilities(template.id, overrides),
  });
}
