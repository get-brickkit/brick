import type { McpToolDefinition } from "@brickkit/effect";

// The dashboard's MCP endpoint, as `createMcpHandler` of `@brickkit/effect`
// serves the app's, kept here so the CLI loads no app package (see
// protocol.ts). test/protocol.test.ts holds it to the package's.

/** The tools the dashboard's MCP endpoint lists and calls. */
export interface McpRegistry {
  listTools(): McpToolDefinition[];
  callTool(name: string, args?: Record<string, unknown>): Promise<unknown>;
}

export class UnknownToolError extends Error {
  constructor(name: string) {
    super(`unknown tool: ${name}`);
    this.name = "UnknownToolError";
  }
}

/** Marks an output schema that wraps a non-object result as `{ result }`. */
export const WRAP_RESULT = "x-brick-wrap-result";

export interface McpHandlerOptions {
  registry: McpRegistry;
  serverInfo: { name: string; version: string; title?: string };
  /** Versions supported by this transport, newest first. */
  protocolVersions?: readonly string[];
}

const result = (id: unknown, value: unknown) =>
  Response.json({ jsonrpc: "2.0", id, result: value });
const rpcError = (id: unknown, code: number, message: string) =>
  Response.json({ jsonrpc: "2.0", id, error: { code, message } });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Stateless MCP JSON-RPC POST handler. */
export function createMcpHandler(options: McpHandlerOptions) {
  const versions = options.protocolVersions ?? ["2025-06-18"];
  if (!versions.length)
    throw new Error("At least one MCP protocol version is required");
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return rpcError(null, -32700, "parse error");
    }
    if (
      !isRecord(body) ||
      body.jsonrpc !== "2.0" ||
      typeof body.method !== "string" ||
      (body.id !== undefined &&
        body.id !== null &&
        typeof body.id !== "string" &&
        typeof body.id !== "number") ||
      (body.params !== undefined && !isRecord(body.params))
    ) {
      return rpcError(null, -32600, "invalid request");
    }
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
        ) {
          return rpcError(id, -32602, "invalid tool parameters");
        }
        try {
          const value = await options.registry.callTool(
            params.name,
            params.arguments as Record<string, unknown> | undefined,
          );
          const schema = options.registry
            .listTools()
            .find((tool) => tool.name === params.name)?.outputSchema as
            | Record<string, unknown>
            | undefined;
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
            ...(schema
              ? {
                  structuredContent: schema[WRAP_RESULT]
                    ? { result: value }
                    : value,
                }
              : {}),
          });
        } catch (error) {
          if (error instanceof UnknownToolError)
            return rpcError(id, -32602, error.message);
          return result(id, {
            content: [
              {
                type: "text",
                text: error instanceof Error ? error.message : String(error),
              },
            ],
            isError: true,
          });
        }
      }
      default:
        return rpcError(id, -32601, `method not found: ${method}`);
    }
  };
}
