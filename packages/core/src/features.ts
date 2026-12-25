import { shared } from "./shared";

declare global {
  // What `brick build --compile` defines, with Bun's `define`. Read each with `typeof` where the code is, as the
  // bundler drops a branch only when it can see the test.
  var BRICK_COMPILED: true | undefined;
  var BRICK_WITHOUT_FILES: true | undefined;
  var BRICK_WITHOUT_OPENAPI: true | undefined;
  var BRICK_WITHOUT_PLUGINS: true | undefined;
  var BRICK_WITHOUT_SOCKETS: true | undefined;
  var BRICK_WITHOUT_TELEMETRY: true | undefined;
  var BRICK_WITHOUT_WEBHOOKS: true | undefined;
  var BRICK_WITHOUT_WORKFLOWS: true | undefined;
}

export type Feature =
  | "files"
  | "openapi"
  | "plugins"
  | "sockets"
  | "telemetry"
  | "webhooks"
  | "workflows";

/**
 * What an app may do without. `brick build --compile` reads which of them the
 * app used while it loaded, and defines `BRICK_WITHOUT_<FEATURE>` for the rest:
 * the code behind a missing one is then not in the executable.
 */
const used = (shared[Symbol.for("brickkit.core.features")] ??=
  new Set()) as Set<Feature>;

const without = new Set<Feature | "">([
  typeof BRICK_WITHOUT_FILES === "undefined" ? "" : "files",
  typeof BRICK_WITHOUT_OPENAPI === "undefined" ? "" : "openapi",
  typeof BRICK_WITHOUT_PLUGINS === "undefined" ? "" : "plugins",
  typeof BRICK_WITHOUT_SOCKETS === "undefined" ? "" : "sockets",
  typeof BRICK_WITHOUT_TELEMETRY === "undefined" ? "" : "telemetry",
  typeof BRICK_WITHOUT_WEBHOOKS === "undefined" ? "" : "webhooks",
  typeof BRICK_WITHOUT_WORKFLOWS === "undefined" ? "" : "workflows",
]);

/** Note that the app uses `feature`. Throws in an executable that was built without it. */
export function useFeature(feature: Feature): void {
  if (without.has(feature))
    throw new Error(
      `Brick: this executable was built without ${feature}. brick build --compile leaves out what the app does not use while it loads, and what build.trim.remove names: take 'brick:${feature}' out of build.trim.remove if it is there, and build it with the same configuration it runs with, or keep it with build.trim.allow: ['brick:${feature}'].`,
    );
  used.add(feature);
}
