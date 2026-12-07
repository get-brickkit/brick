import { describe, expect, it, spyOn } from "bun:test";
import { inspect } from "node:util";
import { createBrickClient } from "../src/client";
import { Context, Effect, Schema } from "effect";
import {
  Forbidden,
  UploadedFile,
  Unauthorized,
  brick,
  createMcpHandler,
  createMcpRegistry,
  defineService,
  hmacSignature,
  middleware,
  Sensitive,
  resetGlobalRegistry as resetEffectRegistry,
} from "../src";
import { recorded, recordedResponse } from "./recorded";
import { ActionExecutionError, ValidationError } from "./classic-errors";
import { effectTestApp, postJson, track } from "./helpers";
import {
  APP,
  EVIL,
  LIMIT,
  SECRET,
  answerOfFetch,
  answeredAndLogged,
  askBody,
  askForm,
  askNotJson,
  askProbe,
  askStrict,
  bodies,
  errorKinds,
  fetchCalls,
  generatedFrom,
  headersOf,
  hookOptions,
  hookRequest,
  hookRequests,
  httpOptions,
  limitAnswer,
  limitRequest,
  observeRawSockets,
  observeSocketFailure,
  postAction,
  reportLine,
  seenError,
  seenHttp,
  socketFailureOptions,
  socketOptions,
  undefinedPost,
  undefinedValues,
} from "./wire-shared";

class Shipped extends Schema.TaggedError<Shipped>()(
  "Shipped",
  { message: Schema.String, details: Schema.optional(Schema.Unknown) },
  { httpApiStatus: 409 },
) {}
class Down extends Schema.TaggedError<Down>()(
  "Down",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}

const ErrorShape = { name: expect.any(String), code: expect.any(String) };

class Caller extends Context.Service<Caller, { id: string; role: string }>()(
  "test/Caller",
) {}
/** The caller named by `authorization`, with the role of `x-role`; none is refused. */
const SignedIn = middleware({
  provides: Caller,
  error: Unauthorized,
  resolve: ({ request }) => {
    const id = request.headers.get("authorization");
    return id
      ? Effect.succeed({ id, role: request.headers.get("x-role") ?? "member" })
      : Effect.fail(new Unauthorized({ message: "Sign in" }));
  },
});

function app() {
  // Only `secret` needs a caller; the rest are public, as they were when nothing refused an anonymous one.
  const service = defineService("orders", { middleware: [SignedIn] });
  service.action({
    name: "ship",
    public: true,
    input: Schema.Struct({
      id: Schema.String,
      express: Schema.optional(Schema.Boolean),
    }),
    output: Schema.Struct({ tracking: Schema.String }),
    errors: [Shipped],
    execute: ({ input }) =>
      input.id === "o1"
        ? Effect.fail(
            new Shipped({
              message: "Already shipped",
              details: { id: input.id },
            }),
          )
        : Effect.succeed({ tracking: `trk_${input.id}` }),
  });
  service.action({
    name: "list",
    public: true,
    method: "GET",
    input: Schema.Struct({
      limit: Schema.Number,
      tags: Schema.Array(Schema.String),
    }),
    output: Schema.Array(Schema.String),
    execute: ({ input }) => Effect.succeed(input.tags.slice(0, input.limit)),
  });
  service.action({
    name: "secret",
    execute: () => Effect.succeed("classified"),
  });
  service.action({
    name: "boom",
    public: true,
    execute: () => Effect.die(new Error("private")),
  });
  service.action({
    name: "item",
    public: true,
    method: "GET",
    path: "/items/:id",
    input: Schema.Struct({ id: Schema.String, verbose: Schema.Boolean }),
    execute: ({ input }) => Effect.succeed(input),
  });
  const instance = track(brick({ services: [service], requestLogging: false }));
  const client = createBrickClient<any>({
    baseUrl: "http://localhost",
    fetch: instance.fetch as typeof fetch,
    contract: {
      orders: {
        list: {
          kind: "action",
          name: "list",
          serviceName: "orders",
          config: { path: "/api/orders/list", method: "GET" },
        },
        item: {
          kind: "action",
          name: "item",
          serviceName: "orders",
          config: { path: "/api/orders/items/:id", method: "GET" },
        },
      },
    },
  });
  return { instance, client };
}

it("answers core's typed client: success bodies", async () => {
  const { client } = app();
  expect(await client.orders.ship({ id: "o2" })).toEqual({
    tracking: "trk_o2",
  });
  expect(await client.orders.list({ limit: 2, tags: ["a", "b", "c"] })).toEqual(
    ["a", "b"],
  );
  expect(await client.orders.item({ id: "x y", verbose: true })).toEqual({
    id: "x y",
    verbose: true,
  });
  expect(
    await client.orders.secret(undefined, {
      headers: { authorization: "Bearer t" },
    }),
  ).toBe("classified");
});

it("answers core's typed client: declared, validation, auth and unexpected errors", async () => {
  const { client } = app();
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(
      await client.orders.ship({ id: "o1" }).catch((error: unknown) => error),
    ).toMatchObject({
      ...ErrorShape,
      name: "ActionExecutionError",
      code: "SHIPPED",
      status: 409,
      message: "Already shipped",
      details: { id: "o1" },
    });
    const invalid: any = await client.orders
      .ship({ id: 1 })
      .catch((error: unknown) => error);
    expect(invalid).toMatchObject({
      name: "ValidationError",
      code: "VALIDATION_FAILED",
      status: 400,
    });
    expect(invalid.errors).toEqual([
      { path: "/id", message: expect.any(String) },
    ]);
    expect(
      await client.orders.secret().catch((error: unknown) => error),
    ).toMatchObject({
      code: "UNAUTHORIZED",
      status: 401,
    });
    const unexpected: any = await client.orders
      .boom()
      .catch((error: unknown) => error);
    expect(unexpected).toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      status: 500,
    });
    expect(JSON.stringify(unexpected)).not.toContain("private");
  } finally {
    log.mockRestore();
  }
});

it("answers a declared error with fields and a brickCode in the JSON 0.16's declared error had", async () => {
  resetEffectRegistry();
  class OutOfStock extends Schema.TaggedError<OutOfStock>()(
    "OutOfStock",
    { message: Schema.String, sku: Schema.String, left: Schema.Number },
    { httpApiStatus: 422, brickCode: "SOLD_OUT" },
  ) {}
  const service = defineService("stock");
  service.action({
    name: "take",
    errors: [OutOfStock],
    execute: () =>
      Effect.fail(new OutOfStock({ message: "None left", sku: "a", left: 0 })),
  });
  const response = await postJson(
    track(brick({ services: [service], requestLogging: false })),
    "/api/stock/take",
    {},
    { "x-request-id": "r1" },
  );
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({
    name: "ActionExecutionError",
    code: "SOLD_OUT",
    message: "None left",
    status: 422,
    details: { sku: "a", left: 0 },
    requestId: "r1",
  });
});

