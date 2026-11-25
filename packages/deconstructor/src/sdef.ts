import { existsSync, readFileSync } from "node:fs";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { capabilityId, emptyInput, type Capability, type JsonSchema, type SafetyLevel } from "@everything-connect/ir";
import { quoteAppleScript } from "@everything-connect/drivers";
import { evidence } from "./model.js";

type Obj = Record<string, unknown>;
const asObj = (value: unknown): Obj => value && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
const list = (value: unknown): unknown[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
const text = (value: unknown): string | undefined => typeof value === "string" && value.length ? value : undefined;
const termPattern = /^[A-Za-z][A-Za-z0-9_]*(?: [A-Za-z][A-Za-z0-9_]*)*$/;
const key = (value: string) => capabilityId(value.toLowerCase());

export interface ScriptParameter { name?: string; code?: string; type?: string; list: boolean; optional: boolean; direct: boolean }
export interface ScriptCommand { suite: string; suiteCode?: string; name: string; code?: string; description: string; parameters: ScriptParameter[] }
export interface SdefEnumerator { name: string; code?: string; description: string }
export interface SdefEnumeration { suite: string; name: string; code?: string; enumerators: SdefEnumerator[] }
export interface SdefProperty { name: string; code?: string; type?: string; access: "r" | "w" | "rw"; description: string }
export interface SdefElement { type: string; access: string }
export interface SdefClass {
  suite: string; name: string; plural: string; code?: string; inherits?: string; description: string;
  isExtension: boolean; properties: SdefProperty[]; elements: SdefElement[];
}
export interface SdefDictionary {
  commands: ScriptCommand[];
  enumerations: SdefEnumeration[];
  classes: SdefClass[];
}

function pluralize(name: string): string {
  if (/[^aeiou]y$/i.test(name)) return name.slice(0, -1) + "ies";
  if (/(?:s|x|z|ch|sh)$/i.test(name)) return name + "es";
  return name + "s";
}

/** Map an SDEF space-separated term to Apple's deterministic JXA camelCase identifier. */
export function toJxaIdentifier(term: string): string {
  const words = term.trim().split(/[\s_-]+/).filter(Boolean);
  if (!words.length) return "";
  return words.map((word, index) => {
    if (index === 0) return /^[A-Z0-9]+$/.test(word) ? word.toLowerCase() : word[0].toLowerCase() + word.slice(1);
    return word[0].toUpperCase() + word.slice(1);
  }).join("");
}

const safeJsIdentifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const scalarSdefTypes = new Set(["text", "string", "integer", "real", "number", "boolean", "date"]);
const priorityProps = ["id", "name", "title", "url", "summary", "plaintext", "body", "path", "description", "modification date", "creation date"];

const allowedSdefIncludePrefix = "/System/Library/ScriptingDefinitions/";
const sdefIncludeCache = new Map<string, Obj[]>();

function loadIncludedSuites(href: string, parser: XMLParser): Obj[] {
  if (!href.startsWith("file://")) return [];
  const filePath = decodeURIComponent(href.slice("file://".length));
  if (!filePath.startsWith(allowedSdefIncludePrefix) || !filePath.endsWith(".sdef") || filePath.includes("..")) {
    return [];
  }
  const cached = sdefIncludeCache.get(filePath);
  if (cached) return cached;
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, "utf8");
    if (XMLValidator.validate(raw) !== true) return [];
    const parsed = asObj(asObj(parser.parse(raw)).dictionary);
    const suites = list(parsed.suite).map(asObj);
    sdefIncludeCache.set(filePath, suites);
    return suites;
  } catch {
    return [];
  }
}

