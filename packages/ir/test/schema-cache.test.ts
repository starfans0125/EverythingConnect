import { expect, it } from "vitest";
import { getSchemaCacheStats, validateCapabilityInput } from "../dist/index.js";

it("preserves formats and local references for retained validators across compiler rotations", () => {
  for (const dialect of ["http://json-schema.org/draft-07/schema#", "https://json-schema.org/draft/2020-12/schema"]) {
    const cap = { inputSchema: { $schema: dialect, type: "object", properties: { site: { $ref: "#/definitions/link" } },
      definitions: { link: { type: "string", format: "uri" } } } };
    expect(validateCapabilityInput(cap, { site: "https://example.com" })).toEqual({ site: "https://example.com" });
    for (let i = 0; i < 520; i++) {
      validateCapabilityInput({ inputSchema: { $schema: dialect, type: "object", maxProperties: i } }, {});
    }
    expect(getSchemaCacheStats().size).toBeLessThanOrEqual(512);
    for (const owner of [cap, structuredClone(cap)]) {
      expect(() => validateCapabilityInput(owner, { site: "bad uri" })).toThrow(/Invalid capability input/);
    }
  }
});

it("uses the current nested schema after an in-place edit and isolates other callers' validators", () => {
  const cap = { inputSchema: { type: "object", properties: { size: { type: "integer", maximum: 20 } } } };
  const original = structuredClone(cap);
  expect(validateCapabilityInput(cap, { size: 15 })).toEqual({ size: 15 });
  expect(validateCapabilityInput(original, { size: 15 })).toEqual({ size: 15 });
  cap.inputSchema.properties.size.maximum = 10;
  expect(() => validateCapabilityInput(cap, { size: 15 })).toThrow(/Invalid capability input/);
  expect(validateCapabilityInput(original, { size: 15 })).toEqual({ size: 15 });
  cap.inputSchema.properties.size.maximum = 20;
  expect(validateCapabilityInput(cap, { size: 15 })).toEqual({ size: 15 });
});
