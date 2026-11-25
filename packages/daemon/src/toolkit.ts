import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { runVisionOcr, type DriverExecutionContext } from "@everything-connect/drivers";
import { errorMessage, parseConnectPackage, serializeConnectPackage, type ConnectPackage } from "@everything-connect/ir";
import {
  exportOpenApiSpec, exportSkillMarkdown, formatMinifiedJs, ingestCurl, ingestHar, ingestOpenApi,
  ingestPostman, ingestScriptFile, inspectLocalToolchain, materializeBuiltinToolkit,
  type LocalToolchainReport,
} from "@everything-connect/transpilers";
import type { ClientConfigOptions } from "./client-configs.js";
import { DaemonRequestError, type PackageRegistry } from "./registry.js";
import { exposureSchema, parseRequest } from "./runtime.js";

const filePath = z.string().min(1).max(4096).refine(v => v.trim().length > 0 && !v.includes("\0"), "Expected a local path");

export const enableToolkitSchema = z.strictObject({
  packId: z.string().min(1).max(128),
  id: z.string().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(256).optional(),
  exposeProtocols: exposureSchema.optional(),
  replace: z.boolean().optional(),
});

export type EnableToolkitRequest = z.input<typeof enableToolkitSchema>;

export const runBuiltinToolSchema = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("compile-curl"), input: z.string().min(1).max(65_536), id: z.string().min(1).max(128).optional(), name: z.string().min(1).max(256).optional(), register: z.boolean().optional(), replace: z.boolean().optional(), cwd: filePath.optional() }),
  z.strictObject({ tool: z.literal("compile-har"), file: filePath, id: z.string().min(1).max(128).optional(), name: z.string().min(1).max(256).optional(), register: z.boolean().optional(), replace: z.boolean().optional(), cwd: filePath.optional() }),
  z.strictObject({ tool: z.literal("compile-postman"), file: filePath, id: z.string().min(1).max(128).optional(), name: z.string().min(1).max(256).optional(), register: z.boolean().optional(), replace: z.boolean().optional(), cwd: filePath.optional() }),
  z.strictObject({ tool: z.literal("compile-script"), file: filePath, id: z.string().min(1).max(128).optional(), name: z.string().min(1).max(256).optional(), register: z.boolean().optional(), replace: z.boolean().optional(), cwd: filePath.optional() }),
  z.strictObject({ tool: z.literal("format-js"), file: filePath, outFile: filePath.optional(), cwd: filePath.optional() }),
  z.strictObject({ tool: z.literal("convert-spec"), file: filePath, to: z.enum(["json", "yaml", "openapi", "skill"]), cwd: filePath.optional() }),
  z.strictObject({ tool: z.literal("ocr-image"), file: filePath, lang: z.string().max(128).optional(), cwd: filePath.optional() }),
  z.strictObject({ tool: z.literal("ocr-window"), bundleId: z.string().min(1).max(256), lang: z.string().max(128).optional() }),
  z.strictObject({ tool: z.literal("find-text"), query: z.string().min(1).max(256), file: filePath.optional(), bundleId: z.string().min(1).max(256).optional(), lang: z.string().max(128).optional(), cwd: filePath.optional() }),
]);

export type RunBuiltinToolRequest = z.input<typeof runBuiltinToolSchema>;

export function getToolkitCatalog(context: DriverExecutionContext = {}): LocalToolchainReport {
  return inspectLocalToolchain(context);
}

export async function enableBuiltinToolkit(
  registry: PackageRegistry,
  rawRequest: EnableToolkitRequest,
  cliLaunch?: ClientConfigOptions["cliLaunch"],
): Promise<ConnectPackage> {
  const req = parseRequest(enableToolkitSchema, rawRequest);
  let pkg: ConnectPackage;
  try {
    pkg = materializeBuiltinToolkit(req.packId, { id: req.id, name: req.name, cliLaunch });
  } catch (error) {
    throw new DaemonRequestError(422, errorMessage(error));
  }
  const merged = { ...pkg, exposedProtocols: { ...pkg.exposedProtocols, ...req.exposeProtocols } };
  return registry.register(merged, { replace: req.replace ?? true });
}

