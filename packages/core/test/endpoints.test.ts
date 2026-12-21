import { describe, expect, it, spyOn } from "bun:test";
import { Effect, Layer, Context, Schema } from "effect";
import { sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import * as Brick from "../src";
import { get, postJson, track } from "./helpers";

class Gone extends Schema.TaggedError<Gone>()(
  "Gone",
  { message: Schema.String, details: Schema.optional(Schema.Unknown) },
  { httpApiStatus: 410 },
) {}
class Missing extends Schema.TaggedError<Missing>()(
  "Missing",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

class Greeter extends Context.Service<Greeter, { hello(): string }>()(
  "test/Greeter",
) {}

describe("app.endpoint()", () => {
  it("serves a raw HTML endpoint with status and headers", async () => {
    const app = track(Brick.App({ services: [], requestLogging: false }));
    app.endpoint({
      method: "GET",
      path: "/p/:slug",
      summary: "Public page viewer",
      handler: ({ params, set }) =>
        Effect.sync(() => {
          set.headers["content-type"] = "text/html; charset=utf-8";
          if (params.slug !== "hello") {
            set.status = 404;
            return "<h1>404</h1>";
          }
          return "<h1>hello</h1>";
        }),
    });

    const ok = await get(app, "/p/hello");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("text/html");
    expect(await ok.text()).toBe("<h1>hello</h1>");
    expect(ok.headers.get("x-trace-id")).toMatch(/.+/);
    expect(ok.headers.get("x-request-id")).toMatch(/.+/);

    expect((await get(app, "/p/nope")).status).toBe(404);
  });

  it("gives the handler the request: query, body, headers and ids", async () => {
    const app = track(Brick.App({ services: [], requestLogging: false }));
    app.endpoint({
      method: "POST",
      path: "/echo",
      handler: ({ query, body, headers, request, traceId, requestId }) =>
        Effect.succeed({
          query,
          body,
          tag: headers["x-tag"],
          method: request.method,
          sameIds: traceId === "tr_1" && requestId === "req_1",
        }),
    });
    const response = await app.handle(
      new Request("http://localhost/echo?a=1", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tag": "t",
          "x-trace-id": "tr_1",
          "x-request-id": "req_1",
        },
        body: JSON.stringify({ n: 2 }),
      }),
    );
    expect(await response.json()).toEqual({
      query: { a: "1" },
      body: { n: 2 },
      tag: "t",
      method: "POST",
      sameIds: true,
    });
    expect(response.headers.get("x-trace-id")).toBe("tr_1");
  });

  it("runs the handler with the services of the app's layer", async () => {
    const app = track(
      Brick.App({
        services: [],
        requestLogging: false,
        layer: Layer.succeed(Greeter)({ hello: () => "hi" }),
        endpoints: [
          {
            method: "GET",
            path: "/greet",
            handler: () =>
              Greeter.use((greeter) => Effect.succeed(greeter.hello())),
          },
        ],
      }),
    );
    expect(await (await get(app, "/greet")).text()).toBe("hi");
  });

  it("injects the database of the service, named or first", async () => {
    const database = Brick.Database("ep_svc", {
      tables: {},
      sqlite: ":memory:",
    });
    const svc = Brick.Service("ep_svc", { database });
    const app = track(
      Brick.App({
        services: [svc, Brick.Service("plain")],
        requestLogging: false,
      }),
    );
    const probe: Brick.EndpointDefinition["handler"] = ({ db }) =>
      Effect.succeed({ hasDb: Boolean(db) });
    app.endpoint({ method: "GET", path: "/db-check", handler: probe });
    app.endpoint({
      method: "GET",
      path: "/db-named",
      service: "ep_svc",
      handler: probe,
    });
    app.endpoint({
      method: "GET",
      path: "/db-missing",
      service: "plain",
      handler: probe,
    });
    app.endpoint({
      method: "GET",
      path: "/db-unknown",
      service: "nope",
      handler: probe,
    });
    expect(await (await get(app, "/db-check")).json()).toEqual({ hasDb: true });
    expect(await (await get(app, "/db-named")).json()).toEqual({ hasDb: true });
    expect(await (await get(app, "/db-missing")).json()).toEqual({
      hasDb: false,
    });
    expect(await (await get(app, "/db-unknown")).json()).toEqual({
      hasDb: false,
    });
  });

  it("takes a database handle that no service holds, when it is given at startup", async () => {
    const table = sqliteTable("endpoint_rows", { id: text("id").primaryKey() });
    const database = Brick.Database("main", {
      tables: { table },
      sqlite: ":memory:",
    });
    const app = track(
      Brick.App({
        services: [],
        requestLogging: false,
        endpoints: [
          {
            method: "GET",
            path: "/database",
            database,
            handler: ({ db }) =>
              Effect.map(
                db.all(sql`select 1 as one`),
                (rows: unknown[]) => rows.length,
              ),
          },
        ],
      }),
    );
    expect(await (await get(app, "/database")).text()).toBe("1");
    expect(() =>
      app.endpoint({
        method: "GET",
        path: "/late",
        database: Brick.Database("main", { tables: {}, sqlite: ":memory:" }),
        handler: () => Effect.succeed("x"),
      }),
    ).toThrow("names a database the app does not hold");
  });

  it("mounts endpoints from options, lists them, and keeps both of a double registration", async () => {
    const def: Brick.EndpointDefinition = {
      method: "GET",
      path: "/once",
      handler: () => Effect.succeed("once"),
    };
    const app = track(
      Brick.App({
        services: [],
        requestLogging: false,
        endpoints: [
          {
            method: "GET",
            path: "/ready",
            handler: () => Effect.succeed("ok"),
          },
        ],
      }),
    );
    expect(app.listEndpoints()).toHaveLength(1);
    expect(await (await get(app, "/ready")).text()).toBe("ok");
    app.endpoint(def);
    app.endpoint(def);
    expect(app.listEndpoints()).toHaveLength(3);
    expect(await (await get(app, "/once")).text()).toBe("once");
  });

  it("answers a route added after the first request", async () => {
    const app = track(Brick.App({ services: [], requestLogging: false }));
    expect((await get(app, "/later")).status).toBe(404);
    app.endpoint({
      method: "GET",
      path: "/later",
      handler: () => Effect.succeed({ now: true }),
    });
    expect(await (await get(app, "/later")).json()).toEqual({ now: true });
  });

  it("lets a built-in route win a route, and an endpoint win it from an action", async () => {
    const service = Brick.Service("records");
    service.action({
      name: "raw",
      method: "GET",
      path: "/raw",
      execute: () => Effect.succeed("action"),
    });
    const app = track(
      Brick.App({
        services: [service],
        prefix: "/v2",
        requestLogging: false,
        endpoints: [
          {
            method: "GET",
            path: "/v2/records/raw",
            handler: () => Effect.succeed("endpoint"),
          },
          {
            method: "GET",
            path: "/_health",
            handler: () => Effect.succeed("mine"),
          },
        ],
      }),
    );
    expect(await (await get(app, "/v2/records/raw")).text()).toBe("endpoint");
    expect((await (await get(app, "/_health")).json()).status).toBe("ok");
    // The shadowed action is not one of the app's routes.
    expect(app.definition.routes).toEqual([]);
  });

  it("maps handler failures to the error JSON of actions", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = track(Brick.App({ services: [], requestLogging: false }));
      app.endpoint({
        method: "GET",
        path: "/fail-known",
        handler: () =>
          Effect.fail(
            new Brick.BrickError({
              code: "GONE",
              message: "nope",
              status: 410,
            }),
          ),
      });
      app.endpoint({
        method: "GET",
        path: "/fail-status",
        handler: () => Effect.fail({ status: 403, message: "stop" }),
      });
      app.endpoint({
        method: "GET",
        path: "/fail-unknown",
        handler: () => Effect.die(new Error("kaput")),
      });
      expect((await get(app, "/fail-known")).status).toBe(410);
      const status = await get(app, "/fail-status");
      expect(status.status).toBe(403);
      expect(await status.json()).toMatchObject({
        code: "HTTP_ERROR",
        message: "stop",
        status: 403,
      });
      const unknown = await get(app, "/fail-unknown");
      expect(unknown.status).toBe(500);
      expect(await unknown.json()).toMatchObject({
        name: "InternalServerError",
        code: "INTERNAL_SERVER_ERROR",
        status: 500,
        requestId: expect.any(String),
      });
    } finally {
      error.mockRestore();
    }
  });

  it("answers a thrown { status } and a declared error", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = track(Brick.App({ services: [], requestLogging: false }));
      const paths = {
        "/die-status": () =>
          Effect.die(Object.assign(new Error("stop"), { status: 403 })),
        "/die-server-status": () =>
          Effect.die(Object.assign(new Error("secret"), { status: 502 })),
        "/die-core": () =>
          Effect.die(new Gone({ message: "Gone", details: { a: 1 } })),
        // A declared error is answered as it is, even when its status is 4xx.
        "/fail-core": () => Effect.fail(new Missing({ message: "Missing" })),
      };
      for (const [path, handler] of Object.entries(paths))
        app.endpoint({ method: "GET", path, handler });
      expect(await (await get(app, "/die-status")).json()).toMatchObject({
        code: "HTTP_ERROR",
        message: "stop",
        status: 403,
      });
      const server = await get(app, "/die-server-status");
      expect(server.status).toBe(500);
      expect(await server.text()).not.toContain("secret");
      const core = await get(app, "/die-core");
      expect(core.status).toBe(410);
      expect(await core.json()).toMatchObject({
        name: "ActionExecutionError",
        code: "GONE",
        message: "Gone",
        details: { a: 1 },
      });
      expect(await (await get(app, "/fail-core")).json()).toMatchObject({
        code: "MISSING",
        status: 404,
      });
    } finally {
      error.mockRestore();
    }
  });

  it("lists raw endpoints in the OpenAPI document with {param} paths", async () => {
    const app = track(
      Brick.App({
        services: [],
        requestLogging: false,
        endpoints: [
          {
            method: "GET",
            path: "/p/:slug",
            summary: "Public page viewer",
            description: "Raw HTML page viewer",
            handler: () => Effect.succeed("html"),
          },
        ],
      }),
    );
    app.endpoint({
      method: "POST",
      path: "/later",
      tags: ["misc"],
      handler: () => Effect.succeed("x"),
    });
    const spec = await (await get(app, "/openapi.json")).json();
    const operation = spec.paths["/p/{slug}"]?.get;
    expect(operation?.summary).toBe("Public page viewer");
    expect(operation?.parameters).toEqual([
      { in: "path", name: "slug", required: true, schema: { type: "string" } },
    ]);
    // The document is rebuilt when an endpoint is added.
    expect(spec.paths["/later"].post.tags).toEqual(["misc"]);
    expect(app.openApiDocument().paths["/p/{slug}"]).toBeDefined();
  });

  it("describes in OpenAPI only the endpoint a route serves", async () => {
    const app = track(Brick.App({ services: [], requestLogging: false }));
    app.endpoint({
      method: "GET",
      path: "/dup",
      summary: "served",
      handler: () => Effect.succeed("first"),
    });
    app.endpoint({
      method: "GET",
      path: "/dup",
      summary: "refused",
      handler: () => Effect.succeed("second"),
    });
    expect(await (await get(app, "/dup")).text()).toBe("first");
    expect(app.openApiDocument().paths["/dup"]?.get?.summary).toBe("served");
  });

  it("traces an endpoint when telemetry is on", async () => {
    const app = track(
      Brick.App({ services: [], requestLogging: false, telemetry: true }),
    );
    app.endpoint({
      method: "GET",
      path: "/traced",
      handler: () => Effect.succeed("ok"),
    });
    const response = await get(app, "/traced");
    expect(response.headers.get("traceparent")).toMatch(/^00-/);
  });

  it("a POST body of text is passed as text", async () => {
    const app = track(Brick.App({ services: [], requestLogging: false }));
    app.endpoint({
      method: "POST",
      path: "/text",
      handler: ({ body }) => Effect.succeed(String(body).toUpperCase()),
    });
    const response = await app.handle(
      new Request("http://localhost/text", { method: "POST", body: "abc" }),
    );
    expect(await response.text()).toBe("ABC");
    expect((await postJson(app, "/text", { a: 1 })).status).toBe(200);
  });

  it("refuses a GET endpoint on a socket's route after startup, as Brick.App({ endpoints }) does", async () => {
    const chat = Brick.Service("chat");
    chat.socket({ name: "live", input: {}, output: {}, handlers: {} });
    const app = track(Brick.App({ services: [chat], requestLogging: false }));
    const late = (method: "GET" | "POST") => () =>
      app.endpoint({
        method,
        path: "/api/chat/live",
        handler: () => Effect.succeed("x"),
      });
    expect(late("GET")).toThrow("conflicts with a socket");
    expect(late("GET")).toThrow(Brick.DuplicateNameError);
    expect(app.listEndpoints()).toEqual([]);
    expect(late("POST")).not.toThrow();
  });
});