it("echoes the trace and request ids the client sends", async () => {
  const { instance } = app();
  const response = await instance.fetch(
    new Request("http://localhost/api/orders/list?limit=1&tags=a", {
      headers: { "x-trace-id": "tr_client", "x-request-id": "req_client" },
    }),
  );
  expect([
    response.headers.get("x-trace-id"),
    response.headers.get("x-request-id"),
  ]).toEqual(["tr_client", "req_client"]);
});

// The same HTTP surface as core 0.16 answered, recorded in `fixtures/wire`: what a browser or the typed client sees must not differ.
describe("HTTP surface, against core", () => {
  function build() {
    resetEffectRegistry();
    const files = defineService("files");
    files.action({
      name: "upload",
      input: Schema.Struct({
        file: UploadedFile({ maxSize: 16 }),
        copies: Schema.Number,
      }),
      output: Schema.Struct({ text: Schema.String }),
      execute: ({ input }) =>
        Effect.map(
          Effect.promise(() => input.file.text()),
          (text) => ({ text: `${input.file.name}:${text}x${input.copies}` }),
        ),
    });
    return track(
      brick({
        ...httpOptions,
        services: [files],
        endpoints: [
          {
            method: "GET",
            path: "/p/:slug",
            handler: ({ params, set }) =>
              Effect.sync(() => {
                set.headers["content-type"] = "text/html; charset=utf-8";
                set.status = params.slug === "hello" ? 200 : 404;
                return `<h1>${params.slug}</h1>`;
              }),
          },
        ],
      }),
    );
  }

  const same = async (request: () => Request) => {
    const effect = build();
    expect(await seenHttp(await effect.handle(request()))).toEqual(
      await seenHttp(await recordedResponse("wire/http", request())),
    );
  };

  it("answers CORS the same: allowed and refused origins, and the preflight", async () => {
    for (const origin of [APP, EVIL]) {
      await same(
        () => new Request("http://localhost/p/hello", { headers: { origin } }),
      );
      await same(
        () =>
          new Request("http://localhost/api/files/upload", {
            method: "OPTIONS",
            headers: {
              origin,
              "access-control-request-method": "POST",
              "access-control-request-headers": "content-type",
            },
          }),
      );
    }
    // An error response carries them too.
    await same(
      () => new Request("http://localhost/nope", { headers: { origin: APP } }),
    );
  });

  it("answers an unknown route with Elysia's problem+json 404, the same body and type", async () => {
    for (const [method, path] of [
      ["GET", "/nope"],
      ["POST", "/api/nope"],
      ["GET", "/api/files/upload"],
      ["DELETE", "/api/files/upload"],
      ["POST", "/api/files/upload/extra"],
    ] as const)
      await same(() => new Request(`http://localhost${path}`, { method }));
    const effect = build();
    const response = await effect.handle(new Request("http://localhost/nope"));
    expect(response.headers.get("content-type")).toStartWith(
      "application/problem+json",
    );
    expect(await response.json()).toEqual({
      type: "not-found",
      code: "not-found",
      status: 404,
      title: "Not Found",
    });
  });

  it("serves the same docs pages at the same configured paths", async () => {
    for (const path of ["/api-docs", "/ui", "/reference"])
      await same(() => new Request(`http://localhost${path}`));
    const paths = async (response: Response) =>
      Object.keys(((await response.json()) as any).paths).sort();
    const spec = () => new Request("http://localhost/spec.json");
    expect(await paths(await build().handle(spec()))).toEqual(
      await paths(await recordedResponse("wire/http", spec())),
    );
  });

  it("serves a raw endpoint the same: page, status, and its place in the OpenAPI document", async () => {
    await same(() => new Request("http://localhost/p/hello"));
    await same(() => new Request("http://localhost/p/nope"));
    const spec = (await (
      await build().handle(new Request("http://localhost/spec.json"))
    ).json()) as any;
    expect(Object.keys(spec.paths)).toContain("/p/{slug}");
  });

  it("reads a multipart upload the same: success, a file over maxSize, a missing file, a body over the limit", async () => {
    const form = (file: File | undefined) => () => {
      const body = new FormData();
      if (file) body.append("file", file);
      body.append("copies", "2");
      return new Request("http://localhost/api/files/upload", {
        method: "POST",
        body,
      });
    };
    await same(form(new File(["hello"], "a.txt")));
    await same(form(new File(["x".repeat(17)], "big.txt")));
    await same(form(undefined));
    await same(
      () =>
        new Request("http://localhost/api/files/upload", {
          method: "POST",
          headers: {
            "content-type": "multipart/form-data; boundary=x",
            "content-length": String(2 * 1024 * 1024),
          },
          body: "never read",
        }),
    );
    // The issues name the same fields.
    const paths = async (response: Response) =>
      ((await response.json()) as any).errors.map(
        (issue: { path: string }) => issue.path,
      );
    const tooBig = form(new File(["x".repeat(17)], "big.txt"));
    expect(await paths(await build().handle(tooBig()))).toEqual(
      await paths(await recordedResponse("wire/http", tooBig())),
    );
  });
});

