import { defineConfig } from "tsdown";
export default defineConfig({
  entry: ["src/index.ts", "src/testing.ts"],
  dts: true,
  format: ["esm"],
  platform: "node",
  fixedExtension: false,
  // The agent skill ships in the package, so `skills sync` finds it in node_modules.
  copy: [{ from: "../../skills/brick", to: "dist/skills" }],
});
