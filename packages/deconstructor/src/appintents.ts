import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { Evidence } from "@everything-connect/ir";
import { evidence } from "./model.js";

type Obj = Record<string, unknown>;
const asObj = (value: unknown): Obj => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
const text = (value: unknown): string | undefined => typeof value === "string" && value.length ? value : undefined;

export interface AppIntentParameter {
  name: string;
  title?: string;
  typeName?: string;
  optional: boolean;
}
export interface AppIntentEntry {
  identifier: string;
  title: string;
  description: string;
  openAppWhenRun: boolean;
  parameters: AppIntentParameter[];
  outputType?: string;
}
export interface AppIntentsMetadata {
  source: string;
  totalActions: number;
  actions: AppIntentEntry[];
  evidence: Evidence;
}

function localizedKey(value: unknown): string | undefined {
  if (typeof value === "string") return value || undefined;
  const obj = asObj(value);
  return text(obj.key) ?? text(obj.defaultValue);
}

function parameterType(valueType: unknown): string | undefined {
  const obj = asObj(valueType);
  if (obj.primitive) return text(asObj(asObj(obj.primitive).wrapper).typeIdentifier) ?? "primitive";
  if (obj.entity) return text(asObj(asObj(obj.entity).wrapper).typeName) ?? "entity";
  if (obj.enumeration) return text(asObj(asObj(obj.enumeration).wrapper).typeName) ?? "enum";
  if (obj.array) {
    const member = parameterType(asObj(asObj(obj.array).wrapper).memberValueType);
    return member ? member + "[]" : "array";
  }
  if (obj.measurement) return "measurement";
  if (obj.linkEnumeration) return text(asObj(asObj(obj.linkEnumeration).wrapper).identifier) ?? "enum";
  return Object.keys(obj)[0];
}

const MAX_APPINTENTS_BYTES = 8 * 1024 * 1024;

/** Inspect macOS Metadata.appintents/extract.actionsdata without executing target code. */
export async function inspectAppIntents(appPath: string, signal?: AbortSignal): Promise<AppIntentsMetadata | undefined> {
  if (!appPath.toLowerCase().endsWith(".app")) return undefined;
  signal?.throwIfAborted();
  const root = await realpath(appPath);
  const actionsPath = join(root, "Contents", "Resources", "Metadata.appintents", "extract.actionsdata");
  const actual = await realpath(actionsPath).catch(() => undefined);
  if (!actual || actual !== actionsPath) return undefined;
  const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let raw: string;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0 || info.size > MAX_APPINTENTS_BYTES) return undefined;
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    raw = buffer.toString("utf8", 0, offset);
  } finally { await handle.close(); }

  const parsed = asObj(JSON.parse(raw));
  const rawActions = asObj(parsed.actions);
  const keys = Object.keys(rawActions).sort();
  const actions: AppIntentEntry[] = [];
  for (const id of keys.slice(0, 100)) {
    const item = asObj(rawActions[id]);
    const title = localizedKey(item.title) ?? id;
    const descMeta = asObj(item.descriptionMetadata);
    const description = localizedKey(descMeta.descriptionText) ?? "";
    const params: AppIntentParameter[] = Array.isArray(item.parameters) ? item.parameters.slice(0, 24).flatMap(entry => {
      const p = asObj(entry), name = text(p.name);
      if (!name) return [];
      return [{
        name,
        title: localizedKey(p.title),
        typeName: parameterType(p.valueType),
        optional: p.isOptional === true,
      }];
    }) : [];
    actions.push({
      identifier: text(item.identifier) ?? id,
      title,
      description,
      openAppWhenRun: item.openAppWhenRun === true,
      parameters: params,
      outputType: parameterType(item.outputType),
    });
  }
  return {
    source: actual,
    totalActions: keys.length,
    actions,
    evidence: evidence("L1-SYSTEM", actual, "appintents:extract.actionsdata", 0.95,
      `Declared ${keys.length} macOS AppIntents action(s) in bundle metadata`),
  };
}

/**
 * Synthesize executable macOS Shortcuts / AppIntents bridge capabilities when an app bundle declares AppIntents.
 * Uses `/usr/bin/shortcuts` safely without shell interpolation.
 */
export function appIntentsCapabilities(metadata: AppIntentsMetadata, appName: string): import("@everything-connect/ir").Capability[] {
  if (process.platform !== "darwin" || !metadata.totalActions) return [];
  const actionTitles = metadata.actions.slice(0, 12).map(a => a.title).filter(Boolean);
  const summaryNote = actionTitles.length ? ` (declared intents include: ${actionTitles.slice(0, 6).join(", ")})` : "";
  return [
    {
      id: "shortcuts-list",
      name: `List macOS Shortcuts (for ${appName})`,
      description: `List available macOS Shortcuts actions installed on this Mac${summaryNote}.`,
      safetyLevel: "read-only",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      binding: { type: "exec", binary: "/usr/bin/shortcuts", argsTemplate: ["list"] },
      evidence: [metadata.evidence],
    },
    {
      id: "shortcuts-run-intent",
      name: `Run macOS Shortcut / AppIntent (${appName})`,
      description: `Execute a configured macOS Shortcut wrapping ${appName}'s AppIntents${summaryNote}.`,
      safetyLevel: "mutating",
      inputSchema: {
        type: "object",
        properties: {
          shortcutName: { type: "string", minLength: 1, maxLength: 256, pattern: "^(?!-)[^\\u0000-\\u001f\\u007f]+$", description: "Exact Shortcut name from `shortcuts list`" },
          inputPath: { type: "string", minLength: 1, maxLength: 4096, pattern: "^(?!-)[^\\u0000-\\u001f\\u007f]+$", description: "Optional input file path passed to the Shortcut" },
        },
        required: ["shortcutName"],
        additionalProperties: false,
      },
      binding: {
        type: "exec",
        binary: "/usr/bin/shortcuts",
        argsTemplate: ["run", "{{shortcutName}}", "{{?inputPath:--input-path={{inputPath}}}}"],
      },
      evidence: [metadata.evidence],
    },
  ];
}
