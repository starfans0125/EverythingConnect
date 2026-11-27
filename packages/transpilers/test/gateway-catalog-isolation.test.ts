import { validateConnectPackage } from "@everything-connect/ir";
import { expect, it } from "vitest";
import { OpenApiGatewayServer } from "../dist/index.js";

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
