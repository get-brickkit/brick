import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import {
  brick,
  createMcpHandler,
  createMcpRegistry,
  defineService,
  defineServicePlugin,
  defineTool,
  generateOpenApiSpec,
} from "../src";
import { get, postJson, track } from "./helpers";

const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect as Effect.Effect<A, E>);

let serviceCount = 0;
function setup() {
  const service = defineService(`tool_tests_${++serviceCount}`, {
    identity: (ctx) => {
      const claim = (ctx as { user?: unknown }).user;
      return Effect.succeed(
        typeof claim === "object" &&
          claim !== null &&
          "id" in claim &&
          claim.id === "alice"
          ? { id: claim.id as string }
          : null,
      );
    },
  });
  const echo = service.tool({
    name: "echo",
    title: "Echo Message",
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: "Echo for the current user",
    input: Schema.Struct({ message: Schema.String }),
    output: Schema.String,
    authorize: ({ ctx }) => Effect.succeed(ctx.user !== null),
    execute: ({ input, ctx }) =>
      Effect.succeed(`${input.message}:${ctx.user.id}`),
  });
  const registry = createMcpRegistry({ services: [service] });
  const handler = createMcpHandler({
    registry,
    serverInfo: { name: "test", version: "1" },
  });
  return { service, echo, registry, handler };
}

