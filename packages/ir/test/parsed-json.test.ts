import { expect, it } from "vitest";
import { parseJsonValue, SYNTAX_LIMITS, validateJsonStructure } from "../dist/index.js";

it("applies identical structural limits to wire JSON and in-memory values", () => {
  const inputs = ['{"标签":["🙂",false,null,3.5]}', '[["a"],["b"]]', '1e999', '9007199254740993', '{"nested":{"constructor":"reserved"}}'];
  for (const input of inputs) for (const limits of [SYNTAX_LIMITS, { ...SYNTAX_LIMITS, depth: 1 },
    { ...SYNTAX_LIMITS, nodes: 3 }, { ...SYNTAX_LIMITS, bytes: 10 }]) {
    let expected: unknown;
    try { expected = JSON.parse(input); validateJsonStructure(expected, limits); }
    catch (error) {
      expect(() => parseJsonValue(input, limits)).toThrow((error as Error).message);
      continue;
    }
    expect(parseJsonValue(input, limits)).toEqual(expected);
  }
  let called = false;
  const local = { get computed() { called = true; return 1; } };
  expect(() => validateJsonStructure(local)).toThrow(/data properties/);
  expect(called).toBe(false);
});
