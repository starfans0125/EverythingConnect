import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    server: {
      // Exercise built packages using Node's ESM loader, including import.meta.resolve.
      deps: { external: [/\/(?:packages|apps)\/[^/]+\/dist\//] },
    },
  },
});
