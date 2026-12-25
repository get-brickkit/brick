import { describe, expect, it, spyOn } from "bun:test";
import { Effect, Schema, Scope } from "effect";
import {
  HttpEffect,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Brick from "../src";
import { track } from "./helpers";

/** What a response says, without what differs from one call to the next. */
const said = async (response: Response) => ({
  status: response.status,
  headers: [...response.headers].filter(
    ([name]) => !["x-request-id", "x-trace-id"].includes(name),
  ),
  ids: ["x-request-id", "x-trace-id"].map((name) => response.headers.has(name)),
  body: (await response.text()).replace(/req_[\w-]+/, "req"),
});

/** An app answers its first request through the router, as its layer is not built yet, and the next ones itself. */
const bothWays = (make: () => Brick.App) => async (request: () => Request) => {
  const app = track(make());
  const routed = await said(await app.fetch(request()));
  const direct = await said(await app.fetch(request()));
  return { routed, direct };
};

const get = (path: string, init?: RequestInit) => () =>
  new Request(`http://localhost${path}`, init);
const send = (body: BodyInit | null, type = "application/json") =>
  get("/things", {
    method: "POST",
    body,
    headers: { "content-type": type },
  });

describe("an action answered without the router", () => {
  const ask = bothWays(() => {
    const things = Brick.Service("things");
    things.action({
      name: "read",
      method: "GET",
      path: "/:id",
      input: Schema.Struct({
        id: Schema.String,
        tag: Schema.optional(Schema.Array(Schema.String)),
      }),
      output: Schema.Struct({ id: Schema.String, tag: Schema.Unknown }),
      execute: ({ input }) =>
        Effect.succeed({ id: input.id, tag: input.tag ?? null }),
    });
    things.action({
      name: "create",
      path: "/",
      input: Schema.Struct({ name: Schema.String }),
      output: Schema.String,
      execute: ({ input }) => Effect.succeed(input.name),
    });
    things.action({
      name: "reread",
      path: "/reread",
      input: Schema.Struct({ name: Schema.String }),
      execute: function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const { byteLength } = yield* Effect.orDie(request.arrayBuffer);
        return { text: yield* Effect.orDie(request.text), byteLength };
      },
    });
    things.action({
      name: "routed",
      method: "GET",
      path: "/:id/routed",
      execute: function* () {
        return {
          params: yield* HttpRouter.params,
          search: yield* HttpServerRequest.ParsedSearchParams,
          path: (yield* HttpRouter.RouteContext).route.path,
        };
      },
    });
    things.action({
      name: "cookie",
      method: "GET",
      path: "/as/cookie",
      execute: function* () {
        yield* HttpEffect.appendPreResponseHandler((_, response) =>
          Effect.succeed(
            HttpServerResponse.setHeader(response, "set-cookie", "seen=1"),
          ),
        );
        return { ok: true };
      },
    });
    things.action({
      name: "answer",
      method: "GET",
      path: "/as/response",
      execute: () =>
        Effect.succeed(
          new Response("made", {
            status: 418,
            headers: [
              ["set-cookie", "a=1"],
              ["set-cookie", "b=2"],
            ],
          }),
        ),
    });
    things.action({
      name: "nothing",
      method: "GET",
      path: "/as/nothing",
      status: 204,
      execute: () => Effect.succeed("ignored"),
    });
    things.action({
      name: "unsendable",
      method: "GET",
      path: "/as/bigint",
      execute: () => Effect.succeed({ n: 1n }),
    });
    return Brick.App({
      prefix: "/",
      services: [things],
      requestLogging: false,
      endpoints: [
        {
          method: "GET",
          path: "/things/files/*",
          handler: () => Effect.succeed("a file"),
        },
      ],
    });
  });

  it.each([
    ["a path parameter", get("/things/a%20b")],
    ["a repeated query key", get("/things/a?tag=1&tag=2")],
    ["another case, two slashes and a slash at the end", get("/Things//a/")],
    ["the bare prefix of an endpoint's wildcard", get("/things/files")],
    ["an endpoint under a wildcard", get("/things/files/a")],
    ["HEAD", get("/things/a", { method: "HEAD" })],
    ["a method no route has", get("/things/a", { method: "DELETE" })],
    ["no route", get("/nowhere")],
    ["an unknown query key", get("/things/a?nope=1")],
    ["a JSON body", send('{"name":"é"}')],
    ["a body that is not JSON", send("{")],
    ["a body that fails its schema", send('{"name":1}')],
    ["no body", send(null)],
    ["a form", send("name=x", "application/x-www-form-urlencoded")],
    ["a Response of the action's own", get("/things/as/response")],
    ["a 204", get("/things/as/nothing")],
  ])("answers %s as the router does", async (_, request) => {
    const { routed, direct } = await ask(request);
    expect(direct).toEqual(routed);
  });

  it("reads a JSON body behind a byte order mark", async () => {
    const { routed, direct } = await ask(send('\ufeff{"name":"a"}'));
    expect(direct.status).toBe(200);
    expect(direct).toEqual(routed);
  });

  it("leaves the body to a handler that reads the request again", async () => {
    const { routed, direct } = await ask(
      get("/things/reread", {
        method: "POST",
        body: '{"name":"é"}',
        headers: { "content-type": "application/json" },
      }),
    );
    expect(JSON.parse(direct.body)).toEqual({
      text: '{"name":"é"}',
      byteLength: 13,
    });
    expect(direct).toEqual(routed);
  });

  it("gives a handler what Effect's router read from the URL", async () => {
    const { routed, direct } = await ask(get("/things/7/routed?tag=1&tag=2"));
    expect(JSON.parse(direct.body)).toEqual({
      params: { id: "7" },
      search: { tag: ["1", "2"] },
      path: "/things/:id/routed",
    });
    expect(direct).toEqual(routed);
  });

  it("runs what a handler appends for its response", async () => {
    const { routed, direct } = await ask(get("/things/as/cookie"));
    expect(direct.headers).toContainEqual(["set-cookie", "seen=1"]);
    expect(direct).toEqual(routed);
  });

  it("answers a body that breaks off as the router does", async () => {
    spyOn(console, "error").mockImplementation(() => {});
    const { routed, direct } = await ask(() =>
      send(
        new ReadableStream({
          pull: (controller) => controller.error(new Error("cut")),
        }),
      )(),
    );
    expect(direct).toEqual(routed);
  });

  it("answers a result that cannot be sent with the hidden 500, as the router does", async () => {
    spyOn(console, "error").mockImplementation(() => {});
    const { routed, direct } = await ask(get("/things/as/bigint"));
    expect(direct).toEqual(routed);
    expect(direct.status).toBe(500);
    expect(direct.body).not.toContain("BigInt");
  });
});

