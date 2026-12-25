import { defineConfig } from "@brickkit/cli/config";

export default defineConfig({
  client: { output: "_brick/contract.ts" },
  lint: { presets: ["recommended", "layout"] },
});
