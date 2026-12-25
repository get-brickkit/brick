import type { ErrorClasses } from "./errors";
import {
  createAction,
  type Action,
  type ActionHost,
  type AnyActionConfig,
  type AnySchema,
} from "./action";
import { fileFields } from "./file-schema";
import { refuseIgnored } from "./guard";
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
 * Makes the tool that `service.tool` keeps.
 *
 * @throws When `input` is not an object schema, since MCP passes arguments by name.
 */
export function makeTool(
  host: ActionHost,
  config: AnyActionConfig & ToolOptions,
): AnyTool {
  refuseIgnored("tool", `Service '${host.name}' tool '${config.name}'`, config);
  if (config.input && !isObjectSchema(config.input))
    throw new Error(`Tool '${config.name}' input must be an object schema`);
  if (config.input && fileFields(config.input).length)
    throw new Error(
      `Tool '${config.name}' input has file fields; MCP carries JSON only, so take uploads in an action`,
    );
  const tool = createAction(host, config);
  Object.defineProperty(tool, "kind", { value: "tool" });
  return tool as AnyTool;
}

/** Whether a value was made with `service.tool`, as opposed to `service.action`. */
export function isTool(value: unknown): value is AnyTool {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "tool"
  );
}
