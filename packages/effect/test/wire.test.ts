import { describe, expect, it, spyOn } from "bun:test";
import { inspect } from "node:util";
import {
  ActionExecutionError,
  ValidationError as CoreValidationError,
  brick as coreBrick,
  createMcpHandler as coreMcpHandler,
  createMcpRegistry as coreMcpRegistry,
  defineService as coreService,
  resetGlobalRegistry,
  t as coreType,
} from "@brickkit/core";
import { createBrickClient } from "@brickkit/core/client";
import { Effect, Schema } from "effect";
import {
  UploadedFile,
  brick,
  createMcpHandler,
  createMcpRegistry,
  defineService,
  Sensitive,
  resetGlobalRegistry as resetEffectRegistry,
} from "../src";
import { track } from "./helpers";
import { closed, openSocket, waitFor } from "./socket-helpers";

const ErrorShape = { name: expect.any(String), code: expect.any(String) };

function app() {
  const service = defineService("orders", {
    identity: ({ request }) =>
      Effect.succeed(request.headers.get("authorization") && { id: "u1" }),
  });
  service.action({
    name: "ship",
    input: Schema.Struct({
      id: Schema.String,
      express: Schema.optional(Schema.Boolean),
    }),
    output: Schema.Struct({ tracking: Schema.String }),
    errors: { SHIPPED: { status: 409, message: "Already shipped" } },
    execute: ({ input, error }) =>
      input.id === "o1"
        ? error.SHIPPED(undefined, { id: input.id })
        : Effect.succeed({ tracking: `trk_${input.id}` }),
  });
  service.action({
    name: "list",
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
    authorize: ({ ctx }) => Effect.succeed(ctx.user !== null),
    execute: () => Effect.succeed("classified"),
  });
  service.action({
    name: "boom",
    execute: () => Effect.die(new Error("private")),
  });
  service.action({
    name: "item",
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

// The same HTTP surface from both versions: what a browser or the typed client sees must not differ.
describe("HTTP surface, against core", () => {
  const APP = "https://app.example.com";
  const EVIL = "https://evil.example.com";
  type Handles = { handle(request: Request): Promise<Response> | Response };

  function both() {
    resetGlobalRegistry();
    resetEffectRegistry();
    const coreFiles = coreService("files");
    coreFiles.action({
      name: "upload",
      input: coreType.Object({
        file: coreType.File({ maxSize: 16 }),
        copies: coreType.Number(),
      }),
      output: coreType.Object({ text: coreType.String() }),
      execute: async ({ input }: any) => ({
        text: `${input.file.name}:${await input.file.text()}x${input.copies}`,
      }),
    });
    const options = {
      requestLogging: false,
      title: "Wire API",
      cors: { origin: [APP], credentials: true },
      reference: true,
      openApiPath: "/spec.json",
      docsPath: "/api-docs",
      swaggerPath: "/ui",
    } as const;
    const classic = coreBrick({
      ...options,
      services: [coreFiles],
      endpoints: [
        {
          method: "GET",
          path: "/p/:slug",
          handler: ({ params, set }: any) => {
            set.headers["content-type"] = "text/html; charset=utf-8";
            set.status = params.slug === "hello" ? 200 : 404;
            return `<h1>${params.slug}</h1>`;
          },
        },
      ],
    });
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
    const effect = track(
      brick({
        ...options,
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
    return { classic, effect };
  }

  /** What the caller sees: status, type, the CORS headers and the body, without what differs per request. */
  const seen = async (response: Response) => {
    const text = await response.text();
    const type = response.headers.get("content-type") ?? "";
    return {
      status: response.status,
      type: type.split(";")[0],
      cors: [
        "access-control-allow-origin",
        "access-control-allow-credentials",
        "access-control-allow-methods",
        "access-control-allow-headers",
        "access-control-expose-headers",
        "vary",
      ].map((name) => response.headers.get(name)),
      body: type.includes("json")
        ? JSON.parse(text, (key, value) =>
            // Messages are each library's own, and one may name a field twice; the code, status and paths are the contract.
            key === "requestId" || key === "message"
              ? undefined
              : key === "errors"
                ? [
                    ...new Set(
                      value.map((issue: { path: string }) => issue.path),
                    ),
                  ].sort()
                : value,
          )
        : text,
    };
  };
  const same = async (request: () => Request) => {
    const { classic, effect } = both();
    expect(await seen(await effect.handle(request()))).toEqual(
      await seen(await classic.handle(request())),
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
    const { effect } = both();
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
    const { classic, effect } = both();
    const paths = async (app: Handles) =>
      Object.keys(
        (
          (await (
            await app.handle(new Request("http://localhost/spec.json"))
          ).json()) as any
        ).paths,
      ).sort();
    expect(await paths(effect)).toEqual(await paths(classic));
  });

  it("serves a raw endpoint the same: page, status, and its place in the OpenAPI document", async () => {
    await same(() => new Request("http://localhost/p/hello"));
    await same(() => new Request("http://localhost/p/nope"));
    const { effect } = both();
    const spec = (await (
      await effect.handle(new Request("http://localhost/spec.json"))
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
    const { classic, effect } = both();
    const paths = async (app: Handles) =>
      (
        (await (
          await app.handle(form(new File(["x".repeat(17)], "big.txt"))())
        ).json()) as any
      ).errors.map((issue: { path: string }) => issue.path);
    expect(await paths(effect)).toEqual(await paths(classic));
  });
});

// A raw socket route on both versions: what a telephony provider's client sees must not differ.
describe("raw sockets, against core", () => {
  /** Two apps with the same raw routes, each listening on its own port. */
  function both() {
    resetGlobalRegistry();
    resetEffectRegistry();
    const classic = coreService("calls", {
      context: ({ request }: any) => ({
        token: request?.headers.get("x-token") ?? "",
      }),
    });
    classic.rawSocket({
      name: "feed",
      maxConnections: 1,
      authorize: ({ ctx }: any) => ctx.token === "ok",
      message: ({ data, socket }: any) => void socket.send(`echo ${data}`),
    });
    classic.rawSocket({
      name: "typed",
      schema: coreType.Object({ n: coreType.Number() }),
      message: ({ data, socket }: any) => void socket.send(`n ${data.n}`),
    });
    classic.rawSocket({
      name: "small",
      maxPayloadBytes: 10,
      message() {},
    });
    classic.rawSocket({
      name: "gated",
      preAuth: {
        timeoutMs: 150,
        message: ({ data, socket }: any) =>
          void (data === "ok" ? socket.authenticate() : socket.close(1008)),
      },
      message: ({ data, socket }: any) => void socket.send(`in ${data}`),
    });
    const effect = defineService("calls", {
      context: ({ request }) =>
        Effect.succeed({ token: request.headers.get("x-token") ?? "" }),
    });
    effect.rawSocket({
      name: "feed",
      maxConnections: 1,
      authorize: ({ ctx }) => Effect.succeed(ctx.token === "ok"),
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
    const options = { requestLogging: false, drainTimeoutMs: 400 };
    return {
      classic: coreBrick({ ...options, services: [classic] }),
      effect: brick({ ...options, services: [effect] }),
    };
  }

  const upgrade = (url: string, headers: Record<string, string> = {}) =>
    fetch(url, {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...headers,
      },
    });
  const next = (ws: WebSocket) =>
    new Promise<unknown>((resolve) =>
      ws.addEventListener("message", ({ data }) => resolve(data), {
        once: true,
      }),
    );

  /** Everything a client observes of the routes, in order. */
  async function observe(app: {
    listen(port: number): unknown;
    server?: { port?: number | undefined } | null | undefined;
    stop(force?: boolean): unknown;
    rawSockets(): { draining: boolean };
  }) {
    app.listen(0);
    const url = `http://localhost:${app.server!.port}/api/calls`;
    const seen: Record<string, unknown> = {};
    try {
      const ok = { "x-token": "ok" };
      seen.noToken = (await upgrade(`${url}/feed`)).status;
      seen.browser = (
        await upgrade(`${url}/feed`, { ...ok, origin: "https://app.example" })
      ).status;
      const feed = await openSocket(`${url}/feed`, ok);
      seen.protocol = feed.protocol;
      const echoes: unknown[] = [];
      for (const frame of ["123", '{ "a" :  1 }', "plain"]) {
        const reply = next(feed);
        feed.send(frame);
        echoes.push(await reply);
      }
      seen.echoes = echoes;
      const over = await upgrade(`${url}/feed`, ok);
      seen.over = [over.status, over.headers.get("retry-after")];

      const typed = await openSocket(`${url}/typed`);
      const reply = next(typed);
      typed.send('{"n":7}');
      seen.typed = await reply;
      const invalid = await openSocket(`${url}/typed`);
      const invalidCode = closed(invalid);
      invalid.send('{"n":"x"}');
      seen.invalid = await invalidCode;
      const binary = await openSocket(`${url}/typed`);
      const binaryCode = closed(binary);
      binary.send(new Uint8Array([1]));
      seen.binary = await binaryCode;
      const small = await openSocket(`${url}/small`);
      const smallCode = closed(small);
      small.send("x".repeat(11));
      seen.tooLarge = await smallCode;

      const slow = await openSocket(`${url}/gated`);
      seen.noAuth = await closed(slow);
      const wrong = await openSocket(`${url}/gated`);
      const wrongCode = closed(wrong);
      wrong.send("nope");
      seen.badAuth = await wrongCode;
      const gated = await openSocket(`${url}/gated`);
      const gatedReply = next(gated);
      gated.send("ok");
      gated.send("hello");
      seen.authed = await gatedReply;

      // Draining: new upgrades 503, HTTP and the open socket go on, the deadline closes with 1001.
      const goingAway = closed(feed);
      const stopping = app.stop();
      await waitFor(() => app.rawSockets().draining);
      // /feed is at its cap and would answer 503 anyway; /typed has none.
      const refused = await upgrade(`${url}/typed`);
      seen.draining = [refused.status, refused.headers.get("retry-after")];
      seen.health = (await fetch(`${url}/../../_health`)).status;
      const stillEchoing = next(feed);
      feed.send("late");
      seen.stillEchoing = await stillEchoing;
      seen.goingAway = await goingAway;
      await stopping;
    } finally {
      await app.stop(true);
    }
    return seen;
  }

  it("answers the same frames, close codes and statuses", async () => {
    const { classic, effect } = both();
    const fromEffect = await observe(effect);
    const fromClassic = await observe(classic);
    expect(fromEffect).toEqual(fromClassic);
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
    const { classic, effect } = both();
    for (const app of [classic, effect]) {
      expect(app.definition.sockets).toEqual([]);
      for (const path of ["/_brick/services", "/openapi.json"]) {
        const text = await (
          await app.handle(new Request(`http://localhost${path}`))
        ).text();
        expect(text).not.toContain("/api/calls/feed");
      }
      await app.stop(true);
    }
    expect(effect.clientContract().sockets).toEqual([]);
    expect(effect.rawSockets().routes.map(({ path }) => path)).toEqual(
      classic.rawSockets().routes.map(({ path }) => path),
    );
  });
});

// What core answers for a value an action throws, `@brickkit/effect` answers the same, however the value reaches it.
describe("errors an action throws, against core", () => {
  /** An error a library throws with a `status`: core does not know it, and answers 500. */
  const library = (status: number) =>
    Object.assign(new Error("library secret"), {
      status,
      code: "LIB_CODE",
      details: { secret: 1 },
    });
  const kinds: Record<string, () => unknown> = {
    "not-found": () =>
      new ActionExecutionError("NOT_FOUND", "No such row", 404),
    conflict: () =>
      new ActionExecutionError("CLASH", "Clash", 409, { id: "a", n: [1, 2] }),
    "no-details": () => new ActionExecutionError("FORBIDDEN", "Nope", 403),
    upstream: () =>
      new ActionExecutionError("UPSTREAM", "Bad gateway: x", 502, { a: 1 }),
    subclass: () =>
      new (class Locked extends ActionExecutionError {})(
        "LOCKED",
        "Locked",
        423,
      ),
    // Core answers the error's own `name`.
    "renamed-4xx": () =>
      Object.assign(new ActionExecutionError("TEAPOT", "Short", 418), {
        name: "TeapotError",
      }),
    "renamed-internal": () =>
      Object.assign(
        new ActionExecutionError("INTERNAL_SERVER_ERROR", "boom", 500),
        { name: "InternalServerError" },
      ),
    "renamed-validation": () =>
      Object.assign(
        new CoreValidationError(
          "Bad output",
          [{ path: "/a", message: "x" }],
          500,
        ),
        { name: "OutputError" },
      ),
    validation: () =>
      new CoreValidationError("Bad input", [
        { path: "/a", message: "required", type: 45 },
        { path: "/b", message: "too long" },
      ]),
    "validation-500": () =>
      new CoreValidationError(
        "Bad output",
        [{ path: "/a", message: "x" }],
        500,
      ),
    "library-404": () => library(404),
    "library-500": () => library(500),
    "internal-with-cause": () =>
      new ActionExecutionError(
        "INTERNAL_SERVER_ERROR",
        "db failed",
        500,
        undefined,
        { cause: new Error("ROOT CAUSE") },
      ),
    plain: () => new Error("private"),
    string: () => "private",
    lookalike: () => ({
      code: "NOT_FOUND",
      message: "Looks like one",
      status: 404,
    }),
    "code-only": () => Object.assign(new Error("x"), { code: "NOT_FOUND" }),
  };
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

  const post = (
    instance: { handle(r: Request): Promise<Response> },
    name: string,
  ) =>
    instance.handle(
      new Request(`http://localhost/api/errs/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
  const seen = async (response: Response) => {
    const { requestId: _, ...body } = (await response.json()) as any;
    return { status: response.status, body };
  };

  function both() {
    resetGlobalRegistry();
    resetEffectRegistry();
    const classic = coreService("errs");
    const effect = defineService("errs");
    for (const [kind, make] of Object.entries(kinds)) {
      classic.action({
        name: `${kind}-throw`,
        execute: () => {
          throw make();
        },
      });
      classic.action({
        name: `${kind}-reject`,
        execute: async () => {
          throw make();
        },
      });
      for (const [form, run] of Object.entries(forms)) {
        effect.action({
          name: `${kind}-${form}`,
          execute: () => run(make) as Effect.Effect<never, unknown>,
        });
        // The sensitive stage wraps every failure of an action with a Sensitive field.
        effect.action({
          name: `${kind}-${form}-sensitive`,
          output: Schema.Struct({
            secret: Schema.optionalKey(Sensitive(Schema.String)),
          }),
          execute: () => run(make) as Effect.Effect<never, unknown>,
        });
      }
    }
    return {
      classic: coreBrick({ services: [classic], requestLogging: false }),
      effect: track(brick({ services: [effect], requestLogging: false })),
    };
  }

  it("answers every kind of thrown value as core does: a throw, a rejection, Effect.die and Effect.fail", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { classic, effect } = both();
      for (const kind of Object.keys(kinds)) {
        const expected = await seen(await post(classic, `${kind}-throw`));
        expect(await seen(await post(classic, `${kind}-reject`))).toEqual(
          expected,
        );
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
      const { classic, effect } = both();
      const logged = async (app: Parameters<typeof post>[0], name: string) => {
        log.mockClear();
        await post(app, name);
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
        const expected = await logged(classic, `${kind}-throw`);
        for (const form of Object.keys(forms)) {
          const got = await logged(effect, `${kind}-${form}`);
          expect([kind, form, got.length]).toEqual([
            kind,
            form,
            expected.length,
          ]);
          expect([kind, form, got.join().includes("ROOT CAUSE")]).toEqual([
            kind,
            form,
            expected.join().includes("ROOT CAUSE"),
          ]);
        }
      }
      const [line] = await logged(effect, "internal-with-cause-die");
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
      const { classic, effect } = both();
      const run = async (app: Parameters<typeof post>[0], name: string) => {
        log.mockClear();
        const answered = await seen(await post(app, name));
        const logged = log.mock.calls
          .map((args) => args.map((arg) => inspect(arg)).join(" "))
          .join("\n");
        return {
          answered,
          lines: log.mock.calls.length,
          rootCause: logged.includes("ROOT CAUSE"),
        };
      };
      for (const kind of names) {
        const expected = await run(classic, `${kind}-throw`);
        for (const form of Object.keys(forms))
          expect([
            kind,
            form,
            await run(effect, `${kind}-${form}-sensitive`),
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
          new CoreValidationError(`bad token ${token}`, [
            { path: "/token", message: "x" },
          ]),
        "validation-500": (token: string) =>
          new CoreValidationError(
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
      const { effect } = both();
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
      resetGlobalRegistry();
      resetEffectRegistry();
      const classic = coreService("tools");
      const effect = defineService("tools");
      for (const [kind, make] of Object.entries(kinds)) {
        classic.tool({
          name: `${kind}-throw`,
          description: kind,
          input: coreType.Object({}),
          execute: () => {
            throw make();
          },
        });
        for (const [form, run] of Object.entries(forms))
          effect.tool({
            name: `${kind}-${form}`,
            description: kind,
            input: Schema.Struct({}),
            execute: () => run(make) as Effect.Effect<never, unknown>,
          });
      }
      const coreHandler = coreMcpHandler({
        registry: coreMcpRegistry({ services: [classic] }),
        serverInfo: { name: "t", version: "1" },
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
        const expected = await (
          await coreHandler(call(`${kind}-throw`))
        ).json();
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
    resetGlobalRegistry();
    resetEffectRegistry();
    const down = () => new ActionExecutionError("DOWN", "Down", 503);
    const errors = { DOWN: { message: "Down", status: 503 } };
    const classic = coreService("chat");
    classic.socket({
      name: "live",
      input: { say: coreType.String() },
      output: { message: coreType.String() },
      allowMissingOrigin: true,
      errors,
      handlers: {
        say: () => {
          throw down();
        },
      },
    });
    const effect = defineService("chat");
    effect.socket({
      name: "live",
      input: { say: Schema.String },
      output: { message: Schema.String },
      allowMissingOrigin: true,
      errors,
      handlers: { say: () => Effect.die(down()) },
    });
    const options = { requestLogging: false, docs: false, prefix: "/v2" };
    const observe = async (app: {
      listen(port: number): unknown;
      server?: { port?: number | undefined } | null | undefined;
    }) => {
      app.listen(0);
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        const ws = await openSocket(
          `http://localhost:${app.server!.port}/v2/chat/live`,
        );
        const frame = new Promise<any>((resolve) =>
          ws.addEventListener("message", ({ data }) =>
            resolve(JSON.parse(String(data))),
          ),
        );
        ws.send(JSON.stringify({ event: "say", data: "x" }));
        const { data } = await frame;
        await Bun.sleep(50);
        return {
          code: data.code,
          status: data.status,
          logged: log.mock.calls.length,
        };
      } finally {
        log.mockRestore();
      }
    };
    const core = coreBrick({ ...options, services: [classic] });
    const fromCore = await observe(core).finally(() => core.stop(true));
    const fromEffect = await observe(
      track(brick({ ...options, services: [effect] })),
    );
    expect(fromCore).toMatchObject({ code: "DOWN", status: 503, logged: 0 });
    expect(fromEffect).toEqual(fromCore);
  });
});
