import { describe, expect, it } from "bun:test";
import { Context, Effect, Schema } from "effect";
import * as Brick from "../src";
import { memory } from "../src/storage";
import { get, postJson, track } from "./helpers";

const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect as Effect.Effect<A, E>);

class Actor extends Context.Service<Actor, { id: string }>()("test/Actor") {}
const Authenticated = Brick.Middleware({
  provides: Actor,
  error: Brick.Unauthorized,
  resolve: ({ request }) =>
    request.headers.get("authorization") === "Bearer alice"
      ? Effect.succeed({ id: "alice" })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
});
const alice = {
  request: new Request("http://localhost/mcp", {
    headers: { authorization: "Bearer alice" },
  }),
};

let serviceCount = 0;
function setup() {
  const service = Brick.Service(`tool_tests_${++serviceCount}`, {
    middleware: [Authenticated],
  });
  const echo = service.tool({
    name: "echo",
    title: "Echo Message",
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: "Echo for the current user",
    input: Schema.Struct({ message: Schema.String }),
    output: Schema.String,
    execute: function* ({ input }) {
      return `${input.message}:${(yield* Actor).id}`;
    },
  });
  const registry = Brick.createMcpRegistry({ services: [service] });
  const handler = Brick.createMcpHandler({
    registry,
    serverInfo: { name: "test", version: "1" },
  });
  return { service, echo, registry, handler };
}

const bearer = { authorization: "Bearer alice" };

