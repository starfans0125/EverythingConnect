import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { DriverDispatcher, type DriverExecutionResult } from "@everything-connect/drivers";
import { errorMessage, validateCapabilityInput, validateCapabilityOutput, validateConnectPackage, type ConnectPackage } from "@everything-connect/ir";
import { parseJsonObject } from "./commands.js";
import { PendingHttpBinds } from "./http-binds.js";
import { indexGatewayCatalog } from "./gateway-catalog.js";
import { openApiDocument } from "./exporters.js";
import { executeGatewayCommand, type GatewayOptions } from "./gateway-execution.js";

export interface OpenApiGatewayOptions extends GatewayOptions { qualifyOperationNames?: boolean; bearerToken?: string }
export interface OpenApiHttpListener { url: string; specUrl: string; port: number; close(): Promise<void> }

const bodyLimit = 1024 * 1024;
const digest = (value: string) => createHash("sha256").update(value).digest();
class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

function json(res: ServerResponse, status: number, output: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(output);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "x-content-type-options": "nosniff" });
  res.end(text);
}

function matchesEntityTag(header: string | undefined, tag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  // An opaque tag can contain a comma. Parse list members before comparing weakly.
  const member = /[ \t]*(?:(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*")[ \t]*)?(?:,|$)/gy;
  let matched = false;
  while (member.lastIndex < header.length) {
    const item = member.exec(header);
    if (!item) return false;
    if (item[1] === tag) matched = true;
  }
  return matched;
}

async function readBody(req: IncomingMessage) {
  if (Number(req.headers["content-length"]) > bodyLimit) { req.resume(); throw new HttpError(413, "Request exceeds 1 MiB"); }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > bodyLimit) { req.resume(); throw new HttpError(413, "Request exceeds 1 MiB"); }
    chunks.push(buffer);
  }
  if (!size) return {};
  return parseJsonObject(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
}

function buildCatalog(packages: ConnectPackage | readonly ConnectPackage[], qualifyNames?: boolean) {
  const list = (Array.isArray(packages) ? packages : [packages]).map(validateConnectPackage);
  const byId = new Map(list.map(pkg => [pkg.id, pkg]));
  if (list.length !== byId.size) throw new Error("Duplicate package ID in OpenAPI catalog");
  const { selected: exposed, commands } = indexGatewayCatalog(list, "openapi", qualifyNames);
  if (commands.has(".") || commands.has("..")) throw new Error("OpenAPI operation name cannot be a dot segment");
  return { byId, commands, exposed };
}

function failureStatus(result: DriverExecutionResult): 403 | 502 {
  return (result as { statusCode?: number }).statusCode === 403 ||
    /denied by policy|blocked by policy|requires approval|not approved|not authorized|write-enabled plist binding|AX_SECURE_FIELD_BLOCKED/i
      .test(result.error ?? "") ? 403 : 502;
}

export class OpenApiGatewayServer {
  private readonly dispatcher = new DriverDispatcher();
  private readonly opening = new PendingHttpBinds<OpenApiHttpListener>();
  private readonly listeners = new Set<OpenApiHttpListener>();
  private readonly authDigest?: Buffer;
  private catalog: ReturnType<typeof buildCatalog>;
  private closing?: Promise<void>;
  private cachedSpec?: { base: string; body: Buffer; tag: string };

  constructor(packages: ConnectPackage | readonly ConnectPackage[], private readonly options: OpenApiGatewayOptions = {}) {
    if (options.bearerToken !== undefined) {
      if (!/^[A-Za-z0-9._~+/-]+=*$/.test(options.bearerToken)) throw new Error("Invalid OpenAPI bearer token");
      this.authDigest = digest("Bearer " + options.bearerToken);
    }
    this.catalog = buildCatalog(packages, options.qualifyOperationNames);
  }

  updatePackages(packages: ConnectPackage | readonly ConnectPackage[]): void {
    if (this.closing) throw new Error("OpenAPI gateway is closed");
    this.catalog = buildCatalog(packages, this.options.qualifyOperationNames);
    this.cachedSpec = undefined;
  }

  spec(baseUrl?: string) {
    return openApiDocument([...this.catalog.commands.values()], this.catalog.exposed,
      { serverUrl: baseUrl, bearerAuth: Boolean(this.authDigest) });
  }

  private serveSpec(req: IncomingMessage, res: ServerResponse, base: string): void {
    let doc = this.cachedSpec;
    if (doc?.base !== base) {
      const body = Buffer.from(JSON.stringify(this.spec(base)));
      doc = { base, body, tag: '"' + createHash("sha256").update(body).digest("hex") + '"' };
      if (body.length <= 8 * 1024 * 1024) this.cachedSpec = doc;
    }
    res.setHeader("etag", doc.tag);
    res.setHeader("cache-control", "private, no-cache");
    res.setHeader("x-content-type-options", "nosniff");
    if (matchesEntityTag(req.headers["if-none-match"], doc.tag)) {
      res.writeHead(304);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": doc.body.length });
    res.end(req.method === "HEAD" ? undefined : doc.body);
  }

  listen(options?: { port?: number }): Promise<OpenApiHttpListener> {
    if (this.closing) return Promise.reject(new Error("OpenAPI gateway is closed"));
    return this.opening.track(this.openListener(options));
  }

  private async openListener(options?: { port?: number }): Promise<OpenApiHttpListener> {
    const requested = options?.port ?? 0;
    if (!Number.isInteger(requested) || requested < 0 || requested > 65535) throw new Error("Invalid OpenAPI port");
    let port: number;
    const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
      void this.handle(req, res, port).catch(error => {
        if (res.headersSent) { res.end(); return; }
        json(res, error instanceof HttpError ? error.status : 502, { ok: false, error: errorMessage(error) });
      });
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once("error", onError);
      server.listen(requested, "127.0.0.1", () => { server.off("error", onError); resolve(); });
    });
    const address = server.address()!;
    if (typeof address === "string") throw new Error("Expected a loopback TCP address");
    port = address.port;
    const url = "http://127.0.0.1:" + port;
    let closing: Promise<void> | undefined;
    const listener: OpenApiHttpListener = { url, specUrl: url + "/openapi.json", port, close: () => closing ??=
      new Promise<void>((resolve, reject) => {
        server.close(error => { this.listeners.delete(listener); error ? reject(error) : resolve(); });
        server.closeAllConnections();
      }),
    };
    this.listeners.add(listener);
    if (this.closing) { await listener.close(); throw new Error("OpenAPI gateway is closed"); }
    return listener;
  }

  private async handle(req: IncomingMessage, res: ServerResponse, port: number): Promise<void> {
    const host = "127.0.0.1:" + port;
    const base = "http://" + host;
    if (req.headers.host !== host || (req.headersDistinct.host?.length ?? 0) !== 1 ||
        (req.headers.origin !== undefined && req.headers.origin !== base)) throw new HttpError(403, "Untrusted Host or Origin");
    if (this.authDigest && (!req.headers.authorization ||
        !timingSafeEqual(this.authDigest, digest(req.headers.authorization)))) {
      res.setHeader("www-authenticate", "Bearer");
      throw new HttpError(401, "Bearer authentication required");
    }
    if (!req.url?.startsWith("/") || /^\/[\\/]/.test(req.url)) throw new HttpError(400, "Invalid request URL");
    const url = new URL(req.url, base);
    const catalog = this.catalog;
    if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true, operations: catalog.commands.size });
    if (url.pathname === "/openapi.json" && (req.method === "GET" || req.method === "HEAD")) return this.serveSpec(req, res, base);
    const route = /^\/capabilities\/([A-Za-z0-9_.-]+)$/.exec(url.pathname);
    const command = route && catalog.commands.get(route[1]);
    if (!command || req.method !== "POST") throw new HttpError(404, "Unknown OpenAPI route");
    const { pkg, capability } = command;
    let input;
    try { input = validateCapabilityInput(capability, await readBody(req)); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, errorMessage(error));
    }
    const dryRun = this.options.context?.dryRun === true || req.headers["x-ec-dry-run"] === "true" ||
      url.searchParams.get("dryRun") === "true";
    const controller = new AbortController();
    res.once("close", () => controller.abort(new Error("OpenAPI request disconnected")));
    if (res.destroyed || this.closing) controller.abort(new Error("OpenAPI request disconnected"));
    const context = this.options.context;
    const signal = context?.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
    signal.throwIfAborted();
    const result = await executeGatewayCommand(this.dispatcher, this.options.executor, pkg, capability.id, input, { ...context, signal, dryRun,
      resolvePackage: id => catalog.byId.get(id) ?? context?.resolvePackage?.(id) });
    if (!result.ok) return json(res, failureStatus(result), { ok: false, error: result.error ?? "Capability failed" });
    if (!dryRun && capability.outputSchema?.type === "object") validateCapabilityOutput(capability, result.output);
    json(res, 200, dryRun || req.headers["x-ec-envelope"] === "true" ? result : result.output ?? null);
  }

  close(): Promise<void> {
    this.cachedSpec = undefined;
    return this.closing ??= this.stop();
  }

  private async stop(): Promise<void> {
    const results = await Promise.allSettled([this.opening.settle(), ...[...this.listeners].map(listener => listener.close()),
      this.dispatcher.close()]);
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }
}