// What a refused call answers: the middleware's 401 and a guard's 403, as core 0.16 answered an `authorize` that refused.
describe("denied calls, against core", () => {
  function build() {
    resetEffectRegistry();
    const orders = defineService("orders", { middleware: [SignedIn] });
    orders.action({
      name: "secret",
      execute: () => Effect.succeed("classified"),
    });
    orders.action({
      name: "admin",
      guard: function* () {
        const caller = yield* Caller;
        if (caller.role !== "admin")
          return yield* new Forbidden({
            message: "Access denied for action 'admin'",
          });
      },
      execute: () => Effect.succeed("done"),
    });
    return track(brick({ services: [orders], requestLogging: false }));
  }

  const request =
    (action: string, headers: Record<string, string> = {}) =>
    () =>
      new Request(`http://localhost/api/orders/${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-trace-id": "tr_client",
          "x-request-id": "req_client",
          ...headers,
        },
        body: "{}",
      });
  const seen = async (response: Response) => ({
    status: response.status,
    ids: [
      response.headers.get("x-trace-id"),
      response.headers.get("x-request-id"),
    ],
    body: await response.text(),
  });
  const both = async (make: () => Request) => ({
    effect: await seen(await build().handle(make())),
    frozen: await seen(await recordedResponse("wire/denied", make())),
  });

  it("answers an unauthenticated call with the 401 JSON of core", async () => {
    const { effect, frozen } = await both(request("secret"));
    expect(effect.status).toBe(401);
    expect(effect.ids).toEqual(["tr_client", "req_client"]);
    // Core named the action in its message; the middleware cannot, so its message is the app's own.
    const { message: ours, ...body } = JSON.parse(effect.body);
    const { message: theirs, ...core } = JSON.parse(frozen.body);
    expect(ours).toBe("Sign in");
    expect(theirs).toBe("Access denied for action 'secret'");
    expect(effect).toMatchObject({ status: frozen.status, ids: frozen.ids });
    expect(body).toEqual(core);
    expect(body).toEqual({
      name: "ActionExecutionError",
      code: "UNAUTHORIZED",
      status: 401,
      requestId: "req_client",
    });
  });

  it("answers a guard's refusal with the 403 JSON of core, message included", async () => {
    const { effect, frozen } = await both(
      request("admin", { authorization: "u1" }),
    );
    expect(effect.status).toBe(403);
    expect(effect).toEqual(frozen);
    expect(JSON.parse(effect.body)).toEqual({
      name: "ActionExecutionError",
      code: "FORBIDDEN",
      message: "Access denied for action 'admin'",
      status: 403,
      requestId: "req_client",
    });
  });

  it("lets a caller the guard allows through, as core does", async () => {
    for (const [action, headers] of [
      ["secret", { authorization: "u1" }],
      ["admin", { authorization: "u1", "x-role": "admin" }],
    ] as const) {
      const { effect, frozen } = await both(request(action, headers));
      expect(effect.status).toBe(200);
      expect(effect).toEqual(frozen);
    }
  });
});

// A raw socket route as core 0.16 served it: what a telephony provider's client sees must not differ.
describe("raw sockets, against core", () => {
  function build() {
    resetEffectRegistry();
    class Token extends Context.Service<Token, { value: string }>()(
      "test/Token",
    ) {}
    const effect = defineService("calls", {
      middleware: [
        middleware({
          provides: Token,
          resolve: ({ request }) =>
            Effect.succeed({ value: request.headers.get("x-token") ?? "" }),
        }),
      ],
    });
    effect.rawSocket({
      name: "feed",
      maxConnections: 1,
      guard: function* () {
        const token = yield* Token;
        if (token.value !== "ok")
          return yield* new Forbidden({ message: "Bad token" });
      },
      message: ({ data, socket }) => Effect.asVoid(socket.send(`echo ${data}`)),
    });
    effect.rawSocket({
      name: "typed",
      schema: Schema.Struct({ n: Schema.Number }),
      message: ({ data, socket }) => Effect.asVoid(socket.send(`n ${data.n}`)),
    });
    effect.rawSocket({
      name: "small",
      maxPayloadBytes: 10,
      message: () => Effect.void,
    });
    effect.rawSocket({
      name: "gated",
      preAuth: {
        timeoutMs: 150,
        message: ({ data, socket }) =>
          data === "ok" ? socket.authenticate() : socket.close(1008),
      },
      message: ({ data, socket }) => Effect.asVoid(socket.send(`in ${data}`)),
    });
    return brick({ ...socketOptions, services: [effect] });
  }

  it("answers the same frames, close codes and statuses", async () => {
    const fromEffect = await observeRawSockets(build());
    expect(fromEffect).toEqual(await recorded("wire/raw-sockets"));
    expect(fromEffect).toMatchObject({
      noToken: 403,
      browser: 403,
      over: [503, "1"],
      invalid: 1007,
      binary: 1003,
      tooLarge: 1009,
      noAuth: 1008,
      badAuth: 1008,
      draining: [503, "1"],
      goingAway: 1001,
    });
  });

  it("keeps the route out of what clients are generated from, on both", async () => {
    const expected = await recorded("wire/raw-sockets-generated");
    expect(expected).toMatchObject({ sockets: [], leaks: [false, false] });
    const effect = build();
    expect(await generatedFrom(effect)).toEqual(expected);
    expect(effect.clientContract().sockets).toEqual([]);
  });
});

// What core answered for a value an action throws, `@brickkit/effect` answers the same, however the value reaches it.
describe("errors an action throws, against core", () => {
  const kinds = errorKinds({ ActionExecutionError, ValidationError });
  const forms = {
    sync: (make: () => unknown) =>
      Effect.sync(() => {
        throw make();
      }),
    promise: (make: () => unknown) =>
      Effect.promise(() => Promise.reject(make())),
    die: (make: () => unknown) => Effect.die(make()),
    fail: (make: () => unknown) => Effect.fail(make()),
  };

  const post = postAction;
  const seen = seenError;

  function build() {
    resetEffectRegistry();
    const effect = defineService("errs");
    for (const [kind, make] of Object.entries(kinds))
      for (const [form, run] of Object.entries(forms)) {
        effect.action({
          name: `${kind}-${form}`,
          execute: () => run(make) as unknown as Effect.Effect<never>,
        });
        // The sensitive stage wraps every failure of an action with a Sensitive field.
        effect.action({
          name: `${kind}-${form}-sensitive`,
          output: Schema.Struct({
            secret: Schema.optionalKey(Sensitive(Schema.String)),
          }),
          execute: () => run(make) as unknown as Effect.Effect<never>,
        });
      }
    return track(brick({ services: [effect], requestLogging: false }));
  }

  it("answers every kind of thrown value as core does: a throw, a rejection, Effect.die and Effect.fail", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const effect = build();
      for (const kind of Object.keys(kinds)) {
        const recorded = await recorded("wire/errors", kind);
        const expected = recorded.throw.answered;
        expect(recorded.reject.answered).toEqual(expected);
        for (const form of Object.keys(forms))
          expect([
            kind,
            form,
            await seen(await post(effect, `${kind}-${form}`)),
          ]).toEqual([kind, form, expected]);
      }
    } finally {
      log.mockRestore();
    }
  });

  it("logs a core error with status 500 or more once, with its cause, as core does, and nothing below 500", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const effect = build();
      const logged = async (name: string) => {
        log.mockClear();
        await post(effect, name);
        return log.mock.calls.map((args) =>
          args.map((arg) => inspect(arg)).join(" "),
        );
      };
      for (const kind of [
        "internal-with-cause",
        "upstream",
        "validation-500",
        "plain",
        "not-found",
        "validation",
      ]) {
        const expected = (await recorded("wire/errors", kind)).throw;
        for (const form of Object.keys(forms)) {
          const got = await logged(`${kind}-${form}`);
          expect([kind, form, got.length]).toEqual([
            kind,
            form,
            expected.lines,
          ]);
          expect([kind, form, got.join().includes("ROOT CAUSE")]).toEqual([
            kind,
            form,
            expected.rootCause,
          ]);
        }
      }
      const [line] = await logged("internal-with-cause-die");
      expect(line).toContain("Server action error");
      expect(line).toContain("ROOT CAUSE");
    } finally {
      log.mockRestore();
    }
  });

  // The sensitive stage rebuilds every failure it redacts; the answer and the log must stay core's.
  const sensitiveAsCore = async (names: string[]) => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const effect = build();
      for (const kind of names) {
        const { throw: expected } = await recorded("wire/errors", kind);
        for (const form of Object.keys(forms))
          expect([
            kind,
            form,
            await answeredAndLogged(effect, `${kind}-${form}-sensitive`, log),
          ]).toEqual([kind, form, expected]);
      }
    } finally {
      log.mockRestore();
    }
  };

  it("answers and logs a failure of an action with Sensitive fields as core does for one without", () =>
    sensitiveAsCore(
      Object.keys(kinds).filter((kind) => kind !== "internal-with-cause"),
    ));

  it("logs a core 5xx error of an action with Sensitive fields with its cause, as core does", () =>
    sensitiveAsCore(["internal-with-cause"]));

  it("redacts a Sensitive input from the message of a core error, as core does", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      resetEffectRegistry();
      const service = defineService("leak");
      const errors = {
        validation: (token: string) =>
          new ValidationError(`bad token ${token}`, [
            { path: "/token", message: "x" },
          ]),
        "validation-500": (token: string) =>
          new ValidationError(
            `bad token ${token}`,
            [{ path: "/token", message: "x" }],
            500,
          ),
        action: (token: string) =>
          new ActionExecutionError("BAD", `bad token ${token}`, 400),
      };
      for (const [name, make] of Object.entries(errors))
        service.action({
          name,
          input: Schema.Struct({ token: Sensitive(Schema.String) }),
          execute: ({ input }) => Effect.die(make(input.token)),
        });
      const effect = track(
        brick({ services: [service], requestLogging: false }),
      );
      for (const name of Object.keys(errors)) {
        const response = await effect.handle(
          new Request(`http://localhost/api/leak/${name}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: "hunter2-secret" }),
          }),
        );
        const body = (await response.json()) as any;
        expect([name, body.message]).toEqual([name, "bad token [REDACTED]"]);
      }
      expect(
        log.mock.calls
          .flat()
          .map((arg) => inspect(arg))
          .join(" "),
      ).not.toContain("hunter2-secret");
    } finally {
      log.mockRestore();
    }
  });

  it("keeps core's code, status, message and details, and hides everything core hides", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const effect = build();
      expect(await seen(await post(effect, "conflict-die"))).toEqual({
        status: 409,
        body: {
          name: "ActionExecutionError",
          code: "CLASH",
          message: "Clash",
          status: 409,
          details: { id: "a", n: [1, 2] },
        },
      });
      // A 5xx core error keeps its message; a library error with a status is a 500 with no message.
      expect(
        (await seen(await post(effect, "upstream-sync"))).body.message,
      ).toBe("Bad gateway: x");
      for (const kind of [
        "library-404",
        "library-500",
        "plain",
        "string",
        "lookalike",
        "code-only",
      ]) {
        const answered = await seen(await post(effect, `${kind}-sync`));
        expect([kind, answered.status]).toEqual([kind, 500]);
        expect(JSON.stringify(answered)).not.toMatch(
          /secret|private|Looks like|NOT_FOUND/,
        );
      }
    } finally {
      log.mockRestore();
    }
  });

  it("answers an MCP tool call the same", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      resetEffectRegistry();
      const effect = defineService("tools");
      for (const [kind, make] of Object.entries(kinds))
        for (const [form, run] of Object.entries(forms))
          effect.tool({
            name: `${kind}-${form}`,
            description: kind,
            input: Schema.Struct({}),
            execute: () => run(make) as unknown as Effect.Effect<never>,
          });
      const effectHandler = createMcpHandler({
        registry: createMcpRegistry({ services: [effect] }),
        serverInfo: { name: "t", version: "1" },
      });
      const call = (name: string) =>
        new Request("http://localhost/mcp", {
          method: "POST",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: {} },
          }),
        });
      for (const kind of Object.keys(kinds)) {
        const expected = await recorded("wire/errors-mcp", kind);
        for (const form of Object.keys(forms))
          expect([
            kind,
            form,
            await (
              (await Effect.runPromise(
                effectHandler(call(`${kind}-${form}`)) as any,
              )) as Response
            ).json(),
          ]).toEqual([kind, form, expected]);
      }
    } finally {
      log.mockRestore();
    }
  });
});

