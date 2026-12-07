import { defineConfig } from "@brickkit/cli/config";

export default defineConfig({
  entry: "src/app.ts",
  client: { output: "_brick/contract.ts" },
  lint: { presets: ["recommended", "layout"] },
});