function rpc(method: string, params?: unknown, id: unknown = 1) {
  return new Request("http://localhost/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

describe("tools", () => {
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
    expect(generateOpenApiSpec({ services: [service] }).paths).toEqual({});
  });

  it("reuses validation, authorization and resolved service context", async () => {
    const { registry } = setup();
    expect(
      await run(
        registry.callTool(
          "echo",
          { message: "hello" },
          { user: { id: "alice" } },
        ),
      ),
    ).toBe("hello:alice");
    expect(
      await run(Effect.flip(registry.callTool("echo", { message: 1 }))),
    ).toMatchObject({ _tag: "ValidationError", status: 400 });
    expect(
      await run(Effect.flip(registry.callTool("echo", { message: "hello" }))),
    ).toMatchObject({ code: "UNAUTHORIZED", status: 401 });
    expect(await run(Effect.flip(registry.callTool("missing")))).toMatchObject({
      message: "unknown tool: missing",
    });
  });

  it("registers HTTP only when explicitly requested", () => {
    const { service, echo } = setup();
    service.action(echo);
    expect(service.listActions()).toContain(echo);
    expect(
      generateOpenApiSpec({ services: [service] }).paths[
        `/api/${service.name}/echo`
      ],
    ).toBeDefined();
    const publicTool = service.tool({
      name: "public",
      http: true,
      execute: () => Effect.succeed("ok"),
    });
    expect(service.listActions()).toContain(publicTool);
    expect(service.listTools()).toContain(publicTool);
  });

  it("gives an identified input schema a top-level object type", () => {
    const Input = Schema.Struct({ name: Schema.String }).annotate({
      identifier: "GreetInput",
    });
    const registry = createMcpRegistry({
      tools: [
        defineTool({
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

  it("describes Schema.Json in an input as a recursive JSON value, not as anything", () => {
    const registry = createMcpRegistry({
      tools: [
        defineTool({
          name: "store",
          input: Schema.Struct({ data: Schema.Json }),
          execute: () => Effect.succeed("ok"),
        }),
      ],
    });
    const schema = registry.listTools()[0]!.inputSchema as any;
    expect(schema.properties.data).toEqual({ $ref: "#/$defs/Json" });
    expect(schema.$defs.Json.anyOf).toContainEqual({
      type: "array",
      items: { $ref: "#/$defs/Json" },
    });
  });

  it("supports standalone tools, late definitions and detects duplicate names", async () => {
    const { service, registry } = setup();
    const standalone = defineTool({
      name: "later",
      execute: () => Effect.succeed("ok"),
    });
    expect(await run(standalone.run())).toBe("ok");
    expect(service.tool(standalone)).toBe(service);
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
      createMcpRegistry({
        services: [service],
        tools: [
          defineTool({ name: "echo", execute: () => Effect.succeed("other") }),
        ],
      }),
    ).toThrow("Duplicate MCP tool");
    expect(() =>
      defineTool({
        name: "primitive",
        input: Schema.String as never,
        execute: () => Effect.succeed("other"),
      }),
    ).toThrow("object schema");
    expect(() => defineService("elsewhere").tool(standalone)).toThrow(
      "already registered",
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
    const call = async (request: Request, ctx?: object) =>
      (await run(handler(request, ctx))).json();
    const success = await call(
      rpc("tools/call", { name: "echo", arguments: { message: "hi" } }),
      { user: { id: "alice" } },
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
    expect(denied.result.content[0].text).toBe(
      "Access denied for action 'echo'",
    );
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
    const service = defineService("structured");
    service.tool({
      name: "when",
      input: Schema.Struct({ at: Schema.DateFromString }),
      output: Schema.Struct({ at: Schema.DateFromString }),
      execute: ({ input }) => Effect.succeed({ at: input.at }),
    });
    const handler = createMcpHandler({
      registry: createMcpRegistry({ services: [service] }),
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
      defineServicePlugin({
        name: "mcp",
        setup: ({ routes }) =>
          routes.endpoint({
            name: "mcp",
            method: "POST",
            path: "/mcp",
            scope: "app",
            handler: ({ request, ctx }) => handler(request, { user: ctx.user }),
          }),
      }),
    );
    const app = track(brick({ services: [service], requestLogging: false }));
    const response = await postJson(app, "/api/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect((await response.json()).result.tools[0].name).toBe("echo");
  });
});

describe("tool http", () => {
  it("keeps tool-only services out of routes and OpenAPI", async () => {
    const service = defineService("hidden_tools");
    service.tool({ name: "hidden", execute: () => Effect.succeed("secret") });
    const app = track(brick({ services: [service], requestLogging: false }));
    expect((await postJson(app, "/api/hidden_tools/hidden")).status).toBe(404);
    const spec = await (await get(app, "/openapi.json")).json();
    expect(spec.paths["/api/hidden_tools/hidden"]).toBeUndefined();
  });

  it("serves opted-in tools through HTTP with OpenAPI entries", async () => {
    const service = defineService("http_tools");
    service.tool({
      name: "visible",
      http: true,
      execute: () => Effect.succeed("visible"),
    });
    const registered = service.tool({
      name: "registered",
      execute: () => Effect.succeed("registered"),
    });
    service.action(registered);
    const app = track(brick({ services: [service], requestLogging: false }));
    for (const name of ["visible", "registered"]) {
      const response = await postJson(app, `/api/http_tools/${name}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(name);
    }
    const spec = await (await get(app, "/openapi.json")).json();
    expect(spec.paths["/api/http_tools/visible"]).toBeDefined();
    expect(spec.paths["/api/http_tools/registered"]).toBeDefined();
  });
});

function _typeAssertions() {
  const { echo, service } = setup();
  const input: Parameters<typeof echo.run>[0] = { message: "hello" };
  const output: Effect.Effect<string, unknown, unknown> = echo.run(input, {
    user: { id: "alice" },
  });
  // @ts-expect-error Tool inputs must retain their schema type.
  echo.run({ message: 123 });
  // @ts-expect-error Tool outputs must retain their schema type.
  const wrongOutput: Effect.Effect<number, unknown, unknown> = echo.run(input);
  service.tool({
    name: "typed_context",
    input: Schema.Struct({ enabled: Schema.Boolean }),
    output: Schema.String,
    authorize: ({ ctx }) => Effect.succeed(ctx.user !== null),
    annotations: {
      title: "Typed",
      idempotentHint: true,
      destructiveHint: false,
    },
    execute: ({ input, ctx }) => {
      const enabled: boolean = input.enabled;
      const userId: string = ctx.user.id;
      // @ts-expect-error The context still has a typed user.
      void ctx.user.missing;
      return Effect.succeed(enabled ? userId : "disabled");
    },
  });
  return { output, wrongOutput };
}
void _typeAssertions;