function rpc(
  method: string,
  params?: unknown,
  id: unknown = 1,
  headers: Record<string, string> = {},
) {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

describe("tools", () => {
  it("holds a tool to its rateLimit when an agent calls it", async () => {
    const service = Brick.Service("limited", {
      storage: Brick.Storage({ driver: memory() }),
    });
    service.tool({
      name: "once",
      input: Schema.Struct({ key: Schema.String }),
      rateLimit: { per: ({ input }) => input.key, max: 1, windowMs: 60_000 },
      execute: () => Effect.succeed("ran"),
    });
    const handler = Brick.createMcpHandler({
      registry: Brick.createMcpRegistry({ services: [service] }),
      serverInfo: { name: "test", version: "1" },
    });
    const call = async (key: string) =>
      (
        await (
          await run(
            handler(rpc("tools/call", { name: "once", arguments: { key } })),
          )
        ).json()
      ).result.isError;
    expect(await call("a")).toBeUndefined();
    expect(await call("a")).toBe(true);
    expect(await call("b")).toBeUndefined();
  });

  it("lists metadata and schema without registering HTTP actions or OpenAPI", () => {
    const { service, echo, registry } = setup();
    expect(service.listActions()).toEqual([]);
    expect(service.getTool("echo")).toBe(echo);
    expect(registry.listTools()).toEqual([
      {
        name: "echo",
        title: "Echo Message",
        description: "Echo for the current user",
        annotations: { readOnlyHint: true, openWorldHint: false },
        inputSchema: expect.objectContaining({
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
        }),
        // MCP needs an object outputSchema, so the string is wrapped.
        outputSchema: {
          type: "object",
          properties: { result: { type: "string" } },
          required: ["result"],
          "x-brick-wrap-result": true,
        },
      },
    ]);
    expect(Brick.generateOpenApiSpec({ services: [service] }).paths).toEqual(
      {},
    );
  });

  it("reuses validation, authorization and resolved service context", async () => {
    const { registry } = setup();
    expect(
      await run(registry.callTool("echo", { message: "hello" }, alice)),
    ).toBe("hello:alice");
    expect(
      await run(Effect.flip(registry.callTool("echo", { message: 1 }))),
    ).toMatchObject({ _tag: "ValidationError", status: 400 });
    expect(
      await run(Effect.flip(registry.callTool("echo", { message: "hello" }))),
    ).toMatchObject({ _tag: "Unauthorized" });
    expect(await run(Effect.flip(registry.callTool("missing")))).toMatchObject({
      message: "unknown tool: missing",
    });
  });

  it("refuses a tool behind the middleware without a caller, and lets a public tool through", async () => {
    const service = Brick.Service(`tool_tests_${++serviceCount}`, {
      middleware: [Authenticated],
    });
    service.tool({
      name: "private",
      execute: function* () {
        return (yield* Actor).id;
      },
    });
    service.tool({
      name: "open",
      public: true,
      execute: () => Effect.succeed("hello"),
    });
    const handler = Brick.createMcpHandler({
      registry: Brick.createMcpRegistry({ services: [service] }),
      serverInfo: { name: "test", version: "1" },
    });
    const call = async (name: string, headers: Record<string, string> = {}) =>
      (
        await run(
          handler(rpc("tools/call", { name, arguments: {} }, 1, headers)),
        )
      ).json();
    const denied = await call("private");
    expect(denied.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "Sign in" }],
    });
    expect((await call("private", bearer)).result.content[0].text).toBe(
      "alice",
    );
    const open = await call("open");
    expect(open.result.isError).toBeUndefined();
    expect(open.result.content[0].text).toBe("hello");
    const registry = Brick.createMcpRegistry({ services: [service] });
    expect(await run(Effect.flip(registry.callTool("private")))).toMatchObject({
      _tag: "Unauthorized",
      message: "Sign in",
    });
    expect(await run(registry.callTool("open"))).toBe("hello");
  });

  it("registers HTTP only when explicitly requested", () => {
    const { service, echo } = setup();
    expect(service.listActions()).not.toContain(echo);
    const publicTool = service.tool({
      name: "public",
      http: true,
      public: true,
      execute: () => Effect.succeed("ok"),
    });
    expect(service.listActions()).toContain(publicTool);
    expect(service.listTools()).toContain(publicTool);
    const { paths } = Brick.generateOpenApiSpec({ services: [service] });
    expect(paths[`/api/${service.name}/public`]).toBeDefined();
    expect(paths[`/api/${service.name}/echo`]).toBeUndefined();
  });

  it("gives an identified input schema a top-level object type", () => {
    const Input = Schema.Struct({ name: Schema.String }).annotate({
      identifier: "GreetInput",
    });
    const registry = Brick.createMcpRegistry({
      tools: [
        Brick.Service("greeting").tool({
          name: "greet",
          input: Input,
          execute: ({ input }) => Effect.succeed(input.name),
        }),
      ],
    });
    expect(registry.listTools()[0]?.inputSchema).toMatchObject({
      type: "object",
      properties: { name: { type: "string" } },
    });
  });

  it("keeps a field named `not` that is null", () => {
    const registry = Brick.createMcpRegistry({
      tools: [
        Brick.Service("negating").tool({
          name: "negate",
          input: Schema.Struct({ not: Schema.Null }),
          execute: () => Effect.succeed("ok"),
        }),
      ],
    });
    expect(registry.listTools()[0]?.inputSchema).toMatchObject({
      properties: { not: { type: "null" } },
      required: ["not"],
    });
  });

  it("gives an input with no fields an object type, which MCP requires", () => {
    const registry = Brick.createMcpRegistry({
      tools: [
        Brick.Service("pinging").tool({
          name: "ping",
          input: Schema.Struct({}),
          execute: () => Effect.succeed("ok"),
        }),
      ],
    });
    expect(registry.listTools()[0]?.inputSchema).toMatchObject({
      type: "object",
      properties: {},
    });
  });

  it("describes Schema.Json in an input as a recursive JSON value, not as anything", () => {
    const registry = Brick.createMcpRegistry({
      tools: [
        Brick.Service("storing").tool({
          name: "store",
          input: Schema.Struct({ data: Schema.Json }),
          execute: () => Effect.succeed("ok"),
        }),
      ],
    });
    const schema = registry.listTools()[0]!.inputSchema;
    expect(schema.properties.data).toEqual({ $ref: "#/$defs/Json" });
    expect(schema.$defs.Json.anyOf).toContainEqual({
      type: "array",
      items: { $ref: "#/$defs/Json" },
    });
  });

  it("lists a tool defined later, and detects duplicate names", async () => {
    const { service, registry } = setup();
    const later = service.tool({
      name: "later",
      public: true,
      execute: () => Effect.succeed("ok"),
    });
    expect(await run(later.run())).toBe("ok");
    expect(registry.listTools().map((tool) => tool.name)).toEqual([
      "echo",
      "later",
    ]);
    expect(registry.listTools()[1]?.inputSchema).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    expect(() =>
      service.tool({ name: "echo", execute: () => Effect.succeed("other") }),
    ).toThrow(`duplicate tool "echo"`);
    expect(() =>
      Brick.createMcpRegistry({
        services: [service],
        tools: [
          Brick.Service("other").tool({
            name: "echo",
            execute: () => Effect.succeed("other"),
          }),
        ],
      }),
    ).toThrow("Duplicate MCP tool");
    expect(() =>
      service.tool({
        name: "primitive",
        input: Schema.String,
        execute: () => Effect.succeed("other"),
      }),
    ).toThrow("object schema");
    // One made on another service would lose that service's middleware.
    expect(() => Brick.Service("elsewhere").tool(later)).toThrow(
      "service.tool takes a config, not 'later'",
    );
  });

  it("initializes, lists tools, acknowledges notifications and handles ping", async () => {
    const { handler } = setup();
    const initialized = await (
      await run(handler(rpc("initialize", { protocolVersion: "unsupported" })))
    ).json();
    expect(initialized.result).toEqual({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "test", version: "1" },
    });
    expect(
      (await (await run(handler(rpc("tools/list")))).json()).result.tools[0]
        .name,
    ).toBe("echo");
    const notification = new Request("http://localhost/mcp", {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    expect((await run(handler(notification))).status).toBe(202);
    expect((await (await run(handler(rpc("ping")))).json()).result).toEqual({});
  });

  it("separates tool failures from JSON-RPC errors", async () => {
    const { handler } = setup();
    const call = async (request: Request) =>
      (await run(handler(request))).json();
    const success = await call(
      rpc(
        "tools/call",
        { name: "echo", arguments: { message: "hi" } },
        1,
        bearer,
      ),
    );
    expect(success.result.content).toEqual([
      { type: "text", text: "hi:alice" },
    ]);
    // A string output travels wrapped, matching its outputSchema.
    expect(success.result.structuredContent).toEqual({ result: "hi:alice" });
    const denied = await call(
      rpc("tools/call", { name: "echo", arguments: { message: "hi" } }),
    );
    expect(denied.result.isError).toBe(true);
    expect(denied.result.content[0].text).toBe("Sign in");
    const invalid = await call(
      rpc("tools/call", { name: "echo", arguments: { message: 1 } }),
    );
    expect(invalid.result.isError).toBe(true);
    for (const params of [
      { name: "missing" },
      { arguments: {} },
      { name: "echo", arguments: [] },
    ])
      expect((await call(rpc("tools/call", params))).error.code).toBe(-32602);
    expect((await call(rpc("missing"))).error.code).toBe(-32601);
    for (const body of [
      "null",
      "[]",
      "{}",
      '{"method":"ping","id":1}',
      '{"jsonrpc":"2.0","method":"ping","id":[]}',
    ])
      expect(
        (
          await call(
            new Request("http://localhost/mcp", { method: "POST", body }),
          )
        ).error.code,
      ).toBe(-32600);
    expect(
      (
        await call(
          new Request("http://localhost/mcp", { method: "POST", body: "{" }),
        )
      ).error.code,
    ).toBe(-32700);
    const refused = await run(handler(new Request("http://localhost/mcp")));
    expect(refused.status).toBe(405);
    expect(refused.headers.get("allow")).toBe("POST");
  });

  it("returns structured content as the output's JSON form", async () => {
    const service = Brick.Service("structured");
    service.tool({
      name: "when",
      input: Schema.Struct({ at: Schema.DateFromString }),
      output: Schema.Struct({ at: Schema.DateFromString }),
      execute: ({ input }) => Effect.succeed({ at: input.at }),
    });
    const handler = Brick.createMcpHandler({
      registry: Brick.createMcpRegistry({ services: [service] }),
      serverInfo: { name: "test", version: "1" },
    });
    const response = await (
      await run(
        handler(
          rpc("tools/call", {
            name: "when",
            arguments: { at: "2026-01-01T00:00:00.000Z" },
          }),
        ),
      )
    ).json();
    expect(response.result.structuredContent).toEqual({
      at: "2026-01-01T00:00:00.000Z",
    });
  });

  it("serves a handler mounted as a plugin endpoint, with the app's layer", async () => {
    const { service, handler } = setup();
    service.use(
      Brick.ServicePlugin({
        name: "mcp",
        setup: ({ routes }) =>
          routes.endpoint({
            name: "mcp",
            method: "POST",
            path: "/mcp",
            scope: "app",
            handler: ({ request }) => handler(request),
          }),
      }),
    );
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    const response = await postJson(
      app,
      "/api/mcp",
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      bearer,
    );
    expect((await response.json()).result.tools[0].name).toBe("echo");
  });
});

