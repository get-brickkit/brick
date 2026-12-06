import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import * as effect from "@brickkit/effect";
import { WRAP_RESULT as effectWrap } from "../../effect/src/mcp";
import { jsonToSocketSchema } from "../src/effect-schema";
import {
  createMcpHandler,
  UnknownToolError,
  WRAP_RESULT,
  type McpRegistry,
} from "../src/mcp-handler";
import * as protocol from "../src/protocol";

// The CLI keeps its own copy of what it shares with an app by name, so it
// never loads an app package (src/protocol.ts). Each copy must stay the same
// as @brickkit/effect's.
describe("what the CLI shares with the app", () => {
  it("names the same keys, header and route", () => {
    // Effect adds the keys of its spans, which the CLI names where it reads them.
    expect(effect.GLOBAL_SYMBOL).toMatchObject(protocol.GLOBAL_SYMBOL);
    expect(protocol.DASHBOARD_IDENTITY_HEADER).toBe(
      effect.DASHBOARD_IDENTITY_HEADER,
    );
    expect(protocol.DASHBOARD_KEY_ENV).toBe(effect.DASHBOARD_KEY_ENV);
    expect(protocol.DASHBOARD_MCP_ROUTE).toBe(effect.DASHBOARD_MCP_ROUTE);
    expect(WRAP_RESULT).toBe(effectWrap);
  });

  it("signs what the package verifies", () => {
    const now = 1_700_000_000_000;
    expect(protocol.dashboardKey()).toBe(effect.dashboardKey());
    const identity = { user: { id: "u1", name: "Una" } };
    const caller = { ...identity, write: true };
    expect(protocol.signDashboardIdentity(identity, now)).toBe(
      effect.signDashboardIdentity(identity, now),
    );
    expect(protocol.signDashboardIdentity({}, now)).toBe(
      effect.signDashboardIdentity({}, now),
    );
    expect(protocol.signDashboardMcp(caller, now)).toBe(
      effect.signDashboardMcp(caller, now),
    );
  });

  it("tells the CRUD events of resources as the package does", () => {
    for (const name of [
      "post.create",
      "post.update",
      "post.delete",
      "post.archive",
      "post",
      ".create",
      "comment.create",
      "post.create.again",
    ])
      expect(protocol.isCrudEvent(name, ["post"])).toBe(
        effect.isCrudEvent(name, ["post"]),
      );
  });

  it("writes a socket's any-JSON schema as a browser contract holds it", () => {
    expect(jsonToSocketSchema(true)).toEqual({
      $id: "Json0",
      anyOf: [
        { type: "null", __brick_kind: "Null" },
        { type: "boolean", __brick_kind: "Boolean" },
        { type: "number", __brick_kind: "Number" },
        { type: "string", __brick_kind: "String" },
        {
          type: "array",
          items: { $ref: "Json0", __brick_kind: "This" },
          __brick_kind: "Array",
        },
        {
          type: "object",
          patternProperties: {
            "^(.*)$": { $ref: "Json0", __brick_kind: "This" },
          },
          __brick_kind: "Record",
        },
      ],
      __brick_kind: "Union",
    });
  });

  it("stops the hubs any copy of the package started", async () => {
    const started = ((globalThis as Record<symbol, unknown>)[
      Symbol.for(protocol.GLOBAL_SYMBOL.eventsStarted)
    ] ??= new Set()) as Set<{ stop(): Promise<void> }>;
    const stopped: string[] = [];
    const hub = (name: string) => ({
      stop: async () => void stopped.push(name),
    });
    started.add(hub("a"));
    started.add(hub("b"));
    try {
      await protocol.stopAllEvents();
      expect(stopped.sort()).toEqual(["a", "b"]);
    } finally {
      started.clear();
    }
  });
});

describe("the dashboard's MCP handler", () => {
  const registry: McpRegistry = {
    listTools: () => [
      {
        name: "object",
        description: "",
        inputSchema: {},
        outputSchema: { type: "object" },
        annotations: {},
      },
      {
        name: "number",
        description: "",
        inputSchema: {},
        outputSchema: { type: "object", [WRAP_RESULT]: true },
        annotations: {},
      },
      { name: "text", description: "", inputSchema: {}, annotations: {} },
      { name: "boom", description: "", inputSchema: {}, annotations: {} },
    ],
    callTool: async (name, args) => {
      if (name === "object") return { args };
      if (name === "number") return 7;
      if (name === "text") return "plain";
      if (name === "boom") throw new Error("it broke");
      throw new UnknownToolError(name);
    },
  };
  const options = { registry, serverInfo: { name: "x", version: "1" } };
  const post = (body: unknown) =>
    new Request("http://app/mcp", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const rpc = (method: string, params?: object, id: unknown = 1) =>
    post({ jsonrpc: "2.0", id, method, params });

  it("answers as the package's handler does", async () => {
    const mine = createMcpHandler(options);
    // The package's registry answers with Effects, and fails with its own UnknownToolError.
    const packaged = effect.createMcpHandler({
      ...options,
      registry: {
        listTools: registry.listTools,
        callTool: (name, args) =>
          Effect.tryPromise({
            try: () => registry.callTool(name, args),
            catch: (error) =>
              error instanceof UnknownToolError
                ? new effect.UnknownToolError(name)
                : (error as Error),
          }) as never,
      },
    });
    const requests = () => [
      rpc("initialize", { protocolVersion: "2025-06-18" }),
      rpc("initialize", { protocolVersion: "1999-01-01" }),
      rpc("ping"),
      rpc("tools/list"),
      rpc("tools/call", { name: "object", arguments: { a: 1 } }),
      rpc("tools/call", { name: "number" }),
      rpc("tools/call", { name: "text" }),
      rpc("tools/call", { name: "boom" }),
      rpc("tools/call", { name: "missing" }),
      rpc("tools/call", { arguments: {} }),
      rpc("nope"),
      post({ jsonrpc: "2.0", method: "notifications/initialized" }),
      post({ jsonrpc: "1.0", id: 1, method: "ping" }),
      post("{"),
      new Request("http://app/mcp"),
    ];
    const answer = async (response: Response) => ({
      status: response.status,
      allow: response.headers.get("allow"),
      body: await response.text(),
    });
    const [a, b] = [requests(), requests()];
    for (const [index, request] of a.entries())
      expect(await answer(await mine(request))).toEqual(
        await answer(await Effect.runPromise(packaged(b[index]!))),
      );
  });

  it("names an unknown tool with the class it throws", async () => {
    const response = await createMcpHandler(options)(
      rpc("tools/call", { name: "missing" }),
    );
    expect((await response.json()).error).toEqual({
      code: -32602,
      message: "unknown tool: missing",
    });
  });
});