export function parseSdefDictionary(xml: string): SdefDictionary {
  const valid = XMLValidator.validate(xml);
  if (valid !== true) throw new Error("Invalid SDEF XML: " + valid.err.msg);
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@", processEntities: false, parseTagValue: false });
  const dictionary = asObj(asObj(parser.parse(xml)).dictionary);
  const commands: ScriptCommand[] = [];
  const enumerations: SdefEnumeration[] = [];
  const classes: SdefClass[] = [];

  const includedSuites = list(dictionary["xi:include"]).flatMap(inc => {
    const href = text(asObj(inc)["@href"]);
    return href ? loadIncludedSuites(href, parser) : [];
  });

  for (const item of [...includedSuites, ...list(dictionary.suite)]) {
    const suite = asObj(item);
    const suiteName = text(suite["@name"]) ?? "Unnamed suite";
    const suiteCode = text(suite["@code"]);

    for (const cmd of list(suite.command)) {
      const command = asObj(cmd), name = text(command["@name"]);
      if (!name) continue;
      const parameters = ["direct-parameter", "parameter"].flatMap(kind => list(command[kind]).map(p => {
        const parameter = asObj(p), nested = list(parameter.type);
        const typeNode = asObj(nested[0]);
        return {
          name: text(parameter["@name"]), code: text(parameter["@code"]),
          type: text(parameter["@type"]) ?? (nested.length === 1 ? text(typeNode["@type"]) : undefined),
          list: parameter["@list"] === "yes" || typeNode["@list"] === "yes",
          optional: parameter["@optional"] === "yes", direct: kind === "direct-parameter",
        };
      }));
      commands.push({ suite: suiteName, suiteCode, name, code: text(command["@code"]),
        description: text(command["@description"]) ?? "", parameters });
    }

    for (const rawEnum of list(suite.enumeration)) {
      const node = asObj(rawEnum), name = text(node["@name"]);
      if (!name) continue;
      const enumerators = list(node.enumerator).flatMap(entry => {
        const e = asObj(entry), ename = text(e["@name"]);
        return ename ? [{ name: ename, code: text(e["@code"]), description: text(e["@description"]) ?? "" }] : [];
      });
      if (enumerators.length) enumerations.push({ suite: suiteName, name, code: text(node["@code"]), enumerators });
    }

    const parseClassNode = (rawClass: unknown, isExtension: boolean) => {
      const node = asObj(rawClass);
      const name = isExtension ? text(node["@extends"]) : text(node["@name"]);
      if (!name) return;
      const properties: SdefProperty[] = list(node.property).flatMap(entry => {
        const prop = asObj(entry), pname = text(prop["@name"]);
        if (!pname) return [];
        const nested = list(prop.type);
        const ptype = text(prop["@type"]) ?? (nested.length === 1 ? text(asObj(nested[0])["@type"]) : undefined);
        const rawAccess = text(prop["@access"]);
        const access: SdefProperty["access"] = rawAccess === "r" ? "r" : rawAccess === "w" ? "w" : "rw";
        return [{ name: pname, code: text(prop["@code"]), type: ptype, access, description: text(prop["@description"]) ?? "" }];
      });
      const elements: SdefElement[] = list(node.element).flatMap(entry => {
        const el = asObj(entry), etype = text(el["@type"]);
        return etype ? [{ type: etype, access: text(el["@access"]) ?? "rw" }] : [];
      });
      classes.push({
        suite: suiteName, name, plural: text(node["@plural"]) ?? pluralize(name),
        code: text(node["@code"]), inherits: text(node["@inherits"]),
        description: text(node["@description"]) ?? "", isExtension, properties, elements,
      });
    };
    for (const rawClass of list(suite.class)) parseClassNode(rawClass, false);
    for (const rawExt of list(suite["class-extension"])) parseClassNode(rawExt, true);
  }
  return { commands, enumerations, classes };
}

export function parseSdef(xml: string): ScriptCommand[] {
  return parseSdefDictionary(xml).commands;
}

function commandSafety(name: string): SafetyLevel {
  const lower = name.toLowerCase();
  if (/^(?:count|exists|get|check|info|version)$/.test(lower)) return "read-only";
  return "destructive";
}

export function scriptCommandCapability(command: ScriptCommand, appPath: string,
  enumsByName: ReadonlyMap<string, SdefEnumeration>): Capability | undefined {
  if (!termPattern.test(command.name)) return;
  const mapping: Record<string, string>[] = [];
  const properties: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
  const required: string[] = [];
  for (const parameter of command.parameters) {
    const term = parameter.name;
    if (!parameter.direct && (!term || !termPattern.test(term))) return;
    const rawType = parameter.type ?? "";
    const scalarType = ({ text: "string", string: "string", integer: "integer", real: "number",
      number: "number", boolean: "boolean" } as Record<string, string>)[rawType];
    let schema: JsonSchema | undefined;
    let kind: "scalar" | "file" | "enum" = "scalar";
    if (scalarType) {
      schema = { type: scalarType };
    } else if (rawType === "file" && !parameter.list) {
      schema = { type: "string", minLength: 1, maxLength: 4096, description: "POSIX file path" };
      kind = "file";
    } else if (enumsByName.has(rawType) && !parameter.list) {
      const validTerms = enumsByName.get(rawType)!.enumerators.map(e => e.name).filter(n => termPattern.test(n));
      if (!validTerms.length) return;
      schema = { type: "string", enum: validTerms };
      kind = "enum";
    } else return;
    const id = parameter.direct ? "direct" : key(term!);
    if (Object.hasOwn(properties, id)) return;
    properties[id] = parameter.list ? { type: "array", items: schema } : schema;
    if (!parameter.optional) required.push(id);
    mapping.push({ key: id, ...(parameter.direct ? {} : { term: term! }), ...(kind !== "scalar" ? { kind } : {}) });
  }
  return {
    id: "script-" + key(command.name), name: command.name, description: command.description,
    safetyLevel: commandSafety(command.name),
    inputSchema: { type: "object", properties, required, additionalProperties: false, "x-ec-sdef": mapping },
    binding: { type: "applescript", language: "applescript", scriptTemplate:
      "tell application " + quoteAppleScript(appPath) + "\n  " + command.name + " {{...sdef}}\nend tell" },
    evidence: [evidence("L1-SYSTEM", appPath, "sdef:" + command.suite + "/" + command.name + (command.code ? ":" + command.code : ""),
      0.85, "Declared scripting command; execution has not been verified")],
  };
}

