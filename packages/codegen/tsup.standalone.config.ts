import { defineConfig } from "tsup";

export default defineConfig({
  entry: { runtime: "src/standalone.ts" },
  format: ["esm"],
  outDir: "dist/standalone",
  outExtension: () => ({ js: ".mjs" }),
  splitting: false,
  noExternal: [/^@everything-connect\//],
  external: [
    "ajv", "ajv-formats", "yaml", "zod", "ws",
    "@agentclientprotocol/sdk", "@modelcontextprotocol/sdk",
  ],
});
