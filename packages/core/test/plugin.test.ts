import { describe, expect, it, spyOn } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Schema } from "effect";
import * as Brick from "../src";
import { get, postJson, track } from "./helpers";
import { socket } from "../../sockets/src";

const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect as Effect.Effect<A, E>);
const ACTION_META = Symbol.for("brickkit.core.action.meta");

const pages = sqliteTable("plugin_pages", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
});
class Actor extends Context.Service<Actor, { id: string }>()("test/Actor") {}
const Alice = Brick.Middleware({
  provides: Actor,
  resolve: () => Effect.succeed({ id: "alice" }),
});
function makeHost() {
  return Brick.Service("pages", { middleware: [Alice] });
}
function greeting(
  routes?:
    | false
    | { hello?: false | { path?: string; scope?: "app" | "service" } },
) {
  return Brick.ServicePlugin({
    name: "greeting",
    routes,
    setup({ routes }) {
      const hello = routes.action({
        name: "hello",
        method: "GET",
        path: "/hello",
        input: Schema.Struct({ name: Schema.String }),
        output: Schema.Struct({ message: Schema.String }),
        execute: ({ input }) =>
          Effect.succeed({ message: `Hello ${input.name}` }),
      });
      return { hello };
    },
  });
}

describe("plugin installation", () => {
  it("allows a parent to catch a failed dependency and return a successful dependency API", async () => {
    const service = makeHost();
    const broken = Brick.ServicePlugin({
      name: "broken",
      setup() {
        throw new Error("broken");
      },
    });
    const child = greeting();
    const parent = Brick.ServicePlugin({
      name: "parent",
      setup({ service }) {
        try {
          service.use(broken);
        } catch {}
        return { child: service.use(child) };
      },
    });
    const api = service.use(parent);
    expect(await run(api.child.hello.run({ name: "Ada" }))).toEqual({
      message: "Hello Ada",
    });
    expect(service.use(parent)).toBe(api);
    expect(Brick.getPluginActionRoute(api.child.hello)).toMatchObject({
      clientPath: ["pages", "hello"],
    });
  });

  it("rejects undeclared action path parameters", () => {
    const service = makeHost();
    const incompatible = Brick.ServicePlugin({
      name: "path",
      routes: { get: { path: "/:other" } },
      setup({ routes }) {
        return {
          get: routes.action({
            name: "get",
            method: "GET",
            path: "/:id",
            input: Schema.Struct({ id: Schema.String }),
            execute: ({ input }) => Effect.succeed(input.id),
          }),
        };
      },
    });
    expect(() => service.use(incompatible)).toThrow("input schema");
    expect(service.listActions()).toEqual([]);
  });

  it("reuses descriptor identity per host and rejects conflicting configured instances", async () => {
    const service = makeHost();
    const plugin = greeting();
    const api = service.use(plugin);
    expect(service.use(plugin)).toBe(api);
    expect(await run(api.hello.run({ name: "Ada" }))).toEqual({
      message: "Hello Ada",
    });
    expect(() => service.use(greeting())).toThrow("different descriptor");
  });

  it("supports independent resource hosts with typed named contributions", async () => {
    const service = makeHost();
    const first = service.resource({ name: "page", table: pages });
    const second = service.resource({ name: "post", table: pages });
    const plugin = Brick.ResourcePlugin({
      name: "labels",
      setup({ resource, routes }) {
        const label = routes.action({
          name: "label",
          method: "GET",
          path: "/label",
          output: Schema.String,
          execute: () => Effect.succeed(resource.name),
        });
        return { labels: { label } };
      },
    });
    const page = first.use(plugin);
    const post = second.use(plugin);
    expect(page === first).toBe(true);
    expect(first.use(plugin)).toBe(page);
    expect(await run(page.labels.label.run())).toBe("page");
    expect(await run(post.labels.label.run())).toBe("post");
    expect(Brick.getPluginActionRoute(page.labels.label, "/v2")).toEqual({
      method: "GET",
      path: "/v2/pages/page/label",
      clientPath: ["pages", "page", "labels", "label"],
      plugin: "labels",
      resource: "page",
    });
    expect(page.table).toBe(pages);
  });

  it("keeps disabled routes callable locally and applies prefix-aware overrides", async () => {
    const service = makeHost();
    const local = service.use(greeting(false));
    expect(Brick.getPluginActionRoute(local.hello)).toBe(false);
    expect(await run(local.hello.run({ name: "Ada" }))).toEqual({
      message: "Hello Ada",
    });
    expect(
      JSON.stringify(Brick.generateOpenApiSpec({ services: [service] })),
    ).not.toContain("greeting");
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    expect((await get(app, "/api/pages/hello?name=Ada")).status).toBe(404);
    expect(app.definition.routes).toEqual([]);

    const other = Brick.Service("other");
    const api = other.use(
      greeting({ hello: { scope: "app", path: "/welcome" } }),
    );
    expect(Brick.getPluginActionRoute(api.hello, "/v3")).toEqual({
      method: "GET",
      path: "/v3/welcome",
      clientPath: ["other", "hello"],
      plugin: "greeting",
      resource: undefined,
    });
    const served = track(
      Brick.App({ services: [other], prefix: "/v3", requestLogging: false }),
    );
    expect(await (await get(served, "/v3/welcome?name=Ada")).json()).toEqual({
      message: "Hello Ada",
    });
  });

  it("stores bindings on the action for duplicated copies of the package", () => {
    // SSR runtimes may load a second copy; the binding travels on the action via a global symbol.
    type Meta = Record<symbol, { route?: { enabled: boolean } }>;
    const service = makeHost();
    const api = service.use(greeting());
    expect((api.hello as unknown as Meta)[ACTION_META]?.route?.enabled).toBe(
      true,
    );
    const disabled = Brick.Service("muted").use(greeting({ hello: false }));
    expect(
      (disabled.hello as unknown as Meta)[ACTION_META]?.route?.enabled,
    ).toBe(false);
  });

  it("rolls back registrations, dependencies, and resource contributions when setup fails", () => {
    const service = makeHost();
    const resource = service.resource({ name: "page", table: pages });
    const baseline = service.listActions();
    const label = Brick.ResourcePlugin({
      name: "label",
      setup: () => ({ labels: "ok" }),
    });
    const dependency = greeting();
    const broken = Brick.ServicePlugin({
      name: "broken",
      setup({ service, routes }) {
        service.use(dependency);
        resource.use(label);
        routes.endpoint({
          name: "raw",
          method: "GET",
          path: "/raw",
          handler: () => Effect.succeed("raw"),
        });
        throw new Error("failed setup");
      },
    });
    expect(() => service.use(broken)).toThrow("failed setup");
    expect(service.listActions()).toEqual(baseline);
    expect("labels" in resource).toBe(false);
    expect(Brick.getPluginEndpoints(service)).toEqual([]);
    expect(service.use(dependency).hello).toBeDefined();
    expect(resource.use(label).labels).toBe("ok");
  });

  it("rolls back a socket a failed plugin setup declared", () => {
    const service = makeHost();
    const broken = Brick.ServicePlugin({
      name: "broken-socket",
      setup({ service }): void {
        socket(service, {
          name: "live",
          input: {},
          output: {},
          handlers: {},
        });
        throw new Error("setup failed");
      },
    });
    expect(() => service.use(broken)).toThrow("setup failed");
    expect(Brick.App({ services: [service] }).definition.sockets).toEqual([]);
  });

  it("rejects a plugin route that collides with an action", () => {
    const service = makeHost();
    service.use(greeting());
    service.action({
      name: "other",
      method: "GET",
      path: "/hello",
      execute: () => Effect.succeed("host"),
    });
    expect(() => Brick.App({ services: [service] })).toThrow(
      "duplicate plugin route",
    );
  });

  it("rejects cycles, contribution collisions, duplicate route names and unknown overrides", () => {
    const service = makeHost();
    const cyclic = Brick.ServicePlugin({
      name: "cycle",
      setup({ service }): void {
        service.use(cyclic);
      },
    });
    expect(() => service.use(cyclic)).toThrow("cycle");
    const resource = service.resource({ name: "page", table: pages });
    expect(() =>
      resource.use(
        Brick.ResourcePlugin({
          name: "invalid",
          setup: () => ({ name: "replace" }),
        }),
      ),
    ).toThrow("collides");
    const duplicate = Brick.ServicePlugin({
      name: "duplicate",
      setup({ routes }) {
        routes.endpoint({
          name: "raw",
          method: "GET",
          path: "/raw",
          handler: () => Effect.succeed("one"),
        });
        routes.endpoint({
          name: "raw",
          method: "GET",
          path: "/other",
          handler: () => Effect.succeed("two"),
        });
      },
    });
    expect(() => service.use(duplicate)).toThrow("Duplicate plugin route name");
    expect(() =>
      service.use(greeting({ hello: { path: "/../escape" } })),
    ).toThrow("Invalid plugin route path");
    expect(() =>
      service.use(
        Brick.ServicePlugin({
          name: "unknown",
          routes: { missing: false },
          setup: () => ({}),
        }),
      ),
    ).toThrow("unknown route");
    expect(() =>
      Brick.ServicePlugin({ name: " padded", setup: () => ({}) }),
    ).toThrow("whitespace");
  });

  it("refuses a plugin on a host of the wrong kind, and resource scope on a service", () => {
    const service = makeHost();
    const resource = service.resource({ name: "page", table: pages });
    expect(() => resource.use(greeting() as never)).toThrow(
      "does not support this installation host",
    );
    expect(() =>
      service.use(
        Brick.ServicePlugin({
          name: "scoped",
          setup: ({ routes }) =>
            routes.endpoint({
              name: "raw",
              method: "GET",
              path: "/raw",
              scope: "resource" as never,
              handler: () => Effect.succeed("raw"),
            }),
        }),
      ),
    ).toThrow("cannot use resource scope");
  });

  it("resolves typed service context for raw endpoints and closes the route registrar after setup", async () => {
    const service = makeHost();
    let saved:
      | Parameters<
          Parameters<typeof Brick.ServicePlugin>[0]["setup"]
        >[0]["routes"]
      | undefined;
    service.use(
      Brick.ServicePlugin({
        name: "raw",
        setup({ routes }) {
          saved = routes;
          routes.endpoint({
            name: "who",
            method: "GET",
            path: "/who",
            handler: function* () {
              return (yield* Actor).id;
            },
          });
        },
      }),
    );
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    const response = await get(app, "/api/pages/who");
    expect(await response.text()).toBe("alice");
    expect(response.headers.get("x-trace-id")).toStartWith("tr_");
    expect(() =>
      saved!.endpoint({
        name: "late",
        method: "GET",
        path: "/late",
        handler: () => Effect.succeed("late"),
      }),
    ).toThrow("during setup");
  });

  it("answers endpoints with the request's params, query, body and headers, and what they set", async () => {
    const service = makeHost();
    service.use(
      Brick.ServicePlugin({
        name: "echo",
        setup({ routes }) {
          routes.endpoint({
            name: "echo",
            method: "POST",
            path: "/echo/:id",
            handler: ({ params, query, body, headers, set }) =>
              Effect.sync(() => {
                set.status = 201;
                set.headers["x-echo"] = "yes";
                return {
                  params,
                  query,
                  body,
                  agent: headers["x-agent"],
                };
              }),
          });
          routes.endpoint({
            name: "teapot",
            method: "GET",
            path: "/teapot",
            scope: "app",
            handler: () =>
              Effect.succeed(new Response("short and stout", { status: 418 })),
          });
          routes.endpoint({
            name: "nothing",
            method: "GET",
            path: "/nothing",
            handler: () => Effect.void,
          });
          routes.endpoint({
            name: "refuse",
            method: "GET",
            path: "/refuse",
            handler: () => Effect.fail("not a brick error"),
          });
        },
      }),
    );
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    const echoed = await postJson(
      app,
      "/api/pages/echo/7?q=1",
      { a: 1 },
      { "x-agent": "tests" },
    );
    expect(echoed.status).toBe(201);
    expect(echoed.headers.get("x-echo")).toBe("yes");
    expect(await echoed.json()).toEqual({
      params: { id: "7" },
      query: { q: "1" },
      body: { a: 1 },
      agent: "tests",
    });
    const teapot = await get(app, "/api/teapot");
    expect(teapot.status).toBe(418);
    expect(await teapot.text()).toBe("short and stout");
    expect((await get(app, "/api/pages/nothing")).status).toBe(200);
    const log = spyOn(console, "error").mockImplementation(() => {});
    const refused = await get(app, "/api/pages/refuse").finally(() =>
      log.mockRestore(),
    );
    expect(refused.status).toBe(500);
    expect(await refused.json()).toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
    });
    const invalid = await app.handle(
      new Request("http://localhost/api/pages/echo/7", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
    );
    expect(invalid.status).toBe(400);
  });

  it("refuses a plugin route that another route holds", () => {
    const service = makeHost();
    service.action({
      name: "who",
      method: "GET",
      path: "/who",
      execute: () => Effect.succeed("action"),
    });
    service.use(
      Brick.ServicePlugin({
        name: "raw",
        setup: ({ routes }) =>
          routes.endpoint({
            name: "who",
            method: "GET",
            path: "/who",
            handler: () => Effect.succeed("endpoint"),
          }),
      }),
    );
    expect(() => Brick.App({ services: [service] })).toThrow(
      "duplicate plugin route 'GET /api/pages/who'",
    );
  });

  it("serves plugin actions over HTTP, with path parameters, under the owner's route", async () => {
    const service = makeHost();
    const page = service.resource({ name: "page", table: pages });
    page.use(
      Brick.ResourcePlugin({
        name: "read",
        setup: ({ routes, resource }) => ({
          read: routes.action({
            name: "get",
            method: "GET",
            path: "/:id",
            input: Schema.Struct({ id: Schema.String }),
            output: Schema.String,
            execute: ({ input }) =>
              Effect.succeed(`${resource.name}:${input.id}`),
          }),
        }),
      }),
    );
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    expect(app.definition.routes).toEqual([
      expect.objectContaining({
        method: "GET",
        path: "/api/pages/page/:id",
        service: "pages",
        action: "page.get",
        plugin: "read",
        inputSource: "query",
      }),
    ]);
    expect(await (await get(app, "/api/pages/page/7")).text()).toBe("page:7");
    expect(app.definition.plugins).toEqual([]);
  });

  it("checks plugin input before decoding it, and the runtime output instead of the published one", async () => {
    const service = makeHost();
    const api = service.use(
      Brick.ServicePlugin({
        name: "checked",
        setup: ({ routes }) => ({
          find: routes.action({
            name: "find",
            method: "POST",
            path: "/find",
            input: Schema.Struct({ depth: Schema.Number }),
            output: Schema.Struct({ id: Schema.String }),
            runtimeOutput: Schema.Struct({
              id: Schema.String,
              extra: Schema.String,
            }),
            checkInput: (input) =>
              (input as { depth?: number }).depth! > 2
                ? [{ path: "depth", message: "too deep" }]
                : undefined,
            execute: () =>
              Effect.succeed({ id: "a", extra: "b" } as { id: string }),
          }),
        }),
      }),
    );
    const found: object = await run(api.find.run({ depth: 1 }));
    expect(found).toEqual({ id: "a", extra: "b" });
    expect(await run(Effect.flip(api.find.run({ depth: 3 })))).toMatchObject({
      _tag: "ValidationError",
      status: 400,
      errors: [{ path: "depth", message: "too deep" }],
    });
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    const response = await postJson(app, "/api/pages/find", { depth: 9 });
    expect(response.status).toBe(400);
    const spec = Brick.generateOpenApiSpec({ services: [service] });
    expect(
      JSON.stringify(spec.paths["/api/pages/find"].post.responses["200"]),
    ).not.toContain("extra");
  });

  it("exports scoped resource-plugin actions under public names with plugin/resource metadata (issue #27)", () => {
    const service = makeHost();
    const resource = service.resource({ name: "page", table: pages });
    const api = resource.use(
      Brick.ResourcePlugin({
        name: "@brickkit/core/crud",
        setup({ routes }) {
          const list = routes.action({
            name: "list",
            method: "POST",
            path: "/query",
            output: Schema.Struct({ items: Schema.Array(Schema.String) }),
            execute: () => Effect.succeed({ items: [] as string[] }),
          });
          const get = routes.action({
            name: "get",
            method: "GET",
            path: "/:id",
            input: Schema.Struct({ id: Schema.String }),
            output: Schema.String,
            execute: ({ input }) => Effect.succeed(input.id),
          });
          return { list, get };
        },
      }),
    );
    expect(api.list.name).toBe("page.list");
    expect(api.get.name).toBe("page.get");
    expect(
      service
        .listActions()
        .map((action) => action.name)
        .sort(),
    ).toEqual(["page.get", "page.list"]);
    expect(Brick.getPluginActionRoute(api.list)).toMatchObject({
      plugin: "@brickkit/core/crud",
      resource: "page",
    });
    const { services } = track(
      Brick.App({ services: [service], requestLogging: false }),
    ).architecture();
    expect(services[0]!.actions.map((action) => action.name).sort()).toEqual([
      "page.get",
      "page.list",
    ]);
    const spec = Brick.generateOpenApiSpec({ services: [service] });
    const operations = Object.values(spec.paths).flatMap((path) =>
      Object.values(path as Record<string, any>),
    ) as any[];
    expect(operations.length).toBe(2);
    for (const operation of operations) {
      expect(operation.operationId).not.toContain("@brickkit/core/crud");
      expect(operation.summary).not.toContain("@brickkit/core/crud");
      expect(operation["x-brick-plugin"]).toBe("@brickkit/core/crud");
    }
    expect(JSON.stringify(operations)).toContain("page.list");
    const hello = Brick.Service("hello_host").use(
      Brick.ServicePlugin({
        name: "@brickkit/greeting",
        setup: ({ routes }) => ({
          hello: routes.action({
            name: "hello",
            method: "GET",
            path: "/hello",
            output: Schema.String,
            execute: () => Effect.succeed("hi"),
          }),
        }),
      }),
    );
    expect(hello.hello.name).toBe("hello");
  });
});

