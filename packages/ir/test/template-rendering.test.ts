import { expect, it } from "vitest";
import { interpolateString } from "../dist/index.js";

it("decodes escaped template delimiters without rewriting inserted or literal data", () => {
  const data = "\0EC_OPEN_BRACE\0{{another}}\0EC_CLOSE_BRACE\0";
  expect(interpolateString("\\{{example\\}} {{value}} " + data.replace("{{another}}", ""), { value: data }))
    .toBe("{{example}} " + data + " \0EC_OPEN_BRACE\0\0EC_CLOSE_BRACE\0");
  expect(interpolateString("{{value}}/{{missing ?? 'ok'}}", { value: 0 })).toBe("0/ok");
});
