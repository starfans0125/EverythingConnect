import { expect, it } from "vitest";
import { canonicalize, canonicalJson, resolveInputPath, selectPointer, parseJsonValue, SYNTAX_LIMITS, validateJsonStructure } from "../dist/index.js";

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


it("rejects holes disguised by numeric custom properties and projects only own array data", () => {
  const sparse = Array(1);
  Object.defineProperty(sparse, "4294967295", { value: 7, enumerable: true });
  expect(() => validateJsonStructure(sparse)).toThrow();
  expect(() => canonicalJson(sparse)).toThrow();
  expect(() => canonicalize(sparse)).toThrow();

  let reads = 0;
  const items = Array(2);
  Object.setPrototypeOf(items, { get 0() { reads++; return "inherited"; } });
  Object.defineProperty(items, "1", { enumerable: true, get() { reads++; return "computed"; } });
  for (const key of ["0", "1"]) {
    expect(selectPointer(items, "/" + key)).toBeUndefined();
    expect(resolveInputPath({ items }, "items." + key)).toEqual({ found: false, value: undefined });
  }
  expect(reads).toBe(0);
  const plain = [{ b: 2, a: 1 }];
  Object.setPrototypeOf(plain, { map() { throw new Error("unexpected array method"); } });
  expect(canonicalJson(plain)).toBe('[{"a":1,"b":2}]');
});