describe("tool http", () => {
  it("keeps tool-only services out of routes and OpenAPI", async () => {
    const service = Brick.Service("hidden_tools");
    service.tool({ name: "hidden", execute: () => Effect.succeed("secret") });
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    expect((await postJson(app, "/api/hidden_tools/hidden")).status).toBe(404);
    const spec = await (await get(app, "/openapi.json")).json();
    expect(spec.paths["/api/hidden_tools/hidden"]).toBeUndefined();
  });

  it("serves an opted-in tool through HTTP with an OpenAPI entry", async () => {
    const service = Brick.Service("http_tools");
    service.tool({
      name: "visible",
      http: true,
      execute: () => Effect.succeed("visible"),
    });
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    const response = await postJson(app, "/api/http_tools/visible");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("visible");
    const spec = await (await get(app, "/openapi.json")).json();
    expect(spec.paths["/api/http_tools/visible"]).toBeDefined();
  });
});

function _typeAssertions() {
  const { echo, service } = setup();
  const input: Parameters<typeof echo.run>[0] = { message: "hello" };
  const output: Effect.Effect<string, unknown, unknown> = echo.run(
    input,
    alice,
  );
  // @ts-expect-error Tool inputs must retain their schema type.
  echo.run({ message: 123 });
  // @ts-expect-error Tool outputs must retain their schema type.
  const wrongOutput: Effect.Effect<number, unknown, unknown> = echo.run(input);
  service.tool({
    name: "typed_context",
    input: Schema.Struct({ enabled: Schema.Boolean }),
    output: Schema.String,
    guard: function* () {
      const actor = yield* Actor;
      // @ts-expect-error The actor is typed.
      void actor.missing;
    },
    annotations: {
      title: "Typed",
      idempotentHint: true,
      destructiveHint: false,
    },
    execute: function* ({ input }) {
      const enabled: boolean = input.enabled;
      const userId: string = (yield* Actor).id;
      return enabled ? userId : "disabled";
    },
  });
  return { output, wrongOutput };
}
void _typeAssertions;