describe("the bare path of a wildcard", () => {
  const app = (paths: Record<string, string>, endpoint?: string) => () => {
    const things = Brick.Service("things");
    for (const [name, path] of Object.entries(paths))
      things.action({
        name,
        method: "GET",
        path,
        output: Schema.Struct({ name: Schema.String }),
        execute: () => Effect.succeed({ name }),
      });
    return Brick.App({
      services: [things],
      endpoints: endpoint
        ? [
            {
              // Not in the types, and plain JavaScript can give it.
              method: "*" as "GET",
              path: endpoint,
              handler: () => Effect.succeed(new Response("endpoint")),
            },
          ]
        : [],
    });
  };

  it.each([
    [
      "the wildcard, before a parameter",
      app({ all: "/files/*", one: "/:id" }),
      "all",
    ],
    ["its own action", app({ all: "/files/*", own: "/files" }), "own"],
    [
      "its own action, beside an endpoint for every method",
      app({ own: "/files" }, "/api/things/files/*"),
      "own",
    ],
  ])("goes to %s, on every request", async (_name, make, name) => {
    const { routed, direct } = await bothWays(make)(get("/api/things/files"));
    expect(JSON.parse(routed.body)).toEqual({ name });
    expect(direct).toEqual(routed);
  });
});

it("answers 500 when the request logger throws, now or after a wait, as the router does", async () => {
  const ask = bothWays(() => {
    const slow = Brick.Service("slow");
    slow.action({
      name: "now",
      method: "GET",
      execute: () => Effect.succeed({ ok: true }),
    });
    slow.action({
      name: "later",
      method: "GET",
      execute: () => Effect.as(Effect.sleep(1), { ok: true }),
    });
    return Brick.App({
      services: [slow],
      requestLogging: {
        logger: () => {
          throw new Error("no disk");
        },
      },
    });
  });
  spyOn(console, "error").mockImplementation(() => {});
  for (const path of ["/api/slow/now", "/api/slow/later"]) {
    const { routed, direct } = await ask(get(path));
    expect(direct.status).toBe(500);
    expect(direct).toEqual(routed);
  }
});

