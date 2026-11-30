import { defineConfig } from "tsdown";
export default defineConfig({
  entry: ["src/index.ts", "src/testing.ts"],
  dts: true,
  format: ["esm"],
  platform: "node",
  fixedExtension: false,
});
