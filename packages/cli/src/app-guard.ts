import type { BrickApp } from "@brickkit/effect";
import type { ArchitectureSchema } from "./dashboard-protocol";

/** Whether a value is an app made by `brick()` of `@brickkit/effect`. */
export function isBrickApp(app: unknown): app is BrickApp {
  if (!app || typeof app !== "object") return false;
  const { fetch, listen, architecture, clientContract, definition } =
    app as Partial<BrickApp>;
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

/** The architecture of an app, as `/_brick/services` serves it. */
export const architectureOf = (app: BrickApp) =>
  app.architecture() as ArchitectureSchema;

/**
 * Check that a module's default export is an app ready to be served.
 *
 * @throws When it is not an app, or it already called `.listen()`: the entry
 * must only build the app, and leave listening to the server bootstrap.
 */
export function requireBrickApp(app: unknown): BrickApp {
  if (!isBrickApp(app))
    throw new Error(
      "Brick: the entry module must default-export a BrickApp created by brick() of @brickkit/effect.",
    );
  if (app.server)
    throw new Error(
      "Brick: the app entry must not call .listen(); use a separate server bootstrap.",
    );
  return app;
}
