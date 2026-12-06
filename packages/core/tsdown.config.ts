import { defineConfig } from "tsdown";

// Publish bundle: ESM for Node 18+ and bundler consumers (Vite/Nitro).
// Dependencies and node builtins stay external; only workspace source is
// bundled. Entries mirror the package.json "exports" map.
export default defineConfig({
  dts: true,
  // TS 7 emits declarations for the whole tsconfig project; scope it to src.
  tsconfig: "tsconfig.build.json",
  fixedExtension: false,
  hash: false,
  entry: {
    index: "src/index.ts",
    client: "src/client/index.ts",
    "tanstack-query": "src/client/tanstack-query.ts",
    pg: "src/pg.ts",
    workflow: "src/workflow.ts",
    testing: "src/testing.ts",
  },
  format: ["esm"],
  outDir: "dist",
  // Keep shared declaration chunks from colliding with public entry files.
  outputOptions: { chunkFileNames: "chunks/[name].js" },
  platform: "node",
  sourcemap: true,
});
