import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  spyOn,
  type Mock,
} from "bun:test";
import { Cause, Context, Effect, Exit, Layer, Schema, Scope } from "effect";
import { BunHttpServer } from "@effect/platform-bun";
import {
  HttpEffect,
  HttpRouter,
  HttpServer,
  HttpServerError,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import * as Brick from "../src";
import { memory } from "../src/storage";
import { spanStore } from "../src/telemetry";
import { get, track } from "./helpers";
import { recordSpans } from "./record-spans";

const COOKIE = "a=b\u0001c";
const withCookies = (...values: string[]) => {
  const headers = new Headers();
  for (const value of values) headers.append("set-cookie", value);
  return new Response("x", { headers });
};
type Reply = () => Effect.Effect<any, never, any>;
const before = (
  handler: (
    response: HttpServerResponse.HttpServerResponse,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, any>,
) =>
  Effect.as(
    HttpEffect.appendPreResponseHandler((_, response) => handler(response)),
    { ok: true },
  );

const REPLIES: [string, Reply][] = [
  ["a cookie value", () => Effect.succeed(withCookies(COOKIE))],
  ["a cookie path", () => Effect.succeed(withCookies("a=b; Path=/\u00e9"))],
  ["the second cookie", () => Effect.succeed(withCookies("a=b", COOKIE))],
  [
    "a header of a pre-response handler",
    () =>
      before((response) =>
        Effect.succeed(
          HttpServerResponse.setHeader(response, "x-name", "\u20ac"),
        ),
      ),
  ],
  [
    "a header name of a pre-response handler",
    () =>
      before((response) =>
        Effect.succeed(HttpServerResponse.setHeader(response, "x name", "a")),
      ),
  ],
  [
    "a cookie that a pre-response handler makes",
    () =>
      before((response) =>
        Effect.sync(() =>
          HttpServerResponse.setCookieUnsafe(response, "a", "b", {
            path: "/\u0001",
          }),
        ),
      ),
  ],
];

let logged: Mock<typeof console.error>;
beforeEach(() => {
  logged = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => logged.mockRestore());

/** The answer, or a failure of the test when there is none. */
const soon = async (answer: Promise<Response>) => {
  const response = await Promise.race([
    answer,
    Bun.sleep(2000).then(() => undefined),
  ]);
  if (!response) throw new Error("no answer");
  return response;
};
const expectError = async (response: Response) => {
  expect(response.status).toBe(500);
  expect(response.headers.get("x-trace-id")).toBeTruthy();
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toBeTruthy();
  expect(await response.json()).toMatchObject({
    name: "InternalServerError",
    code: "INTERNAL_SERVER_ERROR",
    status: 500,
    requestId,
  });
  const lines = logged.mock.calls.map((call) => Bun.inspect(call));
  expect(lines.filter((line) => line.includes(requestId!))).not.toBeEmpty();
};

/** An app whose action `/api/s/go` and endpoint `/go` answer with `reply`. */
const make = (reply: Reply, options: Partial<Brick.AppOptions> = {}) => {
  const service = Brick.Service("s");
  service.action({ name: "go", method: "GET", execute: reply });
  service.action({
    name: "ok",
    method: "GET",
    execute: () => Effect.succeed({ ok: true }),
  });
  return Brick.App({
    services: [service],
    requestLogging: false,
    endpoints: [{ method: "GET", path: "/go", handler: reply }],
    ...options,
  } as Brick.AppOptions);
};

describe("an answer whose head cannot be sent", () => {
  for (const [name, reply] of REPLIES)
    for (const path of ["/api/s/go", "/go"])
      it(`is the logged 500 for ${name} at ${path}`, async () => {
        const app = track(make(reply));
        // The first request goes through the router, the next one of an action does not.
        for (const _ of [1, 2]) await expectError(await soon(get(app, path)));
        expect((await soon(get(app, "/api/s/ok"))).status).toBe(200);
      });

  it("is the 500 for a header that an endpoint sets", async () => {
    const app = track(
      Brick.App({
        services: [],
        requestLogging: false,
        endpoints: [
          {
            method: "GET",
            path: "/go",
            handler: ({ set }) =>
              Effect.sync(() => {
                set.headers["set-cookie"] = COOKIE;
                return "x";
              }),
          },
        ],
      }),
    );
    await expectError(await soon(get(app, "/go")));
  });

  it("is the 500 for a cookie of onRateLimited", async () => {
    const app = track(
      Brick.App({
        services: [],
        requestLogging: false,
        storage: Brick.Storage({ driver: memory() }),
        endpoints: [
          {
            method: "GET",
            path: "/go",
            rateLimit: { per: () => "k", max: 1, windowMs: 60_000 },
            onRateLimited: () => withCookies(COOKIE),
            handler: () => Effect.succeed("x"),
          },
        ],
      }),
    );
    expect((await soon(get(app, "/go"))).status).toBe(200);
    await expectError(await soon(get(app, "/go")));
  });

  it("is the logged 500 for a response whose body was read", async () => {
    const app = track(
      make(() =>
        Effect.promise(async () => {
          const response = new Response("x");
          await response.text();
          return response;
        }),
      ),
    );
    for (const path of ["/api/s/go", "/api/s/go", "/go"])
      await expectError(await soon(get(app, path)));
  });

  it("cancels the body that is not sent", async () => {
    let cancelled = 0;
    const app = track(
      make(() =>
        Effect.sync(
          () =>
            new Response(
              new ReadableStream({ cancel: () => void cancelled++ }),
              { headers: { "set-cookie": COOKIE } },
            ),
        ),
      ),
    );
    for (const path of ["/api/s/go", "/api/s/go", "/go"])
      await expectError(await soon(get(app, path)));
    expect(cancelled).toBe(3);
  });

  it("names the header in the log, and not its value", async () => {
    const app = track(
      make(() =>
        before((response) =>
          Effect.succeed(
            HttpServerResponse.setHeader(response, "x-name", "secret\nvalue"),
          ),
        ),
      ),
    );
    await expectError(await soon(get(app, "/go")));
    const line = String(logged.mock.calls[0]);
    expect(line).toContain('the response header "x-name" cannot be sent');
    expect(line).not.toContain("secret");
  });

  it("lets a pre-response handler of an endpoint finish when the client leaves", async () => {
    const client = new AbortController();
    const finished = Promise.withResolvers<boolean>();
    const app = track(
      make(() =>
        before((response) =>
          Effect.sync(() => client.abort()).pipe(
            Effect.andThen(Effect.yieldNow),
            Effect.as(response),
            Effect.onExit((exit) =>
              Effect.sync(() => finished.resolve(Exit.isSuccess(exit))),
            ),
          ),
        ),
      ),
    );
    void app
      .fetch(new Request("http://x/go", { signal: client.signal }))
      .catch(() => {});
    expect(await finished.promise).toBe(true);
  });

  it("is the quiet 499 when the client leaves in the pre-response handler of an action", async () => {
    const client = new AbortController();
    const app = track(
      make(() =>
        before(() =>
          Effect.andThen(
            Effect.sync(() => client.abort()),
            Effect.never,
          ),
        ),
      ),
    );
    await app.start();
    const response = await soon(
      app.fetch(new Request("http://x/api/s/go", { signal: client.signal })),
    );
    expect(response.status).toBe(499);
    expect(logged).not.toHaveBeenCalled();
  });

  it("is the quiet 503 for a pre-response handler that interrupts itself", async () => {
    const app = track(make(() => before(() => Effect.interrupt)));
    for (const path of ["/go", "/api/s/go", "/api/s/go"])
      expect((await soon(get(app, path))).status).toBe(503);
    expect(logged).not.toHaveBeenCalled();
  });

  it("does not run a handler that a pre-response handler appends", async () => {
    const app = track(
      make(() =>
        before(
          (response) =>
            Effect.as(
              HttpEffect.appendPreResponseHandler((_, late) =>
                Effect.succeed(
                  HttpServerResponse.setHeader(late, "x-late", "1"),
                ),
              ),
              response,
            ) as Effect.Effect<HttpServerResponse.HttpServerResponse>,
        ),
      ),
    );
    for (const path of ["/go", "/api/s/go", "/api/s/go"])
      expect((await soon(get(app, path))).headers.get("x-late")).toBeNull();
  });

  it("reaches a client over the network, and onError", async () => {
    const failures: unknown[] = [];
    const app = track(
      make(REPLIES[0]![1], {
        onError: ({ error }) => Effect.sync(() => void failures.push(error)),
      }),
    );
    const { port } = app.listen(0);
    for (const path of ["/api/s/go", "/go"])
      await expectError(await soon(fetch(`http://localhost:${port}${path}`)));
    expect(failures).toHaveLength(2);
  });

  it("ends its span with the 500", async () => {
    onTestFinished(recordSpans());
    const app = track(make(REPLIES[0]![1]));
    await app.start();
    for (const path of ["/api/s/go", "/go"]) {
      spanStore.clear();
      const response = await soon(get(app, path));
      await expectError(response);
      const span = spanStore.spans().find(({ name }) => name === `GET ${path}`);
      expect(Object.values(span!.attributes)).toContain(500);
    }
  });

  it("keeps the answer that a pre-response handler gives in place of a response", async () => {
    const app = track(
      make(() =>
        before(() => Effect.die(HttpServerResponse.empty({ status: 418 }))),
      ),
    );
    for (const path of ["/api/s/go", "/api/s/go", "/go"])
      expect((await soon(get(app, path))).status).toBe(418);
    const refused = track(
      make(() =>
        Effect.as(
          HttpEffect.appendPreResponseHandler((request) =>
            Effect.fail(
              new HttpServerError.HttpServerError({
                reason: new HttpServerError.RequestParseError({ request }),
              }),
            ),
          ),
          "x",
        ),
      ),
    );
    for (const path of ["/api/s/go", "/api/s/go", "/go"])
      expect((await soon(get(refused, path))).status).toBe(400);
  });
});

describe("a pre-response handler that answers itself", () => {
  const own = (
    init: HttpServerResponse.Options.WithContent = {},
    response = HttpServerResponse.empty({ status: 418, ...init }),
  ) => before(() => Effect.die(response));

  it.each([
    [404, () => before(() => Effect.fail(new Cause.NoSuchElementError()))],
    [
      400,
      () =>
        before(() => Schema.decodeUnknownEffect(Schema.Number)("x") as never),
    ],
  ] as [number, Reply][])("gets the %d of its error", async (status, reply) => {
    const app = track(make(reply));
    for (const path of ["/api/s/go", "/api/s/go", "/go"])
      expect((await soon(get(app, path))).status).toBe(status);
    expect(logged).not.toHaveBeenCalled();
  });

  class Busy {
    constructor(readonly answer: Effect.Effect<any>) {}
    [HttpServerRespondable.symbol]() {
      return this.answer;
    }
  }

  it("gets the 503 that its error says", async () => {
    const busy = new Busy(
      Effect.succeed(
        HttpServerResponse.empty({
          status: 503,
          headers: { "retry-after": "5" },
        }),
      ),
    );
    const app = track(make(() => before(() => Effect.fail(busy))));
    for (const path of ["/api/s/go", "/api/s/go", "/go"]) {
      const response = await soon(get(app, path));
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
    }
  });

  it("gets the logged 500 when its error cannot say it", async () => {
    const throwing = {
      [HttpServerRespondable.symbol]() {
        throw new Error("boom");
      },
    };
    for (const busy of [new Busy(Effect.die(new Error("boom"))), throwing]) {
      const app = track(make(() => before(() => Effect.fail(busy))));
      for (const path of ["/api/s/go", "/api/s/go", "/go"])
        await expectError(await soon(get(app, path)));
    }
  });

  it("is logged as a request, and is no error of the span", async () => {
    onTestFinished(recordSpans());
    const lines = spyOn(console, "log").mockImplementation(() => {});
    onTestFinished(() => lines.mockRestore());
    const app = track(make(() => own(), { requestLogging: true }));
    await app.start();
    for (const path of ["/api/s/go", "/go"]) {
      spanStore.clear();
      lines.mockClear();
      expect((await soon(get(app, path))).status).toBe(418);
      expect(Bun.inspect(lines.mock.calls)).toContain(`GET ${path} → 418`);
      const span = spanStore
        .spans()
        .find(({ name }) => name === `GET ${path}`)!;
      expect(span.status).not.toBe("error");
    }
    expect(logged).not.toHaveBeenCalled();
  });

  it("gets the logged 500 for one that cannot be sent", async () => {
    const read = new Response("x");
    await read.text();
    const replies: Reply[] = [
      () => own({ headers: { "x-n": "secret\u20ac" } }),
      () => before(() => Effect.succeed(HttpServerResponse.raw(read))),
      () => own({}, HttpServerResponse.raw(read)),
    ];
    for (const reply of replies) {
      const app = track(make(reply));
      for (const path of ["/api/s/go", "/api/s/go", "/go"]) {
        logged.mockClear();
        await expectError(await soon(get(app, path)));
        expect(logged).toHaveBeenCalledTimes(1);
        expect(Bun.inspect(logged.mock.calls)).not.toContain("secret");
      }
    }
  });
});

describe("a pre-response handler and the body it was given", () => {
  const waiting = (cancelled: () => void) =>
    Effect.sync(() => new Response(new ReadableStream({ cancel: cancelled })));
  const over =
    (handler: Parameters<typeof before>[0], cancelled: () => void): Reply =>
    () =>
      Effect.andThen(before(handler), waiting(cancelled));

  it("ends the body when it fails or answers without it", async () => {
    let cancelled = 0;
    for (const handler of [
      () => Effect.die(new Error("boom")),
      () => Effect.succeed(HttpServerResponse.text("other")),
    ]) {
      const app = track(make(over(handler, () => void cancelled++)));
      for (const path of ["/api/s/go", "/api/s/go", "/go"])
        await (await soon(get(app, path))).text();
    }
    expect(cancelled).toBe(6);
  });

  it("ends the body when the client leaves meanwhile", async () => {
    for (const path of ["/api/s/go", "/go"]) {
      const client = new AbortController();
      const ended = Promise.withResolvers<true>();
      const app = track(
        make(
          over(
            (response) =>
              Effect.sync(() => client.abort()).pipe(
                Effect.andThen(Effect.sleep(5)),
                Effect.as(response),
              ),
            () => ended.resolve(true),
          ),
        ),
      );
      await app.start();
      void app
        .fetch(new Request(`http://x${path}`, { signal: client.signal }))
        .catch(() => {});
      expect(await ended.promise).toBe(true);
    }
  });
});

describe("a middleware of a plugin", () => {
  const app = (
    middleware: (set: {
      headers: Record<string, string>;
    }) => Response | undefined | Promise<Response>,
    options: Partial<Brick.AppOptions> = {},
  ) =>
    track(
      make(() => Effect.succeed("x"), {
        plugins: [
          Brick.Plugin({
            name: "@acme/head",
            app: ({ middleware: add }) =>
              add(({ set }) => Effect.promise(async () => middleware(set))),
          })(),
        ],
        ...options,
      }),
    );

  it.each([
    ["x-name", "\u20ac"],
    ["x name", "a"],
    ["", "a"],
  ])("gets the logged 500 for the header %p: %p", async (name, value) => {
    const failures: unknown[] = [];
    const server = app(
      ({ headers }) => {
        headers[name] = value;
        return undefined;
      },
      {
        cors: "https://web.test",
        onError: ({ error }) => Effect.sync(() => void failures.push(error)),
      },
    );
    const response = await soon(
      get(server, "/go", { origin: "https://web.test" }),
    );
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://web.test",
    );
    await expectError(response);
    expect(failures).toHaveLength(1);
  });

  it("is told of once, with its first cause, and keeps its other headers", async () => {
    const cause = new Error("real cause");
    const failures: unknown[] = [];
    const reports: unknown[] = [];
    const options = {
      layer: Brick.reportFailures(({ error, where }) => {
        reports.push([error.message, where?.place, typeof where?.requestId]);
      }),
      onError: ({ error }: { error: unknown }) =>
        Effect.sync(() => void failures.push(error)),
    } as Partial<Brick.AppOptions>;
    const bad = (headers: Record<string, string>) => {
      headers["x-name"] = "\u20ac";
      headers["x-good"] = "1";
    };
    const thrown = app(({ headers }) => {
      bad(headers);
      throw cause;
    }, options);
    const answered = app(({ headers }) => {
      bad(headers);
      return { ok: true } as never;
    }, options);
    for (const server of [thrown, answered]) {
      logged.mockClear();
      const response = await soon(get(server, "/go"));
      expect(response.headers.get("x-good")).toBe("1");
      await expectError(response);
      expect(logged).toHaveBeenCalledTimes(1);
    }
    const message = 'Brick: the response header "x-name" cannot be sent';
    expect(failures).toEqual([cause, new Error(message)]);
    expect(reports).toEqual([
      ["real cause", "plugin", "string"],
      [message, "plugin", "string"],
    ]);
  });

  it("gets the logged 500 with ids for a status that no response can have", async () => {
    const server = app((set) => {
      (set as { status?: number }).status = 999;
      return {} as never;
    });
    await expectError(await soon(get(server, "/go")));
  });

  it("leaves the failure of the route to onError", async () => {
    const failures: unknown[] = [];
    const error = new Error("boom");
    const server = track(
      make(() => Effect.die(error), {
        plugins: [
          Brick.Plugin({
            name: "@acme/head",
            app: ({ middleware }) =>
              middleware(({ set }) =>
                Effect.sync(() => void (set.headers["x-name"] = "\u20ac")),
              ),
          })(),
        ],
        onError: (context) =>
          Effect.sync(() => void failures.push(context.error)),
      }),
    );
    await expectError(await soon(get(server, "/go")));
    expect(failures).toEqual([error]);
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("gets the logged 500 when its function throws at once", async () => {
    const server = track(
      make(() => Effect.succeed("x"), {
        plugins: [
          Brick.Plugin({
            name: "@acme/throws",
            app: ({ middleware }) =>
              middleware(() => {
                throw new Error("boom");
              }),
          })(),
        ],
      }),
    );
    await expectError(await soon(get(server, "/go")));
  });

  it("keeps the trace of a route whose answer it stops", async () => {
    onTestFinished(recordSpans());
    const server = app(({ headers }) => {
      headers["x-name"] = "\u20ac";
      return undefined;
    });
    const response = await soon(get(server, "/go"));
    expect(response.headers.get("traceparent")).toContain(
      response.headers.get("x-trace-id")!,
    );
    await expectError(response);
  });

  it("does not replace a header that the response has", async () => {
    const server = app(({ headers }) => {
      headers["content-type"] = "\u20ac";
      return undefined;
    });
    const response = await soon(get(server, "/go"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
  });

  it("gets the logged 500 for a response whose body was read, and each hook runs once", async () => {
    const ran: string[] = [];
    const server = app(
      async () => {
        const response = new Response("x");
        await response.text();
        return response;
      },
      {
        onError: () => Effect.sync(() => void ran.push("onError")),
        onResponse: ({ headers, status }) =>
          Effect.sync(() => {
            ran.push(`onResponse ${status}`);
            headers.set("x-a", "b");
          }),
      },
    );
    const response = await soon(get(server, "/go"));
    expect(response.headers.get("x-a")).toBe("b");
    await expectError(response);
    expect(ran).toEqual(["onError", "onResponse 500"]);
    expect(logged).toHaveBeenCalledTimes(1);
  });
});

describe("onError and onResponse", () => {
  const read = ({ response }: { response: Response }) =>
    Effect.asVoid(Effect.promise(() => response.text()));

  it.each([
    ["alone", {}],
    ["with cors", { cors: "https://web.test" }],
    ["with onResponse", { onResponse: () => Effect.void }],
  ])("may read the response, and is asked once, %s", async (_, options) => {
    let asked = 0;
    const app = track(
      make(() => Effect.die(new Error("boom")), {
        ...options,
        onError: (context) => {
          asked++;
          return read(context);
        },
      } as Partial<Brick.AppOptions>),
    );
    const { port } = app.listen(0);
    for (const path of ["/api/s/go", "/go"])
      await expectError(
        await soon(
          fetch(`http://localhost:${port}${path}`, {
            headers: { origin: "https://web.test" },
          }),
        ),
      );
    expect(asked).toBe(2);
    expect(logged).toHaveBeenCalledTimes(2);
  });

  it("sends the headers that onError sets on the response", async () => {
    const hooks = [
      ({ response }: { response: Response }) =>
        Effect.sync(() => response.headers.set("retry-after", "9")),
      ({ response }: { response: Response }) =>
        Effect.promise(async () => {
          await response.text();
          response.headers.set("retry-after", "9");
        }),
    ];
    for (const hook of hooks) {
      const app = track(
        make(() => Effect.die(new Error("boom")), {
          onError: (context) => Effect.asVoid(hook(context)),
        }),
      );
      const response = await soon(get(app, "/go"));
      expect(response.headers.get("retry-after")).toBe("9");
      await expectError(response);
    }
  });

  it.each([204, 304])(
    "sends no body with the %d of a middleware's error",
    async (status) => {
      const app = track(
        make(() => Effect.succeed("x"), {
          plugins: [
            Brick.Plugin({
              name: "@acme/empty",
              app: ({ middleware }) =>
                middleware(
                  () =>
                    Effect.fail(
                      new Brick.BrickError({ code: "X", message: "x", status }),
                    ) as never,
                ),
            })(),
          ],
        } as Partial<Brick.AppOptions>),
      );
      const response = await soon(get(app, "/go"));
      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
      expect(response.headers.get("x-request-id")).toBeTruthy();
    },
  );

  it("logs what crashed beside a failure too", async () => {
    const failure = new Brick.BrickError({
      code: "X",
      message: "route",
      status: 500,
    });
    const cause = Cause.combine(
      Cause.fail(failure),
      Cause.die(new Error("cleanup")),
    );
    const app = track(make(() => Effect.failCause(cause) as never));
    expect((await soon(get(app, "/go"))).status).toBe(500);
    const lines = Bun.inspect(logged.mock.calls);
    expect(lines).toContain("route");
    expect(lines).toContain("cleanup");
  });

  it("tells onError of the first failure of a request", async () => {
    const failures: unknown[] = [];
    const first = new Error("route");
    const app = track(
      make(
        () =>
          Effect.andThen(
            before(() => Effect.die(new Error("handler"))),
            Effect.die(first),
          ),
        {
          onError: ({ error }) => Effect.sync(() => void failures.push(error)),
        },
      ),
    );
    for (const path of ["/api/s/go", "/api/s/go", "/go"])
      await expectError(await soon(get(app, path)));
    expect(failures).toEqual([first, first, first]);
  });

  it("says in one line why the error JSON cannot be sent", async () => {
    const app = track(
      make(
        () =>
          Effect.fail(
            new Brick.BrickError({
              code: "BIG",
              message: "too big",
              status: 500,
              details: { n: 1n },
            }),
          ) as never,
      ),
    );
    await expectError(await soon(get(app, "/go")));
    expect(logged).toHaveBeenCalledTimes(1);
    const line = logged.mock.calls[0]!.join(" ");
    expect(line).toContain("BigInt");
    expect(line).toContain("too big");
  });

  it("answers the 500 when the cors function throws", async () => {
    const failures: unknown[] = [];
    const error = new Error("no origins");
    const app = track(
      make(() => Effect.succeed("x"), {
        cors: () => {
          throw error;
        },
        onError: (context) =>
          Effect.sync(() => void failures.push(context.error)),
      }),
    );
    const response = await soon(get(app, "/go", { origin: "https://a.test" }));
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
    await expectError(response);
    expect(failures).toEqual([error]);
  });
});

describe("an app in a host", () => {
  const web = async (app: Brick.App) => {
    const scope = Effect.runSync(Scope.make());
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
    const context = await Effect.runPromise(
      Layer.build(
        Brick.layer(app as never).pipe(
          Layer.provideMerge(HttpRouter.layer),
          Layer.provide(HttpServer.layerServices),
        ) as Layer.Layer<HttpRouter.HttpRouter>,
      ).pipe(Scope.provide(scope)),
    );
    const handle = HttpEffect.toWebHandler(
      Context.get(context, HttpRouter.HttpRouter).asHttpEffect() as never,
    );
    return (path: string, headers = {}) =>
      handle(new Request(`http://host${path}`, { headers }));
  };
  const bun =
    (disableLogger: boolean) =>
    async (
      app: Brick.App,
      extra: Layer.Layer<any, any, any> = Layer.empty as Layer.Layer<any>,
    ) => {
      const scope = Effect.runSync(Scope.make());
      onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
      const context = await Effect.runPromise(
        Layer.build(
          HttpRouter.serve(
            Layer.merge(
              Brick.layer(app as never),
              extra,
            ) as unknown as Layer.Layer<never>,
            { disableLogger, disableListenLog: true },
          ).pipe(
            Layer.provideMerge(BunHttpServer.layer({ port: 0 })),
          ) as unknown as Layer.Layer<HttpServer.HttpServer>,
        ).pipe(Scope.provide(scope)),
      );
      const { address } = Context.get(context, HttpServer.HttpServer);
      if (!("port" in address)) throw new Error("no port");
      return (path: string, headers = {}) =>
        fetch(`http://localhost:${address.port}${path}`, { headers });
    };

  const HOSTS: [string, (app: Brick.App) => Promise<Send>][] = [
    ["a web handler", web],
    ["a Bun server", bun(true)],
    ["a Bun server that logs", bun(false)],
  ];
  type Send = (path: string, headers?: object) => Promise<Response>;

  for (const [host, serve] of HOSTS) {
    for (const [name, reply] of [
      ...REPLIES,
      [
        "a pre-response handler that dies",
        () => before(() => Effect.die(new Error("boom"))),
      ] as [string, Reply],
    ])
      it(`is the logged 500 for ${name} in ${host}`, async () => {
        const send = await serve(make(reply));
        for (const path of ["/api/s/go", "/go"]) {
          logged.mockClear();
          await expectError(await soon(send(path)));
          expect(logged).toHaveBeenCalledTimes(1);
        }
      });

    it.each(["onResponse", "a middleware"])(
      `is the 500 with CORS, told to onError once, for a cookie of %s in ${host}`,
      async (from) => {
        const failures: unknown[] = [];
        const places: unknown[] = [];
        let responses = 0;
        const send = await serve(
          make(() => Effect.succeed("x"), {
            cors: "https://web.test",
            layer: Brick.reportFailures(({ where }) => {
              places.push(where?.place);
            }),
            plugins: [
              Brick.Plugin({
                name: "@acme/cookie",
                app: ({ middleware }) =>
                  middleware(({ set }) =>
                    Effect.sync(() => {
                      if (from === "a middleware")
                        set.headers["set-cookie"] = COOKIE;
                    }),
                  ),
              })(),
            ],
            onError: ({ error }) =>
              Effect.sync(() => void failures.push(error)),
            onResponse: ({ headers }) =>
              Effect.sync(() => {
                responses++;
                if (from === "onResponse") headers.append("set-cookie", COOKIE);
              }),
          } as Partial<Brick.AppOptions>),
        );
        const response = await soon(
          send("/go", { origin: "https://web.test" }),
        );
        expect(response.headers.get("access-control-allow-origin")).toBe(
          "https://web.test",
        );
        await expectError(response);
        expect(failures).toHaveLength(1);
        expect(logged).toHaveBeenCalledTimes(1);
        expect(responses).toBe(1);
        expect(places).toEqual([from === "onResponse" ? "hook" : "plugin"]);
      },
    );
  }

  it("runs the pre-response handlers of a route after CORS and onResponse", async () => {
    const send = await bun(true)(
      make(
        () =>
          before((response) =>
            Effect.succeed(
              HttpServerResponse.setHeaders(response, {
                "cache-control": "no-store",
                "x-saw": response.headers["access-control-allow-origin"]!,
              }),
            ),
          ),
        {
          cors: "https://web.test",
          onResponse: ({ headers }) =>
            Effect.sync(() => headers.set("cache-control", "public")),
        },
      ),
    );
    for (const path of ["/api/s/go", "/go"]) {
      const { headers } = await soon(
        send(path, { origin: "https://web.test" }),
      );
      expect(headers.get("cache-control")).toBe("no-store");
      expect(headers.get("x-saw")).toBe("https://web.test");
    }
  });

  it("sends the part of a file that a pre-response handler answers", async () => {
    const file = `${tmpdir()}/brick-part-${crypto.randomUUID()}`;
    await Bun.write(file, "0123456789");
    onTestFinished(() => rmSync(file));
    const send = await bun(true)(
      make(() =>
        before(() =>
          Effect.sync(() =>
            HttpServerResponse.raw(new Response(Bun.file(file).slice(2, 5))),
          ),
        ),
      ),
    );
    const response = await soon(send("/go"));
    expect(response.status).toBe(206);
    expect(await response.text()).toBe("234");
  });

  it("answers the 500 with CORS, and asks onError once, when a pre-response handler of the call fails", async () => {
    const appended = () =>
      HttpEffect.appendPreResponseHandler(() => Effect.die(new Error("boom")));
    const middleware = Brick.Plugin({
      name: "@acme/late",
      app: ({ middleware: add }) =>
        add(() => Effect.as(appended(), new Response("mw")) as never),
    });
    for (const [reply, options] of [
      [() => Effect.andThen(appended(), Effect.succeed("x")), {}],
      [() => Effect.succeed("x"), { plugins: [middleware()] }],
      [() => Effect.succeed("x"), { onResponse: appended }],
    ] as [Reply, Partial<Brick.AppOptions>][]) {
      const failures: unknown[] = [];
      const send = await bun(true)(
        make(reply, {
          cors: "https://web.test",
          onError: ({ error }) => Effect.sync(() => void failures.push(error)),
          ...options,
        }),
      );
      logged.mockClear();
      const response = await soon(send("/go", { origin: "https://web.test" }));
      expect(response.headers.get("access-control-allow-origin")).toBe(
        "https://web.test",
      );
      await expectError(response);
      expect(failures).toEqual([new Error("boom")]);
      expect(logged).toHaveBeenCalledTimes(1);
    }
  });

  it("asks onError once when the route and onResponse fail", async () => {
    const failures: unknown[] = [];
    const error = new Error("boom");
    const send = await web(
      make(() => Effect.die(error), {
        onError: (context) =>
          Effect.sync(() => void failures.push(context.error)),
        onResponse: ({ headers }) =>
          Effect.sync(() => headers.append("set-cookie", COOKIE)),
      }),
    );
    await expectError(await soon(send("/go")));
    expect(failures).toEqual([error]);
  });

  it("sends the 500 without the cookies of onError that nothing can send", async () => {
    for (const read of [false, true]) {
      logged.mockClear();
      const send = await web(
        make(() => Effect.die(new Error("boom")), {
          onError: ({ response }) =>
            Effect.promise(async () => {
              if (read) await response.text();
              response.headers.append("set-cookie", COOKIE);
            }),
        }),
      );
      const response = await soon(send("/go"));
      expect(response.headers.has("set-cookie")).toBe(false);
      await expectError(response);
      // The failure, and the hook's.
      expect(logged).toHaveBeenCalledTimes(2);
    }
  });

  it("keeps the headers of a middleware on the 500 of a pre-response handler", async () => {
    const send = await web(
      make(() => before(() => Effect.die(new Error("boom"))), {
        plugins: [
          Brick.Plugin({
            name: "@acme/header",
            app: ({ middleware }) =>
              middleware(({ set }) =>
                Effect.sync(() => {
                  set.headers["x-frame-options"] = "DENY";
                }),
              ),
          })(),
        ],
      } as Partial<Brick.AppOptions>),
    );
    const response = await soon(send("/go"));
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    await expectError(response);
  });

  it("ends the body of the route when its pre-response handler fails", async () => {
    for (const [, serve] of HOSTS) {
      const ended = Promise.withResolvers<Response>();
      const send = await serve(
        make(() =>
          Effect.andThen(
            before(() => Effect.die(new Error("boom"))),
            Effect.sync(
              () =>
                new Response(
                  new ReadableStream({
                    cancel: () => ended.resolve(new Response()),
                  }),
                ),
            ),
          ),
        ),
      );
      logged.mockClear();
      await expectError(await soon(send("/go")));
      await soon(ended.promise);
    }
  });

  it("keeps the pre-response handlers of the host", async () => {
    const send = await bun(true)(
      make(() =>
        before((response) =>
          Effect.succeed(HttpServerResponse.setHeader(response, "x-app", "1")),
        ),
      ),
      HttpRouter.middleware(
        (route) =>
          HttpEffect.withPreResponseHandler(route, (_, response) =>
            Effect.succeed(
              HttpServerResponse.setHeader(response, "x-host", "1"),
            ),
          ),
        { global: true },
      ) as Layer.Layer<any, never, any>,
    );
    const { headers } = await soon(send("/go"));
    expect([headers.get("x-host"), headers.get("x-app")]).toEqual(["1", "1"]);
  });
});
