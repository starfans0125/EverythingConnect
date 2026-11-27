import { expect, it } from "vitest";
import { interpolateString, resolvePipelineStepArgs } from "../dist/index.js";

it("decodes escaped template delimiters without rewriting inserted or literal data", () => {
  const data = "\0EC_OPEN_BRACE\0{{another}}\0EC_CLOSE_BRACE\0";
  expect(interpolateString("\\{{example\\}} {{value}} " + data.replace("{{another}}", ""), { value: data }))
    .toBe("{{example}} " + data + " \0EC_OPEN_BRACE\0\0EC_CLOSE_BRACE\0");
  expect(interpolateString("{{value}}/{{missing ?? 'ok'}}", { value: 0 })).toBe("0/ok");
});


it("uses the same inline, escaped and typed defaults when projecting pipeline steps", () => {
  const args = resolvePipelineStepArgs({
    title: "value={{steps.fetch.output.count ?? 9}}, label={{input.label ?? 'a??b'}}",
    absent: "{{input.missing ?? 'c??d'}}", "?enabled": "{{input.enabled ?? false}}",
    literal: "\\{{input.label\\}}", "?optional": "{{input.optional}}",
  }, {}, { fetch: { count: 0 } });
  expect(args).toEqual({ title: "value=0, label=a??b", absent: "c??d", enabled: false, literal: "{{input.label}}" });
});

it("spreads typed step outputs, omits missing inputs and keeps pending spreads visible in previews", () => {
  const args = { rows: [false, { $ecSpread: "steps.fetch.output" }, { $ecSpread: "missing" }] };
  expect(resolvePipelineStepArgs(args, {}, { fetch: [0, null, "{{literal}}"] })).toEqual({ rows: [false, 0, null, "{{literal}}"] });
  expect(() => resolvePipelineStepArgs(args, {}, { fetch: 0 })).toThrow(/must be an array/);
  expect(resolvePipelineStepArgs(args, {}, { fetch: [] }, {
    stepOutput: () => "pending rows", isPlaceholder: value => value === "pending rows",
  })).toEqual({ rows: [false, "pending rows"] });
});
