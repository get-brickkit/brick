import type * as Brick from "@brickkit/core";
import type { ArchitectureSchema } from "./dashboard-protocol";

/** Whether a value is an app made by `Brick.App()` of `@brickkit/core`. */
export function isBrickApp(app: unknown): app is Brick.App {
  if (!app || typeof app !== "object") return false;
  const { fetch, listen, architecture, clientContract, definition } =
    app as Partial<Brick.App>;
  return (
    typeof fetch === "function" &&
    typeof listen === "function" &&
    typeof architecture === "function" &&
    typeof clientContract === "function" &&
    !!definition &&
    typeof definition === "object" &&
    Array.isArray(definition.services) &&
    typeof definition.prefix === "string"
  );
}

/**
 * The app an entry module exports: its default export, else the one named `app`.
 *
 * @throws When it exports two different apps, as the default and as `app`.
 */
export function exportedApp(module: {
  readonly default?: unknown;
  readonly app?: unknown;
}): unknown {
  const { default: main, app } = module;
  if (isBrickApp(main) && isBrickApp(app) && main !== app)
    throw new Error(
      "Brick: the entry module exports two different apps, its default export and `app`. Export one, or the same app as both.",
    );
  return isBrickApp(main) || !isBrickApp(app) ? main : app;
}

/** The architecture of an app, as `/_brick/services` serves it. */
export const architectureOf = (app: Brick.App) =>
  app.architecture() as ArchitectureSchema;

/**
 * Check that what a module exports is an app ready to be served.
 *
 * @throws When it is not an app, or it already called `.listen()`: the entry
 * must only build the app, and leave listening to the server bootstrap.
 */
export function requireBrickApp(app: unknown): Brick.App {
  if (!isBrickApp(app))
    throw new Error(
      "Brick: the entry module must export an app made with Brick.App(), as its default export or as `app`.",
    );
  if (app.server)
    throw new Error(
      "Brick: the app entry must not call .listen(); use a separate server bootstrap.",
    );
  return app;
}
