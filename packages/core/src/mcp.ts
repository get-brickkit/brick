import { Effect, Result } from "effect";
import type { AnySchema } from "./action";
import { toJsonSchemaDocument } from "./json-schema";
import type { CallContext } from "./context";
import {
  DuplicateNameError,
  type BrickError,
  type StandardError,
} from "./errors";
import type { AnyService } from "./service";
import type { AnyTool, ToolAnnotations } from "./tool";

type Json = Record<string, any>;

export interface McpToolDefinition {
  name: string;
  title?: string;
  description: string;
  /** The JSON Schema of the tool's `input`. */
  inputSchema: Json;
  /** The JSON Schema of the tool's `output`; a non-object one is wrapped as `{ result }`. */
  outputSchema?: Json;
  annotations: ToolAnnotations;
}

export interface McpRegistryOptions {
  services?: readonly Pick<AnyService, "listTools">[];
  tools?: readonly AnyTool[];
}

export interface McpRegistry<R = any> {
  listTools(): McpToolDefinition[];
  /** Runs the tool as an MCP client would: arguments are JSON, and the result is its JSON form. */
  callTool(
    name: string,
    args?: Record<string, unknown>,
    ctx?: CallContext,
  ): Effect.Effect<unknown, BrickError | StandardError | UnknownToolError, R>;
}

export class UnknownToolError extends Error {
  override readonly name = "UnknownToolError";
  constructor(name: string) {
    super(`unknown tool: ${name}`);
  }
}

// MCP requires an object outputSchema, so other outputs travel as `{ result }`.
export const WRAP_RESULT = "x-brick-wrap-result";

const jsonSchema = (schema: AnySchema): Json => {
  const { schema: root, definitions } = toJsonSchemaDocument(schema);
  // An identified schema comes back as a bare `$ref`; MCP wants the object itself at the root.
  const ref = (root as Json).$ref;
  const base =
    typeof ref === "string" && definitions[ref.split("/").pop()!]
      ? { ...definitions[ref.split("/").pop()!] }
      : (root as Json);
  return Object.keys(definitions).length
    ? { ...base, $defs: definitions }
    : base;
};
const wrapped = (schema: Json): Json =>
  schema.type === "object"
    ? schema
    : {
        type: "object",
        properties: { result: schema },
        required: ["result"],
        ...(schema.$defs && { $defs: schema.$defs }),
        [WRAP_RESULT]: true,
      };

/** Collect only explicitly defined tools, without exposing ordinary actions. */
export function createMcpRegistry(options: McpRegistryOptions): McpRegistry {
  const described = new WeakMap<AnyTool, McpToolDefinition>();
  const toolsByName = () => {
    const tools = new Map<string, AnyTool>();
    for (const tool of [
      ...(options.tools ?? []),
      ...(options.services ?? []).flatMap((service) => service.listTools()),
    ]) {
      const existing = tools.get(tool.name);
      if (existing && existing !== tool)
        throw new DuplicateNameError(`Duplicate MCP tool: ${tool.name}`);
      tools.set(tool.name, tool);
    }
    return tools;
  };
  const describe = (tool: AnyTool): McpToolDefinition => {
    const known = described.get(tool);
    if (known) return known;
    const { title, annotations, description, input, output } = tool.config;
    const shown = title ?? annotations?.title;
    const definition: McpToolDefinition = {
      name: tool.name,
      ...(shown && { title: shown }),
      description: description ?? "",
      inputSchema: input
        ? jsonSchema(input)
        : { type: "object", properties: {}, additionalProperties: false },
      ...(output && { outputSchema: wrapped(jsonSchema(output)) }),
      annotations: annotations ?? {},
    };
    described.set(tool, definition);
    return definition;
  };
  toolsByName();
  return {
    listTools: () => Array.from(toolsByName().values(), describe),
    callTool: (name, args = {}, ctx) => {
      const tool = toolsByName().get(name);
      return tool
        ? tool.execute({ input: args, ctx, wire: "json" })
        : Effect.fail(new UnknownToolError(name));
    },
  };
}

export interface McpHandlerOptions<R = any> {
  registry: McpRegistry<R>;
  serverInfo: { name: string; version: string; title?: string };
  /** Versions supported by this transport, newest first. */
  protocolVersions?: readonly string[];
}

const PARSE_ERROR = Symbol("parse error");
const result = (id: unknown, value: unknown) =>
  Response.json({ jsonrpc: "2.0", id, result: value });
const rpcError = (id: unknown, code: number, message: string) =>
  Response.json({ jsonrpc: "2.0", id, error: { code, message } });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/**
 * A stateless MCP JSON-RPC handler over HTTP POST. It does no authentication:
 * wrap it with your own, and pass what the tools should see in `ctx` (the
 * `request` is added).
 */
export function createMcpHandler<R = any>(options: McpHandlerOptions<R>) {
  const versions = options.protocolVersions ?? ["2025-06-18"];
  if (!versions.length)
    throw new Error("At least one MCP protocol version is required");
  return (
    request: Request,
    ctx?: CallContext,
  ): Effect.Effect<Response, never, R> =>
    Effect.gen(function* () {
      if (request.method !== "POST")
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      const body: unknown = yield* Effect.tryPromise(() => request.json()).pipe(
        Effect.orElseSucceed(() => PARSE_ERROR),
      );
      if (body === PARSE_ERROR) return rpcError(null, -32700, "parse error");
      if (
        !isRecord(body) ||
        body.jsonrpc !== "2.0" ||
        typeof body.method !== "string" ||
        (body.id !== undefined &&
          body.id !== null &&
          typeof body.id !== "string" &&
          typeof body.id !== "number") ||
        (body.params !== undefined && !isRecord(body.params))
      )
        return rpcError(null, -32600, "invalid request");
      if (body.id === undefined) return new Response(null, { status: 202 });
      const { id, method } = body;
      const params = body.params as Record<string, unknown> | undefined;
      switch (method) {
        case "initialize": {
          const requested = params?.protocolVersion;
          return result(id, {
            capabilities: { tools: {} },
            protocolVersion:
              typeof requested === "string" && versions.includes(requested)
                ? requested
                : versions[0],
            serverInfo: options.serverInfo,
          });
        }
        case "ping":
          return result(id, {});
        case "tools/list":
          try {
            return result(id, { tools: options.registry.listTools() });
          } catch {
            return rpcError(id, -32603, "internal error");
          }
        case "tools/call": {
          if (
            typeof params?.name !== "string" ||
            (params.arguments !== undefined && !isRecord(params.arguments))
          )
            return rpcError(id, -32602, "invalid tool parameters");
          const outcome = yield* options.registry
            .callTool(
              params.name,
              params.arguments as Record<string, unknown> | undefined,
              { ...ctx, request },
            )
            .pipe(Effect.result);
          if (Result.isFailure(outcome)) {
            const error = outcome.failure;
            return error instanceof UnknownToolError
              ? rpcError(id, -32602, error.message)
              : result(id, {
                  content: [{ type: "text", text: error.message }],
                  isError: true,
                });
          }
          const value = outcome.success;
          const schema = options.registry
            .listTools()
            .find((tool) => tool.name === params.name)?.outputSchema;
          return result(id, {
            content: [
              {
                type: "text",
                text:
                  typeof value === "string"
                    ? value
                    : (JSON.stringify(value, null, 2) ?? "null"),
              },
            ],
            ...(schema && {
              structuredContent: schema[WRAP_RESULT]
                ? { result: value }
                : value,
            }),
          });
        }
        default:
          return rpcError(id, -32601, `method not found: ${method}`);
      }
    });
}
