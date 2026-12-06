import type { ErrorClasses } from "./errors";
import type { Effect } from "effect";
import type { Yielded } from "./handler";
import {
  type Action,
  type ActionConfig,
  type ActionContext,
  type AnySchema,
  type AuthorizedActionConfig,
} from "./action";
import { fileFields } from "./file-schema";
import { isObjectSchema } from "./routes";
import { standaloneAction } from "./standalone";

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
export type ToolContext = ActionContext;

/** A tool: an action that AI agents can call through MCP. */
export type Tool<
  TInput extends AnySchema | undefined = any,
  TOutput extends AnySchema | undefined = any,
  TErrors extends ErrorClasses = any,
  A = any,
  R = any,
> = Action<TInput, TOutput, TErrors, A, R> & {
  readonly kind: "tool";
  readonly config: ToolOptions;
};

/** Any tool, whatever its schemas. */
export type AnyTool = Tool<any, any, any, any, any>;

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
  const TErrors extends ErrorClasses = readonly [],
  TCtx = ToolContext,
  A = never,
  E = never,
  R = never,
  RA = never,
  G extends Yielded = never,
  GA extends Yielded = never,
>(
  config: AuthorizedActionConfig<
    TInput,
    TOutput,
    TErrors,
    TCtx,
    A,
    E,
    R,
    RA,
    G,
    GA
  > &
    ToolOptions,
): Tool<TInput, TOutput, TErrors, A, R | RA | Effect.Services<G | GA>>;
export function defineTool<
  TInput extends AnySchema | undefined = undefined,
  TOutput extends AnySchema | undefined = undefined,
  const TErrors extends ErrorClasses = readonly [],
  TCtx = ToolContext,
  A = never,
  E = never,
  R = never,
  G extends Yielded = never,
>(
  config: ActionConfig<TInput, TOutput, TErrors, TCtx, A, E, R, G> &
    ToolOptions,
): Tool<TInput, TOutput, TErrors, A, R | Effect.Services<G>>;
export function defineTool(config: any): AnyTool {
  if (config.input && !isObjectSchema(config.input))
    throw new Error(`Tool '${config.name}' input must be an object schema`);
  if (config.input && fileFields(config.input).length)
    throw new Error(
      `Tool '${config.name}' input has file fields; MCP carries JSON only, so take uploads in an action`,
    );
  const tool = standaloneAction(config);
  Object.defineProperty(tool, "kind", { value: "tool" });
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
