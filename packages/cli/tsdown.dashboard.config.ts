import { defineConfig } from "tsdown";

// Types for `@brickkit/cli/dashboard`, the UI kit a dashboard extension
// imports. Its code is the dashboard's own kit.js (scripts/build-dashboard.ts),
// so only the declarations are built here. Effect, Effect UI, UI SDK and Brick's
// own packages stay imports: the project installs them, and the types it writes
// against must be the ones it installed, not a copy inside this file.
export default defineConfig({
  entry: { dashboard: "dashboard/kit.ts" },
  tsconfig: "tsconfig.dashboard.json",
  dts: { dtsOnly: true },
  deps: {
    onlyBundle: false,
    neverBundle: [
      /^effect(\/|$)/,
      /^@effect\//,
      /^@ui-sdk\//,
      /^@brickkit\//,
      /^@opentelemetry\//,
    ],
  },
  format: ["esm"],
  outDir: "dist",
  clean: false,
  platform: "browser",
});