describe("socket handler failures, against core", () => {
  it("answers a declared 5xx core error with an error frame and logs the same lines as core", async () => {
    resetEffectRegistry();
    const down = () => new ActionExecutionError("DOWN", "Down", 503);
    const effect = defineService("chat");
    effect.socket({
      name: "live",
      input: { say: Schema.String },
      output: { message: Schema.String },
      allowMissingOrigin: true,
      errors: [Down],
      handlers: { say: () => Effect.die(down()) },
    });
    const fromCore = await recorded("wire/socket-failure");
    const fromEffect = await observeSocketFailure(
      track(brick({ ...socketFailureOptions, services: [effect] })),
    );
    expect(fromCore).toMatchObject({ code: "DOWN", status: 503, logged: 0 });
    expect(fromEffect).toEqual(fromCore);
  });
});

// A failed input check answers the same JSON as core 0.16 did, `errors` included: path and message of each item.
describe("validation failures, against core", () => {
  type Case = {
    name: string;
    effect: Schema.Codec<any, any>;
    input: unknown;
    method?: "GET";
    strict?: boolean;
  };
  const struct = Schema.Struct;
  const min = (n: number) => Schema.isMinLength(n);

  const cases: Case[] = [
    {
      name: "a missing key: the absent value, then its type",
      effect: struct({ a: Schema.String }),
      input: {},
    },
    {
      name: "a missing key in an array item",
      effect: struct({ a: Schema.Array(struct({ c: Schema.Number })) }),
      input: { a: [{ c: 1 }, {}] },
    },
    {
      name: "the wrong type",
      effect: struct({ a: Schema.String, b: Schema.Boolean }),
      input: { a: 1, b: "x" },
    },
    {
      name: "a number sent as a string",
      effect: struct({ a: Schema.Number, b: Schema.Int }),
      input: { a: "1", b: 1.5 },
    },
    {
      name: "an extra key on a strict object",
      effect: struct({ a: Schema.String }),
      input: { a: "x", b: 1 },
      strict: true,
    },
    {
      name: "absent keys, then extra keys, then the other failures",
      effect: struct({ a: Schema.String, b: Schema.Number, c: Schema.String }),
      input: { a: 1, x: 1 },
      strict: true,
    },
    {
      name: "an extra key at the root, beside nested objects that are fine",
      effect: struct({
        a: struct({ b: Schema.String }),
        l: Schema.Array(struct({ c: Schema.Number })),
      }),
      input: { a: { b: "x", extra: 1 }, l: [{ c: 1, extra: 1 }], z: 1 },
      strict: true,
    },
    {
      name: "an extra key at the root next to a nested failure",
      effect: struct({ a: struct({ b: Schema.String }) }),
      input: { a: { b: 1, extra: 1 }, z: 1 },
      strict: true,
    },
    {
      name: "string length",
      effect: struct({
        a: Schema.String.check(min(3)),
        b: Schema.String.check(Schema.isMaxLength(1)),
      }),
      input: { a: "x", b: "xx" },
    },
    {
      name: "a string pattern",
      effect: struct({ a: Schema.String.check(Schema.isPattern(/^a/)) }),
      input: { a: "x" },
    },
    {
      name: "number bounds",
      effect: struct({
        a: Schema.Number.check(Schema.isGreaterThanOrEqualTo(3)),
        b: Schema.Number.check(Schema.isLessThanOrEqualTo(3)),
        c: Schema.Number.check(Schema.isGreaterThan(3)),
        d: Schema.Number.check(Schema.isLessThan(3)),
        e: Schema.Number.check(Schema.isMultipleOf(5)),
      }),
      input: { a: 1, b: 5, c: 1, d: 5, e: 3 },
    },
    {
      name: "integer bounds",
      effect: struct({
        a: Schema.Int.check(Schema.isGreaterThanOrEqualTo(3)),
      }),
      input: { a: 1 },
    },
    {
      name: "a literal and a union of literals",
      effect: struct({
        a: Schema.Literal("x"),
        b: Schema.Literals(["x", "y"]),
      }),
      input: { a: "z", b: "z" },
    },
    {
      name: "a union and a nullable",
      effect: struct({
        a: Schema.Union([Schema.String, Schema.Number]),
        b: Schema.NullOr(Schema.String),
      }),
      input: { a: true, b: 1 },
    },
    {
      name: "array items, length and uniqueness",
      effect: struct({
        a: Schema.Array(Schema.String),
        b: Schema.Array(Schema.String).check(min(2)),
        c: Schema.Array(Schema.String).check(Schema.isMaxLength(1)),
        d: Schema.Array(Schema.String).check(Schema.isUnique()),
        e: Schema.Array(Schema.String),
      }),
      input: { a: ["x", 1], b: ["x"], c: ["x", "y"], d: ["x", "x"], e: "x" },
    },
    {
      name: "an optional field of the wrong type, and a nested object",
      effect: struct({
        a: Schema.optional(Schema.String),
        b: Schema.optional(struct({ c: Schema.Number })),
      }),
      input: { a: 1, b: { c: "x" } },
    },
    {
      name: "a union that nearly matched an object member",
      effect: struct({ a: Schema.NullOr(struct({ v: Schema.String })) }),
      input: { a: { v: 1 } },
    },
    {
      name: "a union that nearly matched an array member",
      effect: struct({ a: Schema.NullOr(Schema.Array(Schema.String)) }),
      input: { a: ["x", 1] },
    },
    {
      name: "a union of two objects that nearly matched one",
      effect: struct({
        a: Schema.Union([
          struct({ k: Schema.Literal("x"), v: Schema.String }),
          struct({ k: Schema.Literal("y"), v: Schema.String }),
        ]),
      }),
      input: { a: { k: "x", v: 1 } },
    },
    {
      name: "a union of three objects that nearly matched one",
      effect: struct({
        a: Schema.Union([
          struct({ k: Schema.Literal("x"), v: Schema.String }),
          struct({ k: Schema.Literal("y"), v: Schema.String }),
          struct({ k: Schema.Literal("z"), v: Schema.String }),
        ]),
      }),
      input: { a: { k: "x", v: 1 } },
    },
    {
      name: "a body that is not an object",
      effect: struct({ a: Schema.String }),
      input: [1],
    },
    {
      name: "a query that is missing, not a number, not a boolean and not a list of numbers",
      effect: struct({
        a: Schema.Number,
        b: Schema.Boolean,
        c: Schema.Array(Schema.Number),
        d: Schema.String,
      }),
      input: { a: "abc", b: "maybe", c: ["1", "x"] },
      method: "GET",
    },
    {
      name: "a decimal sent to an integer with a minimum",
      effect: struct({ a: Schema.Int.check(Schema.isGreaterThanOrEqualTo(3)) }),
      input: { a: 1.5 },
    },
    {
      name: "a decimal sent to an integer with a maximum",
      effect: struct({ a: Schema.Int.check(Schema.isLessThanOrEqualTo(1)) }),
      input: { a: 2.5 },
    },
    {
      name: "a decimal sent to an integer with a multipleOf",
      effect: struct({ a: Schema.Int.check(Schema.isMultipleOf(2)) }),
      input: { a: 1.5 },
    },
    {
      name: "an array too short whose items fail",
      effect: struct({
        a: Schema.Array(Schema.String).check(Schema.isMinLength(3)),
      }),
      input: { a: [1] },
    },
    {
      name: "an array too long whose items fail",
      effect: struct({
        a: Schema.Array(Schema.String).check(Schema.isMaxLength(1)),
      }),
      input: { a: [1, 2] },
    },
    {
      name: "record keys with a slash and a tilde",
      effect: struct({ a: Schema.Record(Schema.String, Schema.Number) }),
      input: { a: { "x/y": "s", "m~n": "s" } },
    },
    {
      name: "a body that is null",
      effect: struct({ a: Schema.String, b: Schema.Number }),
      input: null,
    },
    {
      name: "an array with a bad item and a duplicate",
      effect: struct({
        a: Schema.Array(Schema.String).check(
          Schema.isMinLength(4),
          Schema.isUnique(),
        ),
      }),
      input: { a: ["x", "x", 1] },
    },
    {
      name: "a tuple that is not an array",
      effect: struct({ a: Schema.Tuple([Schema.String, Schema.Number]) }),
      input: { a: "x" },
    },
    {
      name: "a tuple that is too long",
      effect: struct({ a: Schema.Tuple([Schema.String]) }),
      input: { a: ["x", 1] },
    },
    {
      name: "a tuple that is too short",
      effect: struct({ a: Schema.Tuple([Schema.String, Schema.Number]) }),
      input: { a: ["x"] },
    },
    {
      name: "array items under a filter that reads them",
      effect: struct({
        a: Schema.Array(Schema.String).check(
          Schema.makeFilter((items: ReadonlyArray<string>) =>
            items.every((item) => item.length > 0)
              ? undefined
              : "no empty items",
          ),
        ),
      }),
      input: { a: [null] },
    },
  ];

  /** One action asked the same thing: the answer 0.16 gave, as recorded, and the current one's. */
  async function ask({ name, effect, input, method, strict }: Case) {
    resetEffectRegistry();
    const service = defineService("probe");
    service.action({
      name: "go",
      method,
      // Core drops an extra key unless told to reject it; so does this probe.
      strict: strict ?? false,
      input: effect,
      execute: () => Effect.succeed("ok"),
    });
    const effectApp = await effectTestApp({ services: [service] });
    try {
      return [
        await recorded("wire/validation", name, input, method ?? null),
        await askProbe(effectApp.fetch, input, method),
      ] as const;
    } finally {
      await effectApp.cleanup();
    }
  }

  for (const item of cases)
    it(`words ${item.name} as core does`, async () => {
      const [core, effect] = await ask(item);
      expect(core.status).toBe(400);
      expect(core.body.errors.length).toBeGreaterThan(0);
      expect(effect).toEqual(core);
    });

  it("words the one thing core words wrongly: a format core has no checker for", async () => {
    const [core, effect] = await ask({
      name: "format",
      effect: struct({ a: Schema.String.check(Schema.isUUID()) }),
      input: { a: "x" },
    });
    // Core: `Unknown format 'uuid'`, which it answers for any value. Effect names the format it checks.
    expect(core.body.errors).toEqual([
      { path: "/a", message: "Unknown format 'uuid'" },
    ]);
    expect(effect.body.errors).toEqual([
      { path: "/a", message: "Expected string to match 'uuid' format" },
    ]);
    expect({ ...effect.body, errors: 0 }).toEqual({
      ...core.body,
      errors: 0,
    });
  });

  // Core hides an output failure's errors over HTTP (a bare 500), so they show in-process, on the thrown error.
  const outputCases: [string, Schema.Codec<any, any>, unknown][] = [
    [
      "a tuple of the wrong length",
      struct({ a: Schema.Tuple([Schema.String]) }),
      { a: ["x", 1] },
    ],
    [
      "array items of the wrong type under a length bound",
      struct({ a: Schema.Array(Schema.String).check(Schema.isMaxLength(1)) }),
      { a: [1, 2] },
    ],
  ];

  for (const [name, effect, value] of outputCases)
    it(`words ${name} in an output as core does`, async () => {
      resetEffectRegistry();
      const service = defineService("probe");
      const effectGo = service.action({
        name: "go",
        output: effect,
        execute: () => Effect.succeed(value),
      });
      const failure = await recorded("wire/validation-output", name, value);
      const flipped: any = await Effect.runPromise(Effect.flip(effectGo.run()));
      const words = ({ errors, status }: any) => ({
        status,
        errors: errors.map(({ path, message }: any) => ({ path, message })),
      });
      expect(failure.status).toBe(500);
      expect(words(flipped)).toEqual(failure);
    });

  it("keeps a message the schema sets itself", async () => {
    const service = defineService("probe");
    service.action({
      name: "go",
      input: struct({
        a: Schema.String.check(
          Schema.isMinLength(3, { message: "a is too short" }),
        ),
        b: Schema.String.annotate({ message: "b must be text" }),
      }),
      execute: () => Effect.succeed("ok"),
    });
    const app = await effectTestApp({ services: [service] });
    try {
      const response = await app.fetch("/api/probe/go", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ a: "x", b: 1 }),
      });
      expect((await response.json()).errors).toEqual([
        { path: "/a", message: "a is too short" },
        { path: "/b", message: "b must be text" },
      ]);
    } finally {
      await app.cleanup();
    }
  });

  it("reports a custom missing-key message once", async () => {
    const service = defineService("probe");
    service.action({
      name: "go",
      input: struct({
        a: Schema.String.pipe(
          Schema.annotateKey({ messageMissingKey: "a is required" }),
        ),
      }),
      execute: () => Effect.succeed("ok"),
    });
    const app = await effectTestApp({ services: [service] });
    try {
      const response = await app.fetch("/api/probe/go", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect((await response.json()).errors).toEqual([
        { path: "/a", message: "a is required" },
      ]);
    } finally {
      await app.cleanup();
    }
  });
});

