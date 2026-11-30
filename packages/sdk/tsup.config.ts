import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    playwright: "src/playwright.ts",
    adapters: "src/adapters.ts",
    emitters: "src/emitters.ts",
    ai: "src/ai.ts",
    orchestrator: "src/orchestrator.ts",
    mcp: "src/mcp.ts",
    presets: "src/presets.ts",
    studio: "src/studio.ts",
    "bin/cli": "src/bin/cli.ts",
    "bin/mcp": "src/bin/mcp.ts",
    "worker/browser-worker": "src/worker/browser-worker.ts",
  },
  format: ["esm", "cjs"],
  dts: {
    resolve: [/^@astrake\/recorder-(?!core-)/],
  },
  target: "es2022",
  splitting: false,
  shims: true,
  clean: true,
  noExternal: [/^@astrake\/recorder-(?!core-)/],
  external: [
    /^node:/,
    /^@astrake\/recorder-core-/,
    "@modelcontextprotocol/sdk",
    /^@modelcontextprotocol\/sdk\//,
    "fflate",
    "playwright",
    /^playwright\//,
    "ws",
    "zod",
    /^zod\//,
  ],
});
