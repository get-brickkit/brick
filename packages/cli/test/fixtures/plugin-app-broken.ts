import * as Brick from "@brickkit/core";

// A plugin whose dashboard extension does not build.
const broken = Brick.Plugin({
  name: "@acme/brick-broken",
  dashboard: "./plugin-dashboard/broken.ts",
  app: () => {},
});
export default Brick.App({
  services: [Brick.Service("broken-plugin-host")],
  requestLogging: false,
  plugins: [broken()],
});
