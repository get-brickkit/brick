import type { ArchitectureSchema, BrickApp } from "@brickkit/core";
import type { ClientContractSource } from "./client-contract";
import { loadCore } from "./core";

// The app an entry exports is one of two kinds: `@brickkit/core`'s, or the
// Effect one from `@brickkit/effect`. The CLI holds no copy of the second, so it
// knows an Effect app by what it offers and reads the rest through `BrickApp`,
// which the Effect app matches wherever the CLI looks.

/** What an `@brickkit/effect` app offers beside what both kinds have. */
export interface EffectApp {
  /** What `/_brick/services` serves. */
  architecture(): ArchitectureSchema;
  /** The routes and sockets with the JSON Schemas of what travels. */
  clientContract(): ClientContractSource;
  /** The runs of its workflow engine, which the dashboard's Workflows view shows; `undefined` without an engine. */
  workflowRuns(): Promise<WorkflowRunsSource | undefined>;
}

/** What the CLI asks of an Effect app's runs; the dashboard decodes the answers. */
export interface WorkflowRunsSource {
  list(options: {
    workflow?: string | undefined;
    status?: string | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  }): Promise<unknown>;
  get(id: string): Promise<unknown>;
}

/** Whether a value is an app made by `brick()` of `@brickkit/effect`. */
export function isEffectApp(app: unknown): app is BrickApp & EffectApp {
  if (!app || typeof app !== "object") return false;
  const { fetch, listen, architecture, clientContract, definition } =
    app as Partial<BrickApp & EffectApp>;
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

/** Whether a value is an app made by `brick()` of `@brickkit/core`: core's own check, which loading core would cost an Effect app. */
function isClassicApp(app: unknown): app is BrickApp {
  if (!app || typeof app !== "object") return false;
  const { endpoint, fetch, listen, definition } = app as Partial<BrickApp>;
  return (
    typeof endpoint === "function" &&
    typeof fetch === "function" &&
    typeof listen === "function" &&
    !!definition &&
    typeof definition === "object" &&
    Array.isArray(definition.services) &&
    typeof definition.prefix === "string"
  );
}

/** Whether a value is an app made by `brick()`, of either package. */
export function isBrickApp(app: unknown): app is BrickApp {
  return isClassicApp(app) || isEffectApp(app);
}

/**
 * Check that a module's default export is an app ready to be served.
 *
 * @throws When it is not an app, or it already called `.listen()`: the entry
 * must only build the app, and leave listening to the server bootstrap.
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

/** The architecture of an app, as `/_brick/services` serves it. */
export function architectureOf(app: BrickApp): ArchitectureSchema {
  return isEffectApp(app)
    ? app.architecture()
    : loadCore().getGlobalRegistry().exportArchitecture(app.definition);
}
