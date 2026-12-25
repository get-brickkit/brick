import { defineConfig } from "tsdown";
export default defineConfig({
  entry: { cloudflare: "src/cloudflare/index.ts" },
  dts: true,
  fixedExtension: false,
});
