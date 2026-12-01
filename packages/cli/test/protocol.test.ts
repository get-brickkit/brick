import { describe, expect, it } from "bun:test";
import {
  GLOBAL_SYMBOL as coreSymbols,
  DASHBOARD_IDENTITY_HEADER as coreHeader,
  DASHBOARD_KEY_ENV as coreKeyEnv,
  DASHBOARD_MCP_ROUTE as coreRoute,
  WORKFLOW_BUNDLE as coreBundle,
  WRAP_RESULT as coreWrap,
  createMcpHandler as coreHandler,
  dashboardKey as coreKey,
  isCrudEvent as coreIsCrudEvent,
  resolveWorkflowPaths as coreWorkflowPaths,
  serializeSocketSchema,
  signDashboardIdentity as coreSignIdentity,
  signDashboardMcp as coreSignMcp,
  t,
  type McpRegistry,
} from "@brickkit/core";
import * as effect from "@brickkit/effect";
import { jsonToSocketSchema } from "../src/effect-schema";
import {
  createMcpHandler,
  UnknownToolError,
  WRAP_RESULT,
} from "../src/mcp-handler";
import * as protocol from "../src/protocol";

// The CLI keeps its own copy of what it shares with an app by name, so it
// never loads @brickkit/core for an Effect app (src/protocol.ts). Each copy
// must stay the same as the two packages'.
describe("what the CLI shares with the app", () => {
  it("names the same keys, header, route and bundle", () => {
    expect(protocol.GLOBAL_SYMBOL).toEqual(coreSymbols);
    // Effect adds the keys of its spans, which the CLI names where it reads them.
    expect(effect.GLOBAL_SYMBOL).toMatchObject(protocol.GLOBAL_SYMBOL);
    for (const other of [coreHeader, effect.DASHBOARD_IDENTITY_HEADER])
      expect(protocol.DASHBOARD_IDENTITY_HEADER).toBe(other);
    for (const other of [coreKeyEnv, effect.DASHBOARD_KEY_ENV])
      expect(protocol.DASHBOARD_KEY_ENV).toBe(other);
    for (const other of [coreRoute, effect.DASHBOARD_MCP_ROUTE])
      expect(protocol.DASHBOARD_MCP_ROUTE).toBe(other);
    expect(protocol.WORKFLOW_BUNDLE).toEqual(coreBundle);
    expect(WRAP_RESULT).toBe(coreWrap);
    expect(protocol.resolveWorkflowPaths({ root: "/app" })).toEqual(
      coreWorkflowPaths({ root: "/app" }),
    );
    expect(protocol.resolveWorkflowPaths()).toEqual(coreWorkflowPaths());
  });

  it("signs what either package verifies", () => {
    const now = 1_700_000_000_000;
    expect(protocol.dashboardKey()).toBe(coreKey());
    expect(protocol.dashboardKey()).toBe(effect.dashboardKey());
    const identity = { user: { id: "u1", name: "Una" } };
    const caller = { ...identity, write: true };
    for (const other of [coreSignIdentity, effect.signDashboardIdentity]) {
      expect(protocol.signDashboardIdentity(identity, now)).toBe(
        other(identity, now),
      );
      expect(protocol.signDashboardIdentity({}, now)).toBe(other({}, now));
    }
    for (const other of [coreSignMcp, effect.signDashboardMcp])
      expect(protocol.signDashboardMcp(caller, now)).toBe(other(caller, now));
  });

  it("tells the CRUD events of resources as the packages do", () => {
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
      for (const other of [coreIsCrudEvent, effect.isCrudEvent])
        expect(protocol.isCrudEvent(name, ["post"])).toBe(
          other(name, ["post"]),
        );
  });

  it("writes a socket's any-JSON schema as core serializes it", () => {
    // TypeBox numbers its `$id`s as it makes them.
    const core = serializeSocketSchema(t.Json());
    const id = (core as { $id: string }).$id;
    expect(jsonToSocketSchema(true)).toEqual(
      JSON.parse(JSON.stringify(core).replaceAll(id, "Json0")),
    );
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
        outputSchema: { type: "object", [coreWrap]: true },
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

  it("answers as core's handler does", async () => {
    const mine = createMcpHandler(options);
    // Core's handler throws its own UnknownToolError, which this registry's is not.
    const core = coreHandler({
      ...options,
      registry: {
        ...registry,
        callTool: async (name, args, ctx) => {
          try {
            return await registry.callTool(name, args, ctx);
          } catch (error) {
            if (error instanceof UnknownToolError)
              throw new (await import("@brickkit/core")).UnknownToolError(name);
            throw error;
          }
        },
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
        await answer(await core(b[index]!)),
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