describe("an extra key in a strict input, against core", () => {
  const struct = Schema.Struct;
  const effectNested = struct({ b: Schema.String });
  /** The Effect input schema of each shape the tests ask, named as `wire/strict` names them. */
  const shapes: Record<string, Schema.Codec<any, any>> = {
    default: struct({
      a: Schema.String,
      n: effectNested,
      l: Schema.Array(effectNested),
      o: Schema.optional(effectNested),
    }),
    union: struct({
      n: Schema.NullOr(effectNested),
      u: Schema.Union([effectNested, Schema.String]),
    }),
    nullable: struct({
      a: Schema.String,
      n: Schema.NullOr(effectNested),
    }),
    check: struct({
      n: struct({ a: Schema.Number, b: Schema.Number }).check(
        Schema.makeFilter(({ a, b }: { a: number; b: number }) =>
          a < b ? undefined : "a must be below b",
        ),
      ),
    }),
    query: struct({ a: Schema.String }),
    deep: struct({ n: effectNested }),
  };
  const ok = { a: "x", n: { b: "y" }, l: [{ b: "y" }] };

  /** The frozen 0.16 answer and the current one, to the same input. `check` is the current one's alone. */
  async function ask(
    shape: string,
    input: unknown,
    strict: boolean | "deep" | undefined,
    method?: "GET",
  ) {
    resetEffectRegistry();
    const service = defineService("probe");
    service.action({
      name: "go",
      method,
      strict,
      input: shapes[shape]!,
      execute: ({ input }) => Effect.succeed(input),
    });
    const effectApp = await effectTestApp({ services: [service] });
    try {
      return [
        shape === "check"
          ? undefined
          : await recorded("wire/strict", shape, input, method ?? null),
        await askStrict(effectApp.fetch, input, method),
      ] as const;
    } finally {
      await effectApp.cleanup();
    }
  }

  it("rejects an extra key at the root the same way", async () => {
    const [core, effect] = await ask("default", { ...ok, z: 1 }, true);
    expect(core.status).toBe(400);
    expect(core.body.errors).toEqual([
      { path: "/z", message: "Unexpected property" },
    ]);
    expect(effect).toEqual(core);
  });

  it("accepts an extra key in a nested object, an array item and an optional object", async () => {
    const input = {
      ...ok,
      n: { b: "y", extra: 1 },
      l: [{ b: "y", extra: 1 }],
      o: { b: "y", extra: 1 },
    };
    const [core, effect] = await ask("default", input, true);
    expect(core.status).toBe(200);
    expect(effect.status).toBe(200);
    // Core hands `execute` the body as it came; effect decodes it, so a struct drops what it does not declare.
    expect(core.body).toEqual(input);
    expect(effect.body).toEqual({
      ...ok,
      o: { b: "y" },
    });
  });

  it("accepts an extra key inside a nullable or union object", async () => {
    const input = { n: { b: "y", extra: 1 }, u: { b: "y", extra: 1 } };
    const [core, effect] = await ask("union", input, true);
    expect(core.status).toBe(200);
    expect(effect.status).toBe(200);
    const [rejected, effectRejected] = await ask(
      "union",
      { ...input, z: 1 },
      true,
    );
    expect(rejected.status).toBe(400);
    expect(effectRejected).toEqual(rejected);
  });

  it("reports no union failure for a nested extra key beside another failure", async () => {
    const [core, effect] = await ask(
      "nullable",
      { a: 1, n: { b: "y", extra: 1 } },
      true,
    );
    expect(core.status).toBe(400);
    expect(effect).toEqual(core);
  });

  it("still reports a check on a nested object that an extra key kept from running", async () => {
    const [, effect] = await ask(
      "check",
      { n: { a: 2, b: 1, extra: 1 } },
      true,
    );
    expect(effect.status).toBe(400);
    expect(effect.body.errors).toEqual([
      { path: "/n", message: "a must be below b" },
    ]);
  });

  it("reports only the root's extra keys when nested ones are there too", async () => {
    const [core, effect] = await ask(
      "default",
      { ...ok, n: { b: "y", extra: 1 }, z: 1 },
      true,
    );
    expect(core.status).toBe(400);
    expect(effect).toEqual(core);
  });

  it("still reports a nested failure that is not an extra key", async () => {
    const [core, effect] = await ask(
      "default",
      { ...ok, n: { b: 1, extra: 1 }, z: 1 },
      true,
    );
    expect(core.status).toBe(400);
    expect(effect).toEqual(core);
  });

  it("applies to a query the same way", async () => {
    const [rejected, effectRejected] = await ask(
      "query",
      { a: "x", b: "1" },
      true,
      "GET",
    );
    expect(rejected.status).toBe(400);
    expect(effectRejected).toEqual(rejected);
    const [accepted, effectAccepted] = await ask(
      "query",
      { a: "x" },
      true,
      "GET",
    );
    expect(accepted.status).toBe(200);
    expect(effectAccepted).toEqual(accepted);
  });

  it('closes every object with strict: "deep", as a core schema that closes each one', async () => {
    const [core, effect] = await ask(
      "deep",
      { n: { b: "y", extra: 1 } },
      "deep",
    );
    expect(core.status).toBe(400);
    expect(core.body.errors).toEqual([
      { path: "/n/extra", message: "Unexpected property" },
    ]);
    expect(effect).toEqual(core);
  });
});

