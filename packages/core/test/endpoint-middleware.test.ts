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

  it("shows in OpenAPI and the architecture, as an action's does", async () => {
    const app = track(Brick.App({ ...quiet, services: [members] }));
    const open = { method: "GET", path: "/open" } as const;
    const handler = () => Effect.succeed("ok");
    app.endpoint({ ...open, handler });
    const plain = app.openApiDocument().paths["/open"].get;
    expect(plain).toEqual({
      responses: { 200: { description: "Successful response" } },
    });
    // After the first read, which is cached.
    expect(await (await get(app, "/_brick/services")).json()).toMatchObject({
      endpoints: [{ ...open, hasAuthorize: false, accessPolicy: "public" }],
    });
    app.endpoint({
      method: "GET",
      path: "/closed",
      middleware: [Authenticated],
      handler,
    });
    const alone = track(Brick.App({ ...quiet, services: [] }));
    alone.endpoint({
      method: "GET",
      path: "/closed",
      middleware: [Authenticated],
      handler,
    });
    for (const document of [app.openApiDocument(), alone.openApiDocument()]) {
      const { get: operation } = document.paths["/closed"];
      expect(operation.security).toEqual([{ bearerAuth: [] }]);
      expect(Object.keys(operation.responses)).toEqual(["200", "401", "403"]);
      expect(document.components.securitySchemes.bearerAuth.scheme).toBe(
        "bearer",
      );
    }
    const { endpoints } = (await (
      await get(app, "/_brick/services")
    ).json()) as { endpoints: unknown[] };
    expect(endpoints[1]).toEqual({
      method: "GET",
      path: "/closed",
      hasAuthorize: true,
      accessPolicy: "authorized",
    });
  });
});
