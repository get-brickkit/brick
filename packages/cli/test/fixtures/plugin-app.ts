import * as Brick from "@brickkit/core";

// A plugin that ships a dashboard extension, for `brick build`.
const comments = Brick.Plugin({
  name: "@acme/brick-comments",
  dashboard: "./plugin-dashboard/index.ts",
  app: () => {},
});
export default Brick.App({
  services: [Brick.Service("plugin-host")],
  requestLogging: false,
  plugins: [comments()],
});