describe("a body that is not JSON, against core", () => {
  const run = async (path: string) => {
    resetEffectRegistry();
    const service = defineService("probe");
    service.action({
      name: "go",
      strict: false,
      input: Schema.Struct({ a: Schema.String }),
      execute: () => Effect.succeed("ok"),
    });
    const effectApp = await effectTestApp({ services: [service] });
    effectApp.app.endpoint({
      method: "POST",
      path: "/raw",
      handler: () => Effect.succeed("ok"),
    });
    try {
      return [
        await recorded("wire/not-json", path),
        await askNotJson(effectApp.fetch, path),
      ] as const;
    } finally {
      await effectApp.cleanup();
    }
  };

  it("answers an action as a ValidationError with the trace headers", async () => {
    const [core, effect] = await run("/api/probe/go");
    expect(core).toEqual({
      status: 400,
      type: "application/json",
      ids: [true, "req_mine"],
      body: {
        name: "ValidationError",
        code: "VALIDATION_FAILED",
        message: "Validation failed for action 'go' input",
        status: 400,
        errors: [{ path: "", message: "Body is not valid JSON" }],
        requestId: "req_mine",
      },
    });
    expect(effect).toEqual(core);
  });

  it("answers a raw endpoint the same", async () => {
    const [core, effect] = await run("/raw");
    expect(core.body).toMatchObject({
      name: "ValidationError",
      errors: [{ path: "", message: "Body is not valid JSON" }],
    });
    expect(effect).toEqual(core);
  });
});

