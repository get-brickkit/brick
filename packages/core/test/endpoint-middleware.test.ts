import { describe, expect, it, spyOn } from "bun:test";
import { Context, Effect, Layer, Option, Schema } from "effect";
import * as Brick from "../src";
import { get, track } from "./helpers";

class Actor extends Context.Service<Actor, { id: string }>()("epmw/Actor") {}
class Team extends Context.Service<Team, { name: string }>()("epmw/Team") {}
class Sessions extends Context.Service<
  Sessions,
  { find: (token: string) => string | undefined }
>()("epmw/Sessions") {}
class Suspended extends Schema.TaggedError<Suspended>()(
  "Suspended",
  { message: Schema.String },
  { httpApiStatus: 402 },
) {}

const SessionsLive = Layer.succeed(Sessions)({
  find: (token) => ({ good: "u1", bad: "suspended" })[token],
});
const Authenticated = Brick.Middleware({
  provides: Actor,
  error: [Brick.Unauthorized, Suspended],
  resolve: function* ({ request }) {
    const token = request.headers.get("authorization") ?? "";
    if (token === "boom") throw new Error("secret detail");
    const id = (yield* Sessions).find(token);
    if (!id) return yield* new Brick.Unauthorized({ message: "Sign in" });
    if (id === "suspended")
      return yield* new Suspended({ message: "Pay first" });
    return { id };
  },
  identity: ({ id }) => ({ id }),
});
const InTeam = Brick.Middleware({
  provides: Team,
  resolve: () => Effect.map(Actor, ({ id }) => ({ name: `team of ${id}` })),
});

const members = Brick.Service("epmw", { middleware: [Authenticated] });
members.action({
  name: "me",
  method: "GET",
  execute: () => Effect.map(Actor, ({ id }) => ({ id })),
});
const quiet = { requestLogging: false, layer: SessionsLive } as const;
const as = (token: string) => ({ authorization: token });

