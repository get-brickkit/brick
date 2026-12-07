import { defineConfig } from "@brickkit/cli/config";

export default defineConfig({
  generated: "generated",
  dev: { port: 4100 },
  lint: { presets: ["recommended", "layout"] },
});
