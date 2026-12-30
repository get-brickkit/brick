import { defineConfig } from "tsdown";
export default defineConfig({
  entry: {
    index: "src/index.ts",
    client: "src/client/index.ts",
    "tanstack-query": "src/client/tanstack-query.ts",
    host: "src/host.ts",
    part: "src/part-entry.ts",
    testing: "src/testing.ts",
    node: "src/node-entry.ts",
    "platform/bun": "src/platform/bun.ts",
    "platform/node": "src/platform/node.ts",
    "platform/web": "src/platform/web.ts",
  },
  // Kept, so whoever installs or bundles the package picks the file of its runtime.
  deps: { neverBundle: ["#brick-platform"] },
  dts: true,
  fixedExtension: false,
  // The agent skill ships in the package, so `skills sync` finds it in node_modules.
  copy: [{ from: "../../skills/brick", to: "dist/skills" }],
});
