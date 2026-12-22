import type { App } from "./server";

/**
 * Whether a value is an app made by `Brick.App()`. It checks for the methods and
 * `definition` an `App` has, so it also recognizes one built by another copy
 * of the package.
 *
 * @param app - Anything, such as the default export of an entry file.
 */
export function isBrickApp(app: unknown): app is App {
  if (!app || typeof app !== "object") return false;
  const { fetch, listen, definition } = app as Partial<App>;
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
 * @throws When it is not an `App`, or it already called `.listen()`: the
 * entry must only build the app, and leave listening to the server bootstrap.
 */
export function requireBrickApp(app: unknown): App {
  if (!isBrickApp(app))
    throw new Error(
      "Brick: the entry module must default-export an app made with Brick.App().",
    );
  if (app.server)
    throw new Error(
      "Brick: the app entry must not call .listen(); use a separate server bootstrap.",
    );
  return app;
}