// Compile-time assertions run as part of `bun run typecheck`.
function checkPluginTypes() {
  const service = makeHost();
  type TypedService = typeof service;
  const plugin = Brick.ServicePlugin({
    name: "typed",
    setup({ routes }: Brick.ServicePluginContext<TypedService>) {
      const who = routes.action({
        name: "who",
        method: "GET",
        path: "/who",
        input: Schema.Struct({ suffix: Schema.String }),
        output: Schema.String,
        guard: function* () {
          yield* Actor;
        },
        execute: function* ({ input }) {
          const id: string = (yield* Actor).id;
          // @ts-expect-error Input derives from its Schema.
          void input.missing;
          return id + input.suffix;
        },
      });
      return { who };
    },
  });
  const api = service.use(plugin);
  const output: Effect.Effect<string, unknown, unknown> = api.who.run({
    suffix: "!",
  });
  // @ts-expect-error Missing required schema field.
  api.who.run({});
  // @ts-expect-error API inference has no arbitrary property.
  void api.missing;
  const resource = service.resource({ name: "page", table: pages });
  type TypedResource = typeof resource;
  const labeled = resource.use(
    Brick.ResourcePlugin({
      name: "typed-label",
      setup({
        resource,
        routes,
      }: Brick.ResourcePluginContext<TypedService, TypedResource>) {
        const table: typeof pages = resource.table;
        void table;
        const count = routes.action({
          name: "count",
          method: "GET",
          path: "/count",
          output: Schema.Number,
          execute: () => Effect.succeed(1),
        });
        return { labels: { count } };
      },
    }),
  );
  const count: Effect.Effect<number, unknown, unknown> =
    labeled.labels.count.run();
  // @ts-expect-error Table type survives resource extension.
  void labeled.table.missing;
  // @ts-expect-error Contributions are inferred precisely.
  labeled.labels.missing();
  const plainService = Brick.Service("plain", {
    database: Brick.Database("plain", {
      tables: { pages },
      sqlite: ":memory:",
    }),
  });
  const plainResource = plainService.resource({ name: "plain", table: pages });
  const requiresUser = Brick.ResourcePlugin({
    name: "requires-user",
    setup({
      service,
    }: Brick.ResourcePluginContext<TypedService, TypedResource>) {
      return {
        reveal: () => service.resolveContext().pipe(Effect.map(() => "id")),
      };
    },
  });
  resource.use(requiresUser);
  // @ts-expect-error A resource plugin requiring user context cannot install on another host.
  plainResource.use(requiresUser);
  // @ts-expect-error Service plugins preserve required service context too.
  plainService.use(plugin);
  Brick.ServicePlugin({
    name: "async",
    // @ts-expect-error Setup registers declarations synchronously.
    setup: async () => ({}),
  });
  Brick.ResourcePlugin({
    name: "async-resource",
    // @ts-expect-error Resource setup is synchronous too.
    setup: async () => ({}),
  });
  void output;
  void count;
}
void checkPluginTypes;