export async function runBuiltinTool(
  registry: PackageRegistry,
  rawRequest: RunBuiltinToolRequest,
  context: DriverExecutionContext = {},
): Promise<unknown> {
  const req = parseRequest(runBuiltinToolSchema, rawRequest);
  const cwd = resolve(context.cwd ?? process.cwd(), "cwd" in req && req.cwd ? req.cwd : ".");
  try {
    switch (req.tool) {
      case "compile-curl": {
        const source = /^\s*curl\s+/i.test(req.input) ? req.input : await readFile(resolve(cwd, req.input), "utf8");
        const pkg = ingestCurl(source, { id: req.id, name: req.name });
        return req.register ? await registry.register(pkg, { replace: req.replace ?? true }) : pkg;
      }
      case "compile-har": {
        const content = await readFile(resolve(cwd, req.file), "utf8");
        const pkg = ingestHar(content, { id: req.id, name: req.name });
        return req.register ? await registry.register(pkg, { replace: req.replace ?? true }) : pkg;
      }
      case "compile-postman": {
        const content = await readFile(resolve(cwd, req.file), "utf8");
        const pkg = ingestPostman(content, { id: req.id, name: req.name });
        return req.register ? await registry.register(pkg, { replace: req.replace ?? true }) : pkg;
      }
      case "compile-script": {
        const pkg = await ingestScriptFile(resolve(cwd, req.file), { id: req.id, name: req.name });
        return req.register ? await registry.register(pkg, { replace: req.replace ?? true }) : pkg;
      }
      case "format-js": {
        const full = resolve(cwd, req.file);
        const formatted = formatMinifiedJs(await readFile(full, "utf8"));
        if (req.outFile) {
          const out = resolve(cwd, req.outFile);
          await writeFile(out, formatted, { encoding: "utf8", mode: 0o600 });
          return { input: full, outFile: out, bytes: Buffer.byteLength(formatted, "utf8") };
        }
        return { input: full, bytes: Buffer.byteLength(formatted, "utf8"), content: formatted };
      }
      case "convert-spec": {
        const full = resolve(cwd, req.file);
        const text = await readFile(full, "utf8");
        let pkg: ConnectPackage;
        try { pkg = parseConnectPackage(text); }
        catch { pkg = ingestOpenApi(text); }
        if (req.to === "json") return { format: "json", content: serializeConnectPackage(pkg, "json") };
        if (req.to === "yaml") return { format: "yaml", content: serializeConnectPackage(pkg, "yaml") };
        if (req.to === "skill") return { format: "skill", content: exportSkillMarkdown(pkg) };
        return { format: "openapi", content: JSON.stringify(exportOpenApiSpec(pkg), null, 2) + "\n" };
      }
      case "ocr-image": {
        const args = ["--file", resolve(cwd, req.file), ...(req.lang ? ["--lang", req.lang] : [])];
        const res = await runVisionOcr("ocr-image", args, { ...context, timeoutMs: Math.max(context.timeoutMs ?? 0, 30_000) });
        if (!res.ok) throw new Error(res.error ?? "Vision OCR failed");
        return res.output;
      }
      case "ocr-window": {
        const args = ["--bundle-id", req.bundleId, ...(req.lang ? ["--lang", req.lang] : [])];
        const res = await runVisionOcr("ocr-window", args, { ...context, timeoutMs: Math.max(context.timeoutMs ?? 0, 30_000) });
        if (!res.ok) throw new Error(res.error ?? "Vision OCR window failed");
        return res.output;
      }
      case "find-text": {
        if (!req.file && !req.bundleId) throw new Error("find-text requires either file or bundleId");
        const args = [
          ...(req.file ? ["--file", resolve(cwd, req.file)] : ["--bundle-id", req.bundleId!]),
          "--query", req.query,
          ...(req.lang ? ["--lang", req.lang] : []),
        ];
        const res = await runVisionOcr("find-text", args, { ...context, timeoutMs: Math.max(context.timeoutMs ?? 0, 30_000) });
        if (!res.ok) throw new Error(res.error ?? "Vision OCR find-text failed");
        return res.output;
      }
    }
  } catch (error) {
    if (error instanceof DaemonRequestError) throw error;
    throw new DaemonRequestError(422, errorMessage(error));
  }
}
