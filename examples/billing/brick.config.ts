import { defineConfig } from "@brickkit/cli/config";

export default defineConfig({
  dev: { port: 4400, dashboard: false },
  lint: { presets: ["recommended", "layout"] },
});
