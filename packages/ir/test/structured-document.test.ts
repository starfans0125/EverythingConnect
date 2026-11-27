import { expect, it } from "vitest";
import { parseStructuredDocument, stringifyStructuredDocument } from "../dist/document.js";

it("preserves generated and compact JSON with escaped keys, Unicode and JSON-looking strings", () => {
  const nested = JSON.parse('{"__proto__":"data","quoted\\"key":42,"01":"yes"}');
  const value = [nested, { title: "工具包 🦉", raw: "a\\b\n[true]", lone: "\ud800", tiny: 1e-15 }, null];
  for (const source of [stringifyStructuredDocument(value, "json"), JSON.stringify(value), JSON.stringify(value) + "\n"]) {
    const parsed = parseStructuredDocument(source);
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(value));
    expect(Object.hasOwn((parsed as typeof value)[0]!, "__proto__")).toBe(true);
  }
});

it("retains strict duplicate-key and alias handling for noncanonical JSON and YAML", () => {
  for (const source of ['{"scope":{"a":1,"a":2}}', '{"a": 1, "\\u0061": 1}', "a: 1\na: 2", "a: &v [1]\nb: *v"]) {
    expect(() => parseStructuredDocument(source)).toThrow();
  }
  expect(parseStructuredDocument('{ "items": [1, 2] }')).toEqual({ items: [1, 2] });
  expect(parseStructuredDocument("items:\n  - one\n  - two")).toEqual({ items: ["one", "two"] });
});

it("preserves escaped text and duplicate-key checks for BOM and CRLF documents", () => {
  const value = { note: "one\r\ntwo", title: "记录" };
  const document = stringifyStructuredDocument(value, "json").replaceAll("\n", "\r\n");
  for (const prefix of ["", "\ufeff"]) {
    expect(parseStructuredDocument(prefix + document)).toEqual(value);
    expect(() => parseStructuredDocument(prefix + '{\r\n  "a": 1,\r\n  "a": 2\r\n}\r\n')).toThrow();
  }
});

it("checks decoded field names within each JSON object while preserving native number and string values", () => {
  const text = JSON.stringify([{ 'a"b': "},[{: \"x\":1", nested: { "a\\b": 1 } }, { 'a"b': "🚉" }], null, 4);
  expect(parseStructuredDocument(" \t" + text)).toEqual(JSON.parse(text));
  expect(Object.is((parseStructuredDocument('{ "n": -0 }') as { n: number }).n, -0)).toBe(true);
  for (const body of ['{"a":1,"\\u0061":2}', '{"🚉":1,"\\ud83d\\ude89":2}', '{"x":[{"n":1,"n":2}]}']) {
    expect(() => parseStructuredDocument(body)).toThrow(/duplicate/i);
  }
  expect(parseStructuredDocument("{notes: [one, two]}")).toEqual({ notes: ["one", "two"] });
});

it("preserves independently constructed member names across differently escaped and indented documents", () => {
  let state = 73;
  const next = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
  const labels = ["x", "{", "}", ":", 'a"b', "\\", "", "\t", "\0", "notes", "🚉", "a\\b", "\ud800", "e\u0301"];
  function sample(depth: number): unknown {
    if (!depth) return labels[next(labels.length)];
    if (next(3) === 0) return Array.from({ length: next(4) }, () => sample(depth - 1));
    return Object.fromEntries(Array.from({ length: 1 + next(5) }, () => [labels[next(labels.length)], sample(depth - 1)]));
  }
  for (let i = 0; i < 400; i++) {
    const record = sample(3);
    expect(parseStructuredDocument(" " + JSON.stringify(record, null, "\t"))).toEqual(record);
  }
});
