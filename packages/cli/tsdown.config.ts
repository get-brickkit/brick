import { defineConfig } from "tsdown";

// Publish bundle: ESM for Node 18+ and bundler consumers (Vite/Nitro).
// node_modules stay external; only this package's source is bundled, with
// @brickkit/core/client: it is plain code the CLI reads values from, and an
// app need not install @brickkit/core. Only `brick db migrate` imports the
// rest of it, at run time, from the app's install: it applies migrations with
// the app's own `migrateDatabase`. Entries mirror package.json "exports" plus the bin.
export default defineConfig({
  dts: true,
  // TS 7 emits declarations for the whole tsconfig project; scope it to src.
  tsconfig: "tsconfig.build.json",
  fixedExtension: false,
  hash: false,
  entry: [
    "src/index.ts",
    "src/bin.ts",
    "src/config.ts",
    "src/app-guard.ts",
    "src/serve.ts",
    "src/production-dashboard.ts",
    "src/vite.ts",
    "src/dev-worker.ts",
    "src/dev-reporter.ts",
    "src/lint/eslint.ts",
    "src/lint/oxlint.ts",
  ],
  deps: { alwaysBundle: ["@brickkit/core/client"] },
  format: ["esm"],
  outDir: "dist",
  platform: "node",
  sourcemap: true,
});