interface MergedClass {
  suite: string;
  name: string;
  plural: string;
  description: string;
  properties: Map<string, SdefProperty>;
  elements: Set<string>;
}

function mergeSdefClasses(classes: readonly SdefClass[]): Map<string, MergedClass> {
  const byName = new Map<string, MergedClass>();
  const inherits = new Map<string, string>();
  for (const cls of classes) {
    let entry = byName.get(cls.name);
    if (!entry) {
      entry = { suite: cls.suite, name: cls.name, plural: cls.plural, description: cls.description,
        properties: new Map(), elements: new Set() };
      byName.set(cls.name, entry);
    } else if (!cls.isExtension) {
      entry.plural = cls.plural;
      if (cls.description) entry.description = cls.description;
      entry.suite = cls.suite;
    }
    if (cls.inherits) inherits.set(cls.name, cls.inherits);
    for (const prop of cls.properties) entry.properties.set(prop.name, prop);
    for (const el of cls.elements) entry.elements.add(el.type);
  }
  // Resolve single-inheritance properties without cycles.
  for (const [name, entry] of byName) {
    const visited = new Set<string>([name]);
    let parentName = inherits.get(name);
    while (parentName && !visited.has(parentName)) {
      visited.add(parentName);
      const parent = byName.get(parentName);
      if (!parent) break;
      for (const [pname, prop] of parent.properties) if (!entry.properties.has(pname)) entry.properties.set(pname, prop);
      for (const el of parent.elements) entry.elements.add(el);
      parentName = inherits.get(parentName);
    }
  }
  return byName;
}

function pickReadableProps(cls: MergedClass): { label: string; jxa: string }[] {
  const candidates = [...cls.properties.values()].filter(prop =>
    prop.access !== "w" && prop.type && scalarSdefTypes.has(prop.type) && termPattern.test(prop.name));
  const rank = (name: string) => {
    const idx = priorityProps.indexOf(name.toLowerCase());
    return idx === -1 ? 100 : idx;
  };
  const sorted = candidates.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  const seen = new Set<string>();
  const result: { label: string; jxa: string }[] = [];
  for (const prop of sorted) {
    const jxa = toJxaIdentifier(prop.name);
    if (!safeJsIdentifier.test(jxa) || seen.has(jxa)) continue;
    seen.add(jxa);
    result.push({ label: jxa, jxa });
    if (result.length >= 8) break;
  }
  return result;
}

