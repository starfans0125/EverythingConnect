import { validateConnectPackage } from "@everything-connect/ir";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { McpGatewayServer, OpenApiGatewayServer } from "../dist/index.js";

const fixture = () => validateConnectPackage({
  irVersion: "1.0", sourceType: "custom", id: "records", name: "Records", version: "1.0.0", description: "",
  sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
  capabilities: [{ id: "read", name: "Read", description: "", safetyLevel: "read-only", evidence: [],
    binding: { type: "exec", binary: "echo", argsTemplate: [] },
    inputSchema: { type: "object", required: ["label"], properties: { label: { type: "string" } } },
    outputSchema: { type: "object", required: ["label"], properties: { label: { type: "string" } } } }],
});

it("keeps executor changes to root and resolved definitions local to one request", async () => {
  const root = fixture(), related = { ...fixture(), id: "related", name: "Related" };
  const external = { ...fixture(), id: "external", name: "External" };
  const observed: string[][] = [];
  const gateway = new OpenApiGatewayServer([root, related], {
    context: { resolvePackage: id => id === "external" ? external : undefined },
    executor(pkg, _, args, ctx) {
      const other = ctx.resolvePackage!("related")!, outside = ctx.resolvePackage!("external")!;
      expect(ctx.resolvePackage!("records")).toBe(pkg);
      expect(ctx.resolvePackage!("related")).toBe(other);
      expect(ctx.resolvePackage!("unknown")).toBeUndefined();
      observed.push([pkg.name, other.name, outside.name]);
      pkg.name = other.name = outside.name = "Edited";
      pkg.capabilities[0].inputSchema.required = [];
      pkg.capabilities[0].outputSchema!.required = [];
      return { ok: true, durationMs: 0, output: args.label === "invalid-result" ? {} : args };
    },
  });
  try {
    const { url, specUrl } = await gateway.listen();
    const original = await (await fetch(specUrl)).text();
    const post = (input: unknown) => fetch(url + "/capabilities/records.read", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    });
    expect((await post({ label: "invalid-result" })).status).toBe(502);
    expect((await post({})).status).toBe(400);
    expect(await (await post({ label: "ok" })).json()).toEqual({ label: "ok" });
    expect(observed).toEqual(Array(2).fill(["Records", "Related", "External"]));
    expect(external.name).toBe("External");
    expect(await (await fetch(specUrl)).text()).toBe(original);
  } finally { await gateway.close(); }
});

it("serves MCP documents and package-specific prompts from the active snapshot", async () => {
  const first = fixture(), second = { ...fixture(), id: "other" };
  const gateway = new McpGatewayServer([first, second]);
  const client = new Client({ name: "catalog-reader", version: "1" });
  try {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await gateway.connect(b);
    await client.connect(a);
    const uri = "econnect://packages/records/ir";
    const read = async () => {
      const resource = (await client.readResource({ uri })).contents[0];
      if (!("text" in resource)) throw new Error("Expected a text resource");
      return resource.text;
    };
    const guidance = async () => {
      const content = (await client.getPrompt({ name: "use-records" })).messages[0].content;
      if (content.type !== "text") throw new Error("Expected a text prompt");
      return JSON.parse(content.text);
    };
    expect((await client.listResources()).resources).toHaveLength(6);
    first.name = "Edited after publication";
    expect(JSON.parse(await read()).name).toBe("Records");
    expect((await guidance()).tools.map((row: { tool: string }) => row.tool)).toEqual(["records.read"]);
    await read();
    gateway.updatePackages([first]);
    expect(JSON.parse(await read()).name).toBe(first.name);
    expect((await guidance()).tools.map((row: { tool: string }) => row.tool)).toEqual(["read"]);
    await expect(client.readResource({ uri: "econnect://packages/other/ir" })).rejects.toThrow(/unknown resource/i);
  } finally { await client.close(); await gateway.close(); }
});

it("validates authenticated OpenAPI reads against the document for this listener and catalog", async () => {
  const root = fixture();
  root.name = "记录";
  const gateway = new OpenApiGatewayServer(root, { bearerToken: "spec-reader" });
  try {
    const first = await gateway.listen(), second = await gateway.listen();
    const headers = { authorization: "Bearer spec-reader" };
    const get = (url: string, tag?: string, method = "GET") => fetch(url, {
      method, headers: { ...headers, ...(tag ? { "if-none-match": tag } : {}) },
    });
    const fresh = await get(first.specUrl);
    const tag = fresh.headers.get("etag")!;
    const body = await fresh.text();
    expect(tag).toMatch(/^"[a-f0-9]{64}"$/);
    expect(JSON.parse(body).servers).toEqual([{ url: first.url }]);
    const head = await get(first.specUrl, undefined, "HEAD");
    expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));
    expect(await head.text()).toBe("");
    for (const match of [tag, "W/" + tag, '"old,version", W/' + tag, "*"]) {
      const unchanged = await get(first.specUrl, match);
      expect(unchanged.status).toBe(304);
      expect(unchanged.headers.get("etag")).toBe(tag);
      expect(await unchanged.text()).toBe("");
    }
    expect((await get(first.specUrl, tag, "HEAD")).status).toBe(304);
    expect((await get(first.specUrl, tag + ", invalid")).status).toBe(200);
    const unauthorized = await fetch(first.specUrl, { headers: { "if-none-match": "*" } });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.has("etag")).toBe(false);
    const other = await get(second.specUrl, tag);
    expect(other.status).toBe(200);
    expect(await other.json()).toMatchObject({ servers: [{ url: second.url }] });
    expect(() => gateway.updatePackages([root, root])).toThrow(/Duplicate/);
    expect((await get(first.specUrl, tag)).status).toBe(304);
    gateway.updatePackages([]);
    const changed = await get(first.specUrl, tag);
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(tag);
    expect(await changed.json()).toHaveProperty("paths", {});
  } finally { await gateway.close(); }
});

it("settles overlapping OpenAPI binds before close returns and releases their ports", async () => {
  const gateway = new OpenApiGatewayServer([]);
  const active = await gateway.listen();
  const previous = await gateway.listen();
  await previous.close();
  let outcome: string | undefined;
  const opening = gateway.listen({ port: previous.port }).then(() => { outcome = "opened"; },
    (error: Error) => { outcome = error.message; });
  try {
    const closing = gateway.close();
    expect(gateway.close()).toBe(closing);
    await closing;
    expect(outcome).toMatch(/closed/i);
    await expect(fetch(active.specUrl)).rejects.toThrow();
    await expect(fetch(previous.specUrl)).rejects.toThrow();
    await expect(gateway.listen()).rejects.toThrow(/closed/i);
  } finally { await opening; await gateway.close(); }
});

it("rejects ambiguous OpenAPI inputs before custom execution", async () => {
  let calls = 0;
  const gateway = new OpenApiGatewayServer(fixture(), { executor: (_pkg, _id, input) => {
    calls++; return { ok: true, durationMs: 0, output: input };
  } });
  try {
    const listener = await gateway.listen();
    const post = (body: string) => fetch(listener.url + "/capabilities/read", { method: "POST", headers: { "content-type": "application/json" }, body });
    expect((await post('{"label":"weekly","\\u006cabel":"daily"}')).status).toBe(400);
    expect(calls).toBe(0);
    expect(await (await post('{"label":"weekly"}')).json()).toEqual({ label: "weekly" });
    expect(calls).toBe(1);
  } finally { await gateway.close(); }
});
