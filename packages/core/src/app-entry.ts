import type { BrickApp } from "./server";

/**
 * Whether a value is an app made by `brick()`. It checks for the methods and
 * `definition` a `BrickApp` has, so it also recognizes one built by another copy
 * of the package.
 *
 * @param app - Anything, such as the default export of an entry file.
 */
export function isBrickApp(app: unknown): app is BrickApp {
  if (!app || typeof app !== "object") return false;
  const { fetch, listen, definition } = app as Partial<BrickApp>;
  return (
    typeof fetch === "function" &&
    typeof listen === "function" &&
    !!definition &&
    typeof definition === "object" &&
    Array.isArray(definition.services) &&
    typeof definition.prefix === "string"
  );
}

/**
 * Check that a module's default export is an app ready to be served, for tools
 * that load an entry file.
 *
 * @throws When it is not a `BrickApp`, or it already called `.listen()`: the
 * entry must only build the app, and leave listening to the server bootstrap.
 */
export function requireBrickApp(app: unknown): BrickApp {
  if (!isBrickApp(app))
    throw new Error(
      "Brick: the entry module must default-export a BrickApp created by brick().",
    );
  if (app.server)
    throw new Error(
      "Brick: the app entry must not call .listen(); use a separate server bootstrap.",
    );
  return app;
}