/** Synthesize deterministic read-only JXA collection capabilities from the SDEF object model. */
export function sdefObjectModelCapabilities(dict: SdefDictionary, appPath: string, bundleId?: string): Capability[] {
  const merged = mergeSdefClasses(dict.classes);
  const appClass = merged.get("application");
  if (!appClass || !appClass.elements.size) return [];
  const appTarget = JSON.stringify(bundleId || appPath);
  const capabilities: Capability[] = [];
  const seenCollections = new Set<string>();

  const synthesize = (collectionPath: string[], cls: MergedClass) => {
    if (capabilities.length >= 24) return;
    if (!cls.name || cls.name === "item" || collectionPath.at(-1) === "print") return;
    const jxaSegments = collectionPath.map(toJxaIdentifier);
    if (jxaSegments.some(seg => !safeJsIdentifier.test(seg))) return;
    const slug = key(collectionPath.join("-"));
    if (seenCollections.has(slug)) return;
    seenCollections.add(slug);
    const props = pickReadableProps(cls);
    if (!props.length) return;

    const appExpr = `Application(${appTarget})`;
    const isNested = jxaSegments.length === 2;
    const locator = "sdef-class:" + cls.suite + "/" + cls.name;
    const ev = [evidence("L1-SYSTEM", appPath, locator, 0.85,
      "Synthesized read-only JXA object-model accessor from SDEF class '" + cls.name + "'")];
    const readExpr = props.map(p =>
      `${JSON.stringify(p.label)}: (() => { try { const v = item.${p.jxa}(); return v instanceof Date ? v.toISOString() : v; } catch { return null; } })()`
    ).join(", ");

    const listScript = isNested
      ? `const app = ${appExpr};
const limit = Math.min(200, Math.max(1, ecInputs.limit ?? 50));
const offset = Math.max(0, ecInputs.offset ?? 0);
const items = [];
let total = 0;
const parents = app.${jxaSegments[0]}();
for (let p = 0; p < Math.min(parents.length, 30); p++) {
  let children = [];
  try { children = parents[p].${jxaSegments[1]}(); } catch { continue; }
  for (let i = 0; i < children.length; i++) {
    if (total >= offset && items.length < limit) {
      const item = children[i];
      items.push({ parentIndex: p, index: i, ${readExpr} });
    }
    total++;
  }
}
JSON.stringify({ total, offset, limit, items });`
      : `const app = ${appExpr};
const limit = Math.min(200, Math.max(1, ecInputs.limit ?? 50));
const offset = Math.max(0, ecInputs.offset ?? 0);
const all = app.${jxaSegments[0]}();
const total = all.length;
const end = Math.min(total, offset + limit);
const items = [];
for (let i = offset; i < end; i++) {
  const item = all[i];
  items.push({ index: i, ${readExpr} });
}
JSON.stringify({ total, offset, limit, items });`;

    capabilities.push({
      id: "sdef-list-" + slug,
      name: "List " + cls.plural,
      description: `Read a bounded page of ${cls.plural} (${props.map(p => p.label).join(", ")}) via macOS Scripting.`,
      safetyLevel: "read-only",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          offset: { type: "integer", minimum: 0, maximum: 100_000, default: 0 },
        },
        additionalProperties: false,
      },
      binding: { type: "applescript", language: "jxa", scriptTemplate: listScript },
      evidence: ev,
    });

    if (!isNested) {
      capabilities.push({
        id: "sdef-count-" + slug,
        name: "Count " + cls.plural,
        description: `Count declared ${cls.plural} in the application object model.`,
        safetyLevel: "read-only",
        inputSchema: emptyInput,
        binding: { type: "applescript", language: "jxa", scriptTemplate:
          `const app = ${appExpr};\nJSON.stringify({ count: app.${jxaSegments[0]}.length });` },
        evidence: ev,
      });

      const searchProp = props.find(p => ["name", "title", "summary"].includes(p.label.toLowerCase()));
      if (searchProp) {
        capabilities.push({
          id: "sdef-search-" + slug,
          name: "Search " + cls.plural,
          description: `Search ${cls.plural} by case-insensitive substring of '${searchProp.label}'.`,
          safetyLevel: "read-only",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", minLength: 1, maxLength: 256 },
              limit: { type: "integer", minimum: 1, maximum: 100, default: 30 },
            },
            required: ["query"],
            additionalProperties: false,
          },
          binding: { type: "applescript", language: "jxa", scriptTemplate: `const app = ${appExpr};
const needle = String(ecInputs.query).toLowerCase();
const limit = Math.min(100, Math.max(1, ecInputs.limit ?? 30));
const all = app.${jxaSegments[0]}();
const items = [];
for (let i = 0; i < Math.min(all.length, 500) && items.length < limit; i++) {
  const item = all[i];
  let hay = "";
  try { hay = String(item.${searchProp.jxa}() ?? "").toLowerCase(); } catch { continue; }
  if (!hay.includes(needle)) continue;
  items.push({ index: i, ${readExpr} });
}
JSON.stringify({ query: ecInputs.query, count: items.length, items });` },
          evidence: ev,
        });
      }
    }
  };

  for (const elementType of [...appClass.elements].sort()) {
    const cls = merged.get(elementType);
    if (!cls) continue;
    synthesize([cls.plural], cls);
    // Also check high-value 2-hop collections (e.g. window -> tabs, calendar -> events, account -> mailboxes).
    if (["window", "calendar", "account", "playlist", "document"].includes(cls.name.toLowerCase())) {
      for (const nestedType of [...cls.elements].sort()) {
        if (nestedType === cls.name) continue;
        const nested = merged.get(nestedType);
        if (nested) synthesize([cls.plural, nested.plural], nested);
      }
    }
  }
  return capabilities;
}