describe("the scope of a request", () => {
  const events: string[] = [];
  const opened = (name: string) =>
    Effect.acquireRelease(
      Effect.sync(() => events.push(`open ${name}`)),
      () => Effect.sync(() => events.push(`close ${name}`)),
    ) as Effect.Effect<unknown, never, Scope.Scope>;
  const make = () => {
    const scoped = Brick.Service("scoped");
    scoped.action({
      name: "json",
      method: "GET",
      execute: () => Effect.as(opened("json"), { ok: true }),
    });
    scoped.action({
      name: "stream",
      method: "GET",
      execute: () =>
        Effect.as(
          opened("stream"),
          new Response(
            new ReadableStream({
              async pull(controller) {
                await Bun.sleep(5);
                events.push("chunk");
                controller.enqueue(new TextEncoder().encode("x"));
                controller.close();
              },
            }),
          ),
        ),
    });
    return track(Brick.App({ services: [scoped], requestLogging: false }));
  };

  it("closes after the answer, and after the last chunk of a streamed one", async () => {
    const app = make();
    await app.start();
    events.length = 0;
    await app.fetch(new Request("http://localhost/api/scoped/json"));
    await Bun.sleep(1);
    expect(events).toEqual(["open json", "close json"]);
    events.length = 0;
    const response = await app.fetch(
      new Request("http://localhost/api/scoped/stream"),
    );
    expect(await response.text()).toBe("x");
    await Bun.sleep(1);
    expect(events).toEqual(["open stream", "chunk", "close stream"]);
  });

  it.each([
    ["the request logger throws", () => ({ ok: true }), true],
    [
      "the request logger throws before a stream is sent",
      () => new Response(new ReadableStream()),
      true,
    ],
    ["no response can be made", () => Response.error(), false],
  ])("closes when %s", async (_, answer, broken) => {
    const kept = Brick.Service("kept");
    kept.action({
      name: "read",
      method: "GET",
      execute: () => Effect.map(opened("read"), answer),
    });
    const app = track(
      Brick.App({
        services: [kept],
        requestLogging: {
          logger: () => {
            if (broken) throw new Error("no disk");
          },
        },
      }),
    );
    await app.start();
    events.length = 0;
    const response = await app.fetch(
      new Request("http://localhost/api/kept/read"),
    );
    expect(response.status).toBe(500);
    await Bun.sleep(1);
    expect(events).toEqual(["open read", "close read"]);
  });

  it.each([
    ["an action's first call", "/api/none/response"],
    ["an endpoint", "/none"],
    ["an endpoint that fails with status 0", "/failed"],
  ])("answers 500 when no response can be made: %s", async (_, path) => {
    const none = Brick.Service("none");
    none.action({
      name: "response",
      method: "GET",
      execute: () => Effect.succeed(Response.error()),
    });
    const app = track(
      Brick.App({
        services: [none],
        endpoints: [
          {
            method: "GET",
            path: "/none",
            handler: () => Effect.succeed(Response.error()),
          },
          {
            method: "GET",
            path: "/failed",
            handler: () =>
              Effect.fail(
                new Brick.BrickError({
                  code: "NONE",
                  message: "none",
                  status: 0,
                }),
              ),
          },
        ],
        requestLogging: false,
      }),
    );
    // Not started, so the router answers the first request.
    for (const _ of ["first", "second"]) {
      const response = await app.fetch(new Request(`http://localhost${path}`));
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        code: "INTERNAL_SERVER_ERROR",
      });
    }
  });

  it("closes, and interrupts the call, when the client leaves", async () => {
    const left = Brick.Service("left");
    const seen: string[] = [];
    left.action({
      name: "wait",
      method: "GET",
      execute: () =>
        Effect.sleep("30 seconds").pipe(
          Effect.onInterrupt(() => Effect.sync(() => seen.push("interrupted"))),
        ),
    });
    const app = track(Brick.App({ services: [left], requestLogging: false }));
    await app.start();
    const leave = new AbortController();
    const answer = app.fetch(
      new Request("http://localhost/api/left/wait", { signal: leave.signal }),
    );
    await Bun.sleep(5);
    leave.abort();
    expect((await answer).status).toBe(499);
    expect(seen).toEqual(["interrupted"]);
  });
});

describe("a client that leaves before its body is read", () => {
  const make = async () => {
    const ran: string[] = [];
    const posted = Brick.Service("posted");
    posted.action({
      name: "create",
      input: Schema.Struct({ name: Schema.String }),
      execute: ({ input }) => Effect.sync(() => ran.push(input.name)),
    });
    const app = track(Brick.App({ services: [posted], requestLogging: false }));
    await app.start();
    const post = (body: BodyInit, signal: AbortSignal) =>
      app.fetch(
        new Request("http://localhost/api/posted/create", {
          method: "POST",
          body,
          signal,
          headers: { "content-type": "application/json" },
        }),
      );
    return { ran, post };
  };

  it("gets 499 when it had left already, and the action does not run", async () => {
    const { ran, post } = await make();
    const answer = await post('{"name":"a"}', AbortSignal.abort());
    expect(answer.status).toBe(499);
    await Bun.sleep(5);
    expect(ran).toEqual([]);
  });

  it("gets 499 at once when it leaves while the body stalls, and the action does not run", async () => {
    const { ran, post } = await make();
    const leave = new AbortController();
    let stalled!: ReadableStreamDefaultController<Uint8Array>;
    const answer = post(
      new ReadableStream({
        start(controller) {
          stalled = controller;
          controller.enqueue(new TextEncoder().encode('{"name":'));
        },
      }),
      leave.signal,
    );
    await Bun.sleep(5);
    leave.abort();
    const first = await Promise.race([answer, Bun.sleep(500)]);
    expect(first?.status).toBe(499);
    try {
      stalled.enqueue(new TextEncoder().encode('"a"}'));
      stalled.close();
    } catch {
      // The abort may have closed the body.
    }
    await Bun.sleep(5);
    expect(ran).toEqual([]);
  });
});
