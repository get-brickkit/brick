declare global {
  // What `brick build --compile` defines, with Bun's `define`. Read each with `typeof` where the code is, as the
  // bundler drops a branch only when it can see the test.
  var BRICK_WITHOUT_FILES: true | undefined;
  /** No part of Brick: an executable that cannot make code from text, unless `build.trim.allow` names `interpreter`. */
  var BRICK_WITHOUT_JIT: true | undefined;
  var BRICK_WITHOUT_OPENAPI: true | undefined;
  var BRICK_WITHOUT_PLUGINS: true | undefined;
  var BRICK_WITHOUT_SOCKETS: true | undefined;
  var BRICK_WITHOUT_TELEMETRY: true | undefined;
  var BRICK_WITHOUT_WEBHOOKS: true | undefined;
}

export type Feature =
  | "files"
  | "openapi"
  | "plugins"
  | "sockets"
  | "telemetry"
  | "webhooks";

/**
 * What an app may do without. `brick build --compile` reads which of them the
 * app used while it loaded, and defines `BRICK_WITHOUT_<FEATURE>` for each that
 * `build.trim.remove` names: the code behind it is then not in the executable.
 */
const FEATURES = Symbol.for("brickkit.core.features");
// `background` and `workflows` are noted beside them, only for warnings: they are no parts that a build can leave out.
const used = ((globalThis as Record<symbol, unknown>)[FEATURES] ??
  new Set()) as Set<Feature | "background" | "workflows">;
(globalThis as Record<symbol, unknown>)[FEATURES] = used;

const without = new Set<Feature | "">([
  typeof BRICK_WITHOUT_FILES === "undefined" ? "" : "files",
  typeof BRICK_WITHOUT_OPENAPI === "undefined" ? "" : "openapi",
  typeof BRICK_WITHOUT_PLUGINS === "undefined" ? "" : "plugins",
  typeof BRICK_WITHOUT_SOCKETS === "undefined" ? "" : "sockets",
  typeof BRICK_WITHOUT_TELEMETRY === "undefined" ? "" : "telemetry",
  typeof BRICK_WITHOUT_WEBHOOKS === "undefined" ? "" : "webhooks",
]);

/** Note that the app uses `feature`. Throws in an executable that was built without it. */
export function useFeature(feature: Feature): void {
  if (without.has(feature))
    throw new Error(
      `Brick: this executable was built without ${feature}. Take 'brick:${feature}' out of build.trim.remove in brick.config.ts, and build it again.`,
    );
  used.add(feature);
}

/** Note that the app made a `background()` loop, which a host that stops between requests does not run. */
export function noteBackground(): void {
  used.add("background");
}

/** Note that the app made a workflow engine or a durable run, which not every host can run. */
export function noteWorkflows(): void {
  used.add("workflows");
}

/** Whether anything in this process used `name`: it says nothing of one app. */
export function wasUsed(name: "background" | "workflows"): boolean {
  return used.has(name);
}

// One for all copies of this package: the engine may note its file through another copy than the app's.
const ENGINE_FILES = Symbol.for("brickkit.core.engine-sqlite-files");

/** The SQLite files that a workflow engine of this process keeps its state in. */
export const engineSqliteFiles: Set<string> =
  (globalThis as any)[ENGINE_FILES] ?? new Set();
(globalThis as any)[ENGINE_FILES] = engineSqliteFiles;
