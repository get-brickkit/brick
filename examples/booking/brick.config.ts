import { defineConfig } from "@brickkit/cli/config";

export default defineConfig({
  dev: { port: 4100 },
  lint: { presets: ["recommended", "layout"] },
});