describe("how a body is read, against core", () => {
  const targets = [
    "/api/probe/go",
    "/api/probe/opt",
    "/raw",
    "/api/probe/noin",
  ];

  /** The frozen 0.16 answer and the current one. `over` "http" sends through a real listener, as a client does: there an empty body reaches the handler as no body. */
  async function ask(
    path: string,
    type: string | undefined,
    body: string | undefined,
    over: "handle" | "http" = "handle",
  ) {
    resetEffectRegistry();
    const service = defineService("probe");
    service.action({
      name: "go",
      strict: false,
      input: Schema.Struct({ a: Schema.String }),
      execute: () => Effect.succeed("ok"),
    });
    service.action({
      name: "opt",
      strict: false,
      input: Schema.Struct({ a: Schema.optional(Schema.String) }),
      execute: () => Effect.succeed("ok"),
    });
    service.action({ name: "noin", execute: () => Effect.succeed("ok") });
    service.action({
      name: "any",
      input: Schema.Unknown,
      execute: () => Effect.succeed("ok"),
    });
    const effectApp = await effectTestApp({ services: [service] });
    effectApp.app.endpoint({
      method: "POST",
      path: "/raw",
      handler: () => Effect.succeed("ok"),
    });
    try {
      return [
        await recorded("wire/body", path, type ?? null, body ?? null, over),
        await askBody(effectApp.app, effectApp.fetch, path, type, body, over),
      ] as const;
    } finally {
      await effectApp.cleanup();
    }
  }

  for (const path of targets.slice(0, 3))
    for (const [name, type, body] of bodies)
      it(`reads ${name} for ${path} as core does`, async () => {
        const [core, effect] = await ask(path, type, body);
        expect(effect).toEqual(core);
      });

  for (const path of targets)
    for (const type of ["application/json", "Application/JSON"])
      for (const body of [undefined, ""])
        it(`reads ${type} with ${body === undefined ? "no body" : "an empty body"} for ${path} over a real listener as core does`, async () => {
          const [core, effect] = await ask(path, type, body, "http");
          expect(effect).toEqual(core);
        });

  for (const [name, type, body] of [
    ["a JSON null", "application/json", "null"],
    ["no body", "application/json", undefined],
    ["an object", "application/json", '{"a":"x"}'],
  ] as const)
    it(`reads ${name} for an input of any value over a real listener as core does`, async () => {
      const [core, effect] = await ask("/api/probe/any", type, body, "http");
      expect(effect).toEqual(core);
    });

  it("applies a top-level input's decoding default when there is no body", async () => {
    const service = defineService("probe");
    service.action({
      name: "dflt",
      input: Schema.String.pipe(
        Schema.optional,
        Schema.withDecodingDefault(Effect.succeed("d")),
      ),
      execute: ({ input }) => Effect.succeed({ got: input }),
    });
    const app = await effectTestApp({ services: [service] });
    try {
      app.app.listen(0);
      const response = await globalThis.fetch(
        `http://localhost:${app.app.server!.port}/api/probe/dflt`,
        { method: "POST", headers: { "content-type": "application/json" } },
      );
      expect([response.status, await response.json()]).toEqual([
        200,
        { got: "d" },
      ]);
    } finally {
      await app.cleanup();
    }
  });

  for (const type of [
    "application/octet-stream",
    "application/xml",
    "image/png",
  ])
    for (const path of ["/api/probe/opt", "/api/probe/go"])
      it(`reads a ${type} body for ${path} as no body, as core does`, async () => {
        const [core, effect] = await ask(path, type, '{"a":"x"}', "http");
        expect(effect).toEqual(core);
      });

  for (const body of ["a=x&a=y", "a=x"])
    it(`reads the form ${body} for a list as core does`, async () => {
      resetEffectRegistry();
      const service = defineService("probe");
      service.action({
        name: "many",
        input: Schema.Struct({ a: Schema.Array(Schema.String) }),
        execute: (input) => Effect.succeed(input),
      });
      const app = await effectTestApp({ services: [service] });
      try {
        const recordedBody = await recorded("wire/body-form", body);
        const effectBody = await askForm(app.fetch, body);
        expect(effectBody.status).toBe(recordedBody.status);
        expect(effectBody.errors).toEqual(recordedBody.errors);
        expect(effectBody.input).toMatchObject(recordedBody.input);
      } finally {
        await app.cleanup();
      }
    });

  it("is the one place the two differ: an action with no input does not read its body", async () => {
    const [core, effect] = await ask(
      "/api/probe/noin",
      "application/json",
      "{bad",
    );
    expect(core.status).toBe(400);
    expect(effect.status).toBe(200);
  });
});

