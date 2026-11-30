import { Effect } from "effect";
import {
  createAction,
  type Action,
  type ActionConfig,
  type ActionHost,
  type AnyAction,
  type AnySchema,
  type AuthorizedActionConfig,
  type ErrorDefinitions,
} from "./action";
import { baseContext, type BaseContext } from "./context";
import { isObjectSchema } from "./routes";

/** What a tool tells MCP clients about itself. */
export interface ToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

/** What a tool adds to an action's declaration. */
export interface ToolOptions {
  readonly title?: string;
  /** The MCP hints about what the tool does. */
  readonly annotations?: ToolAnnotations;
  /** Also serve it over HTTP and in OpenAPI, as an action (default false). */
  readonly http?: boolean;
}

/** The `ctx` of a tool defined outside a service, until a service takes it. */
export type ToolContext = BaseContext & { user: any; [key: string]: any };

/** A tool: an action that AI agents can call through MCP. */
export type Tool<
  TInput extends AnySchema | undefined = any,
  TOutput extends AnySchema | undefined = any,
  TErrors extends ErrorDefinitions = any,
  A = any,
  R = any,
> = Action<TInput, TOutput, TErrors, A, R> & {
  readonly kind: "tool";
  readonly config: ToolOptions;
};

/** Any tool, whatever its schemas. */
export type AnyTool = Tool<any, any, any, any, any>;

const SERVICE = Symbol.for("brickkit.effect.tool.service");
type Bound = { service?: ActionHost };

/**
 * Define a tool: an action that AI agents can call through MCP. It takes the
 * same configuration as `service.action` (schemas, `authorize`, `errors`), plus
 * `title`, `annotations` and `http`. It is not an HTTP route unless `http` is
 * set. Register it with `service.tool(tool)`.
 *
 * @throws When `input` is not an object schema, since MCP passes arguments by name.
 * @example
 * export const echo = defineTool({
 *   name: "echo",
 *   description: "Returns the message it is given.",
 *   input: Schema.Struct({ message: Schema.String }),
 *   output: Schema.String,
 *   execute: ({ input }) => Effect.succeed(`Echo: ${input.message}`),
 * });
 */
export function defineTool<
  TInput extends AnySchema | undefined = undefined,
  TOutput extends AnySchema | undefined = undefined,
  const TErrors extends ErrorDefinitions = {},
  TCtx = ToolContext,
  A = never,
  E = never,
  R = never,
  RA = never,
>(
  config: AuthorizedActionConfig<TInput, TOutput, TErrors, TCtx, A, E, R, RA> &
    ToolOptions,
): Tool<TInput, TOutput, TErrors, A, R | RA>;
export function defineTool<
  TInput extends AnySchema | undefined = undefined,
  TOutput extends AnySchema | undefined = undefined,
  const TErrors extends ErrorDefinitions = {},
  TCtx = ToolContext,
  A = never,
  E = never,
  R = never,
>(
  config: ActionConfig<TInput, TOutput, TErrors, TCtx, A, E, R> & ToolOptions,
): Tool<TInput, TOutput, TErrors, A, R>;
export function defineTool(config: any): AnyTool {
  if (config.input && !isObjectSchema(config.input))
    throw new Error(`Tool '${config.name}' input must be an object schema`);
  const bound: Bound = {};
  const host: ActionHost = {
    get name() {
      return bound.service?.name ?? "";
    },
    get hasIdentity() {
      return bound.service?.hasIdentity ?? false;
    },
    get storage() {
      return bound.service?.storage;
    },
    get database() {
      return bound.service?.database;
    },
    resolveContext: (call) =>
      bound.service
        ? bound.service.resolveContext(call)
        : Effect.succeed({ ...baseContext(call), user: call?.user ?? null }),
  };
  const tool = createAction(host, config);
  Object.defineProperties(tool, {
    kind: { value: "tool" },
    serviceName: { get: () => host.name, enumerable: true },
    [SERVICE]: { value: bound },
  });
  return tool as AnyTool;
}

/**
 * Whether a value was made with `defineTool`, as opposed to `service.action`.
 *
 * @returns `true` for a tool, narrowing its type.
 */
export function isTool(value: unknown): value is AnyTool {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "tool"
  );
}

/** Gives a tool the service it runs under. */
export function bindTool(tool: AnyAction, service: ActionHost): void {
  const bound = (tool as unknown as Record<symbol, Bound>)[SERVICE]!;
  if (bound.service && bound.service !== service)
    throw new Error(
      `Tool '${tool.name}' is already registered on service '${bound.service.name}'`,
    );
  bound.service = service;
}
