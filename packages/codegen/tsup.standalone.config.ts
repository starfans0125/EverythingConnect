import { defineConfig } from "tsup";

export default defineConfig({
  entry: { runtime: "src/standalone.ts" },
  format: ["esm"],
  platform: "node",
  target: "node22",
  outDir: "dist/standalone",
  outExtension: () => ({ js: ".mjs" }),
  splitting: false,
  noExternal: [/.*/],
  external: [
    /^node:/,
    "bufferutil",
    "utf-8-validate",
  ],
  banner: {
    js: "import { createRequire as __ecCreateRequire } from 'node:module'; const require = __ecCreateRequire(import.meta.url);",
  },
});