describe("an endpoint's middleware", () => {
  it("provides its services and the identity to the handler, in order", async () => {
    const app = track(
      Brick.App({
        ...quiet,
        services: [],
        endpoints: [
          {
            method: "GET",
            path: "/team",
            middleware: [Authenticated, InTeam],
            handler: function* () {
              return {
                id: (yield* Actor).id,
                team: (yield* Team).name,
                identity: yield* Brick.CurrentIdentity,
              };
            },
          },
        ],
      }),
    );
    expect(await (await get(app, "/team", as("good"))).json()).toEqual({
      id: "u1",
      team: "team of u1",
      identity: { id: "u1" },
    });
  });

  it("answers a failure as an action behind the same middleware does", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    let ran = 0;
    const seen: unknown[] = [];
    const app = track(
      Brick.App({
        ...quiet,
        services: [members],
        onError: ({ error }) => Effect.sync(() => void seen.push(error)),
        endpoints: [
          {
            method: "GET",
            path: "/me",
            middleware: [Authenticated],
            handler: () => Effect.sync(() => ++ran),
          },
        ],
      }),
    );
    for (const [token, status] of [
      ["", 401],
      ["bad", 402],
      ["boom", 500],
    ] as const) {
      const init = { authorization: token, "x-request-id": "req_1" };
      const endpoint = await get(app, "/me", init);
      const action = await get(app, "/api/epmw/me", init);
      expect(endpoint.status).toBe(status);
      const body = await endpoint.text();
      expect(body).toBe(await action.text());
      expect(body).not.toContain("secret detail");
      expect(endpoint.headers.get("x-trace-id")).toMatch(/.+/);
    }
    expect(ran).toBe(0);
    expect(seen.map(String)).toEqual([
      "Error: secret detail",
      "Error: secret detail",
    ]);
    log.mockRestore();
  });

  it("runs after the rate limit and before the body is read", async () => {
    let resolved = 0;
    const Counted = Brick.Middleware({
      provides: Actor,
      error: Brick.Unauthorized,
      resolve: () =>
        Effect.suspend(() => {
          resolved++;
          return Effect.fail(new Brick.Unauthorized({ message: "no" }));
        }),
    });
    const app = track(
      Brick.App({
        ...quiet,
        services: [],
        storage: Brick.Storage({ driver: Brick.memory() }),
        endpoints: [
          {
            method: "POST",
            path: "/upload",
            maxBodyBytes: 10,
            rateLimit: { per: () => "all", max: 1, windowMs: 60_000 },
            middleware: [Counted],
            handler: () => Effect.succeed("ok"),
          },
        ],
      }),
    );
    let pulled = 0;
    const post = () =>
      app.fetch(
        new Request("http://localhost/upload", {
          method: "POST",
          body: new ReadableStream(
            {
              pull(controller) {
                pulled++;
                controller.enqueue(new Uint8Array(100));
              },
            },
            { highWaterMark: 0 },
          ),
        }),
      );
    // Not 413: a caller it refuses sends no body.
    expect((await post()).status).toBe(401);
    expect(pulled).toBe(0);
    expect((await post()).status).toBe(429);
    expect(resolved).toBe(1);
  });

  it("leaves the body to the handler, and wins over the layer", async () => {
    const app = track(
      Brick.App({
        requestLogging: false,
        services: [],
        layer: Layer.merge(SessionsLive, Layer.succeed(Actor)({ id: "layer" })),
      }),
    );
    app.endpoint({
      method: "POST",
      path: "/echo",
      middleware: [Authenticated],
      handler: ({ body }) => Effect.map(Actor, ({ id }) => ({ id, body })),
    });
    const response = await app.fetch(
      new Request("http://localhost/echo", {
        method: "POST",
        headers: { authorization: "good", "content-type": "application/json" },
        body: '{"n":1}',
      }),
    );
    expect(await response.json()).toEqual({ id: "u1", body: { n: 1 } });
  });

  it("is only what the endpoint lists: its service's does not run", async () => {
    const app = track(
      Brick.App({
        ...quiet,
        services: [members],
        endpoints: [
          {
            method: "GET",
            path: "/open",
            service: members,
            handler: () =>
              Effect.map(Effect.serviceOption(Actor), Option.isSome),
          },
        ],
      }),
    );
    const response = await get(app, "/open");
    expect(response.status).toBe(200);
    expect(await response.json()).toBe(false);
  });

  it("answers 500 when nothing provides what the handler reads", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const app = track(
      Brick.App({
        ...quiet,
        services: [],
        endpoints: [
          {
            method: "GET",
            path: "/me",
            handler: () => Effect.map(Actor, String),
          },
        ],
      }),
    );
    const response = await get(app, "/me", as("good"));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("epmw/Actor");
    log.mockRestore();
  });

  it("refuses a middleware that would not run, which would leave the endpoint open", () => {
    const app = track(Brick.App({ ...quiet, services: [] }));
    for (const middleware of [
      Authenticated,
      {},
      null,
      "Authenticated",
      new Set([Authenticated]),
      [undefined],
      [Authenticated, {}],
      Array(1),
    ]) {
      const def = {
        method: "GET",
        path: "/me",
        middleware: middleware as never,
        handler: () => Effect.succeed("open"),
      } as const;
      const refusal =
        "Endpoint 'GET /me': middleware must be a list of what Brick.Middleware() returns";
      expect(() => Brick.App({ ...quiet, endpoints: [def] })).toThrow(refusal);
      expect(() => app.endpoint(def)).toThrow(refusal);
    }
  });

  it("shows in OpenAPI as an action's does, and not to who may read /_brick/services", async () => {
    const handler = () => Effect.succeed("ok");
    for (const services of [[members], []]) {
      const app = track(
        Brick.App({
          ...quiet,
          services,
          endpoints: [{ method: "GET", path: "/open", handler }],
        }),
      );
      app.endpoint({
        method: "GET",
        path: "/closed",
        middleware: [Authenticated],
        handler,
      });
      const document = app.openApiDocument();
      expect(document.paths["/open"].get).toEqual({
        responses: { 200: { description: "Successful response" } },
      });
      const { get: operation } = document.paths["/closed"];
      expect(operation.security).toEqual([{ bearerAuth: [] }]);
      expect(Object.keys(operation.responses)).toEqual(["200", "401", "403"]);
      expect(document.components.securitySchemes.bearerAuth.scheme).toBe(
        "bearer",
      );
      expect(await (await get(app, "/_brick/services")).text()).not.toContain(
        "/closed",
      );
    }
  });
});