describe("TestApp fetch, against core", () => {
  it("routes a Request, a URL and a path the same, with and without an init", async () => {
    resetEffectRegistry();
    const service = defineService("probe");
    service.action({
      name: "echo",
      input: Schema.Struct({ id: Schema.String }),
      output: Schema.Struct({ id: Schema.String }),
      execute: ({ input }) => Effect.succeed({ id: input.id }),
    });
    const effectApp = await effectTestApp({ services: [service] });
    try {
      const answers = await recorded<(string | number)[][]>("wire/test-fetch");
      for (const [index, call] of fetchCalls.entries())
        expect(await answerOfFetch(await call(effectApp.fetch))).toEqual(
          answers[index]!,
        );
      expect(answers).toEqual([
        [200, '{"id":"a"}'],
        [200, '{"id":"b"}'],
        [200, '{"id":"c"}'],
        [200, '{"id":"d"}'],
        [404, expect.any(String)],
      ]);
    } finally {
      await effectApp.cleanup();
    }
  });
});

describe("onResponse and onError, against core", () => {
  /** An app with both hooks set: what an action, a failure and a plugin's middleware do. */
  function hooked() {
    resetEffectRegistry();
    const reported: string[] = [];
    const options = hookOptions((request, error) =>
      reported.push(reportLine(request, error)),
    );
    const service = defineService("hooks");
    service.action({ name: "ok", execute: () => Effect.succeed({ ok: true }) });
    service.action({
      name: "boom",
      execute: () => Effect.die(new Error("secret")),
    });
    service.action({
      name: "val",
      input: Schema.Struct({ a: Schema.String }),
      execute: () => Effect.succeed({}),
    });
    const effect = track(
      brick({
        ...options,
        onError: ({ error, request }) =>
          Effect.sync(() => void reported.push(reportLine(request, error))),
        onResponse: (context) => Effect.sync(() => options.onResponse(context)),
        services: [service],
      }),
    );
    return { effect, reported };
  }

  it("sets the same headers on every kind of response, and reports the same failures", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { effect, reported } = hooked();
      const expected = await recorded<{
        responses: Record<string, { headers: string[][]; status: number }>;
        reported: string[];
      }>("wire/hooks");
      for (const item of hookRequests) {
        const [name] = item;
        const fromEffect = await effect.handle(hookRequest(item));
        expect(headersOf(fromEffect), name).toEqual(
          expected.responses[name]!.headers,
        );
        expect(fromEffect.headers.get("x-frame-options"), name).toBe("DENY");
        expect(fromEffect.status, name).toBe(expected.responses[name]!.status);
      }
      expect(reported).toEqual(["/api/hooks/boom secret"]);
      expect(expected.reported).toEqual(reported);
    } finally {
      log.mockRestore();
    }
  });
});

describe("an output key set to undefined, against core", () => {
  const cases: [string, Schema.Codec<any, any> | undefined][] = [
    [
      "an optional field",
      Schema.Struct({
        name: Schema.String,
        domain: Schema.optional(Schema.String),
      }),
    ],
    [
      "an optionalKey field",
      Schema.Struct({ domain: Schema.optionalKey(Schema.String) }),
    ],
    [
      "a nested object and an array of objects",
      Schema.Struct({
        a: Schema.Struct({ b: Schema.optional(Schema.String) }),
        list: Schema.Array(
          Schema.Struct({ c: Schema.optional(Schema.Number) }),
        ),
      }),
    ],
    [
      "an explicit null",
      Schema.Struct({
        a: Schema.NullOr(Schema.String),
        b: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ],
    ["no output schema", undefined],
  ];

  for (const [name, effect] of cases)
    it(`omits it for ${name}`, async () => {
      resetEffectRegistry();
      const service = defineService("probe");
      service.action({
        name: "go",
        output: effect,
        execute: () => Effect.succeed(undefinedValues[name]),
      });
      const effectApp = await effectTestApp({ services: [service] });
      try {
        const a = await recorded<[number, string]>("wire/undefined", name);
        const response = await effectApp.fetch("/api/probe/go", undefinedPost);
        const b = [response.status, await response.text()];
        expect(b).toEqual(a);
        expect(a[1]).not.toContain("undefined");
      } finally {
        await effectApp.cleanup();
      }
    });
});

describe("a body over its limit, against core", () => {
  const targets = ["/raw", "/api/hooks/signed"] as const;
  const sizes: [string, number][] = [
    ["under the limit", LIMIT - 1],
    ["exactly at the limit", LIMIT],
    ["one byte over", LIMIT + 1],
    ["far over", LIMIT * 50],
  ];

  async function ask(path: string, size: number, streamed: boolean) {
    resetEffectRegistry();
    const effectHooks = defineService("hooks");
    effectHooks.webhook({
      name: "signed",
      verify: hmacSignature({ secret: SECRET, header: "x-signature" }),
      input: Schema.Struct({ action: Schema.String }),
      maxBodyBytes: LIMIT,
      replay: false,
      execute: () => Effect.void,
    } as never);
    const effectApp = await effectTestApp({ services: [effectHooks] });
    effectApp.app.endpoint({
      method: "POST",
      path: "/raw",
      maxBodyBytes: LIMIT,
      handler: ({ body }) =>
        Effect.succeed({ got: JSON.stringify(body).length }),
    });
    try {
      return [
        await recorded("wire/body-limit", limitRequest(path, size, streamed)),
        await limitAnswer(
          await effectApp.app.handle(limitRequest(path, size, streamed)),
        ),
      ] as const;
    } finally {
      await effectApp.cleanup();
    }
  }

  for (const path of targets)
    for (const [name, size] of sizes)
      for (const streamed of [false, true])
        it(`answers ${path} the same for a body ${name}, ${streamed ? "chunked" : "with Content-Length"}`, async () => {
          const [core, effect] = await ask(path, size, streamed);
          expect(effect).toEqual(core);
          expect(core.status).toBe(size > LIMIT ? 413 : 200);
          if (size > LIMIT)
            expect(core.body).toMatchObject({
              code: "PAYLOAD_TOO_LARGE",
              message: `Request body exceeds ${LIMIT} bytes`,
              status: 413,
            });
        });
});
