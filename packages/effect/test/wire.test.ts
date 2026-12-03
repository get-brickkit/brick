import { describe, expect, it, spyOn } from "bun:test";
import { inspect } from "node:util";
import {
  ActionExecutionError,
  ValidationError as CoreValidationError,
  brick as coreBrick,
  createMcpHandler as coreMcpHandler,
  createMcpRegistry as coreMcpRegistry,
  defineService as coreService,
  hmacSignature as coreHmac,
  resetGlobalRegistry,
  t as coreType,
} from "@brickkit/core";
import { createBrickClient } from "@brickkit/core/client";
import { createTestApp as coreTestApp } from "@brickkit/core/testing";
import { Effect, Schema } from "effect";
import {
  UploadedFile,
  brick,
  createMcpHandler,
  createMcpRegistry,
  defineService,
  hmacSignature,
  Sensitive,
  resetGlobalRegistry as resetEffectRegistry,
} from "../src";
import { createTestApp as effectTestApp } from "../src/testing";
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

// A failed input check answers the same JSON from both versions, `errors` included: path and message of each item.
describe("validation failures, against core", () => {
  type Case = {
    name: string;
    core: any;
    effect: Schema.Codec<any, any>;
    input: unknown;
    method?: "GET";
    strict?: boolean;
  };
  const obj = (fields: Record<string, any>, options?: object) =>
    coreType.Object(fields, options);
  const struct = Schema.Struct;
  const min = (n: number) => Schema.isMinLength(n);

  const cases: Case[] = [
    {
      name: "a missing key: the absent value, then its type",
      core: obj({ a: coreType.String() }),
      effect: struct({ a: Schema.String }),
      input: {},
    },
    {
      name: "a missing key in an array item",
      core: obj({ a: coreType.Array(obj({ c: coreType.Number() })) }),
      effect: struct({ a: Schema.Array(struct({ c: Schema.Number })) }),
      input: { a: [{ c: 1 }, {}] },
    },
    {
      name: "the wrong type",
      core: obj({ a: coreType.String(), b: coreType.Boolean() }),
      effect: struct({ a: Schema.String, b: Schema.Boolean }),
      input: { a: 1, b: "x" },
    },
    {
      name: "a number sent as a string",
      core: obj({ a: coreType.Number(), b: coreType.Integer() }),
      effect: struct({ a: Schema.Number, b: Schema.Int }),
      input: { a: "1", b: 1.5 },
    },
    {
      name: "an extra key on a strict object",
      core: obj({ a: coreType.String() }, { additionalProperties: false }),
      effect: struct({ a: Schema.String }),
      input: { a: "x", b: 1 },
      strict: true,
    },
    {
      name: "absent keys, then extra keys, then the other failures",
      core: obj(
        { a: coreType.String(), b: coreType.Number(), c: coreType.String() },
        { additionalProperties: false },
      ),
      effect: struct({ a: Schema.String, b: Schema.Number, c: Schema.String }),
      input: { a: 1, x: 1 },
      strict: true,
    },
    {
      name: "an extra key at the root, beside nested objects that are fine",
      core: obj(
        {
          a: coreType.Object({ b: coreType.String() }),
          l: coreType.Array(coreType.Object({ c: coreType.Number() })),
        },
        { additionalProperties: false },
      ),
      effect: struct({
        a: struct({ b: Schema.String }),
        l: Schema.Array(struct({ c: Schema.Number })),
      }),
      input: { a: { b: "x", extra: 1 }, l: [{ c: 1, extra: 1 }], z: 1 },
      strict: true,
    },
    {
      name: "an extra key at the root next to a nested failure",
      core: obj(
        { a: coreType.Object({ b: coreType.String() }) },
        { additionalProperties: false },
      ),
      effect: struct({ a: struct({ b: Schema.String }) }),
      input: { a: { b: 1, extra: 1 }, z: 1 },
      strict: true,
    },
    {
      name: "string length",
      core: obj({
        a: coreType.String({ minLength: 3 }),
        b: coreType.String({ maxLength: 1 }),
      }),
      effect: struct({
        a: Schema.String.check(min(3)),
        b: Schema.String.check(Schema.isMaxLength(1)),
      }),
      input: { a: "x", b: "xx" },
    },
    {
      name: "a string pattern",
      core: obj({ a: coreType.String({ pattern: "^a" }) }),
      effect: struct({ a: Schema.String.check(Schema.isPattern(/^a/)) }),
      input: { a: "x" },
    },
    {
      name: "number bounds",
      core: obj({
        a: coreType.Number({ minimum: 3 }),
        b: coreType.Number({ maximum: 3 }),
        c: coreType.Number({ exclusiveMinimum: 3 }),
        d: coreType.Number({ exclusiveMaximum: 3 }),
        e: coreType.Number({ multipleOf: 5 }),
      }),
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
      core: obj({ a: coreType.Integer({ minimum: 3 }) }),
      effect: struct({
        a: Schema.Int.check(Schema.isGreaterThanOrEqualTo(3)),
      }),
      input: { a: 1 },
    },
    {
      name: "a literal and a union of literals",
      core: obj({
        a: coreType.Literal("x"),
        b: coreType.Union([coreType.Literal("x"), coreType.Literal("y")]),
      }),
      effect: struct({
        a: Schema.Literal("x"),
        b: Schema.Literals(["x", "y"]),
      }),
      input: { a: "z", b: "z" },
    },
    {
      name: "a union and a nullable",
      core: obj({
        a: coreType.Union([coreType.String(), coreType.Number()]),
        b: coreType.Union([coreType.String(), coreType.Null()]),
      }),
      effect: struct({
        a: Schema.Union([Schema.String, Schema.Number]),
        b: Schema.NullOr(Schema.String),
      }),
      input: { a: true, b: 1 },
    },
    {
      name: "array items, length and uniqueness",
      core: obj({
        a: coreType.Array(coreType.String()),
        b: coreType.Array(coreType.String(), { minItems: 2 }),
        c: coreType.Array(coreType.String(), { maxItems: 1 }),
        d: coreType.Array(coreType.String(), { uniqueItems: true }),
        e: coreType.Array(coreType.String()),
      }),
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
      core: obj({
        a: coreType.Optional(coreType.String()),
        b: coreType.Optional(obj({ c: coreType.Number() })),
      }),
      effect: struct({
        a: Schema.optional(Schema.String),
        b: Schema.optional(struct({ c: Schema.Number })),
      }),
      input: { a: 1, b: { c: "x" } },
    },
    {
      name: "a union that nearly matched an object member",
      core: obj({
        a: coreType.Union([obj({ v: coreType.String() }), coreType.Null()]),
      }),
      effect: struct({ a: Schema.NullOr(struct({ v: Schema.String })) }),
      input: { a: { v: 1 } },
    },
    {
      name: "a union that nearly matched an array member",
      core: obj({
        a: coreType.Union([coreType.Array(coreType.String()), coreType.Null()]),
      }),
      effect: struct({ a: Schema.NullOr(Schema.Array(Schema.String)) }),
      input: { a: ["x", 1] },
    },
    {
      name: "a union of two objects that nearly matched one",
      core: obj({
        a: coreType.Union([
          obj({ k: coreType.Literal("x"), v: coreType.String() }),
          obj({ k: coreType.Literal("y"), v: coreType.String() }),
        ]),
      }),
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
      core: obj({
        a: coreType.Union([
          obj({ k: coreType.Literal("x"), v: coreType.String() }),
          obj({ k: coreType.Literal("y"), v: coreType.String() }),
          obj({ k: coreType.Literal("z"), v: coreType.String() }),
        ]),
      }),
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
      core: obj({ a: coreType.String() }),
      effect: struct({ a: Schema.String }),
      input: [1],
    },
    {
      name: "a query that is missing, not a number, not a boolean and not a list of numbers",
      core: obj({
        a: coreType.Number(),
        b: coreType.Boolean(),
        c: coreType.Array(coreType.Number()),
        d: coreType.String(),
      }),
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
      core: obj({ a: coreType.Integer({ minimum: 3 }) }),
      effect: struct({ a: Schema.Int.check(Schema.isGreaterThanOrEqualTo(3)) }),
      input: { a: 1.5 },
    },
    {
      name: "a decimal sent to an integer with a maximum",
      core: obj({ a: coreType.Integer({ maximum: 1 }) }),
      effect: struct({ a: Schema.Int.check(Schema.isLessThanOrEqualTo(1)) }),
      input: { a: 2.5 },
    },
    {
      name: "a decimal sent to an integer with a multipleOf",
      core: obj({ a: coreType.Integer({ multipleOf: 2 }) }),
      effect: struct({ a: Schema.Int.check(Schema.isMultipleOf(2)) }),
      input: { a: 1.5 },
    },
    {
      name: "an array too short whose items fail",
      core: obj({ a: coreType.Array(coreType.String(), { minItems: 3 }) }),
      effect: struct({
        a: Schema.Array(Schema.String).check(Schema.isMinLength(3)),
      }),
      input: { a: [1] },
    },
    {
      name: "an array too long whose items fail",
      core: obj({ a: coreType.Array(coreType.String(), { maxItems: 1 }) }),
      effect: struct({
        a: Schema.Array(Schema.String).check(Schema.isMaxLength(1)),
      }),
      input: { a: [1, 2] },
    },
    {
      name: "record keys with a slash and a tilde",
      core: obj({ a: coreType.Record(coreType.String(), coreType.Number()) }),
      effect: struct({ a: Schema.Record(Schema.String, Schema.Number) }),
      input: { a: { "x/y": "s", "m~n": "s" } },
    },
    {
      name: "a body that is null",
      core: obj({ a: coreType.String(), b: coreType.Number() }),
      effect: struct({ a: Schema.String, b: Schema.Number }),
      input: null,
    },
    {
      name: "an array with a bad item and a duplicate",
      core: obj({
        a: coreType.Array(coreType.String(), {
          minItems: 4,
          uniqueItems: true,
        }),
      }),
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
      core: obj({ a: coreType.Tuple([coreType.String(), coreType.Number()]) }),
      effect: struct({ a: Schema.Tuple([Schema.String, Schema.Number]) }),
      input: { a: "x" },
    },
    {
      name: "a tuple that is too long",
      core: obj({ a: coreType.Tuple([coreType.String()]) }),
      effect: struct({ a: Schema.Tuple([Schema.String]) }),
      input: { a: ["x", 1] },
    },
    {
      name: "a tuple that is too short",
      core: obj({ a: coreType.Tuple([coreType.String(), coreType.Number()]) }),
      effect: struct({ a: Schema.Tuple([Schema.String, Schema.Number]) }),
      input: { a: ["x"] },
    },
    {
      name: "array items under a filter that reads them",
      core: obj({ a: coreType.Array(coreType.String(), { minItems: 1 }) }),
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

  /** One action on each version, asked the same thing. */
  async function ask({ core, effect, input, method, strict }: Case) {
    resetGlobalRegistry();
    const classic = coreService("probe");
    classic.action({
      name: "go",
      method,
      input: core,
      execute: () => "ok",
    });
    const classicApp = coreTestApp({ services: [classic] });
    const service = defineService("probe");
    service.action({
      name: "go",
      method,
      strict,
      input: effect,
      execute: () => Effect.succeed("ok"),
    });
    const effectApp = effectTestApp({ services: [service] });
    try {
      const results = [];
      for (const { fetch } of [classicApp, effectApp]) {
        const query = new URLSearchParams();
        for (const [key, value] of Object.entries(
          (method ? input : {}) as Record<string, unknown>,
        ))
          for (const item of [value].flat() as string[])
            query.append(key, item);
        const response = await fetch(
          method ? `/api/probe/go?${query}` : "/api/probe/go",
          method
            ? { method }
            : {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(input),
              },
        );
        const { requestId, ...body } = await response.json();
        results.push({
          status: response.status,
          type: response.headers.get("content-type")?.split(";")[0],
          traced: [
            response.headers.get("x-trace-id")?.startsWith("tr_"),
            response.headers.get("x-request-id") === requestId,
          ],
          body,
        });
      }
      return results as [(typeof results)[0], (typeof results)[0]];
    } finally {
      await classicApp.cleanup();
      await effectApp.cleanup();
    }
  }

  for (const item of cases)
    it(`words ${item.name} as core does`, async () => {
      const [classic, effect] = await ask(item);
      expect(classic.status).toBe(400);
      expect(classic.body.errors.length).toBeGreaterThan(0);
      expect(effect).toEqual(classic);
    });

  it("words the one thing core words wrongly: a format core has no checker for", async () => {
    const [classic, effect] = await ask({
      name: "format",
      core: obj({ a: coreType.String({ format: "uuid" }) }),
      effect: struct({ a: Schema.String.check(Schema.isUUID()) }),
      input: { a: "x" },
    });
    // Core: `Unknown format 'uuid'`, which it answers for any value. Effect names the format it checks.
    expect(classic.body.errors).toEqual([
      { path: "/a", message: "Unknown format 'uuid'" },
    ]);
    expect(effect.body.errors).toEqual([
      { path: "/a", message: "Expected string to match 'uuid' format" },
    ]);
    expect({ ...effect.body, errors: 0 }).toEqual({
      ...classic.body,
      errors: 0,
    });
  });

  // Core hides an output failure's errors over HTTP (a bare 500), so they show in-process, on the thrown error.
  const outputCases: [string, any, Schema.Codec<any, any>, unknown][] = [
    [
      "a tuple of the wrong length",
      obj({ a: coreType.Tuple([coreType.String()]) }),
      struct({ a: Schema.Tuple([Schema.String]) }),
      { a: ["x", 1] },
    ],
    [
      "array items of the wrong type under a length bound",
      obj({ a: coreType.Array(coreType.String(), { maxItems: 1 }) }),
      struct({ a: Schema.Array(Schema.String).check(Schema.isMaxLength(1)) }),
      { a: [1, 2] },
    ],
  ];

  for (const [name, core, effect, value] of outputCases)
    it(`words ${name} in an output as core does`, async () => {
      resetGlobalRegistry();
      const classic = coreService("probe");
      const classicGo = classic.action({
        name: "go",
        output: core,
        execute: () => value as any,
      });
      const service = defineService("probe");
      const effectGo = service.action({
        name: "go",
        output: effect,
        execute: () => Effect.succeed(value),
      });
      const failure = await (classicGo as any)().then(
        () => undefined,
        (error: any) => error,
      );
      const flipped: any = await Effect.runPromise(Effect.flip(effectGo.run()));
      const words = ({ errors, status }: any) => ({
        status,
        errors: errors.map(({ path, message }: any) => ({ path, message })),
      });
      expect(failure.status).toBe(500);
      expect(words(flipped)).toEqual(words(failure));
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
    const app = effectTestApp({ services: [service] });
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
    const app = effectTestApp({ services: [service] });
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
  const closed = { additionalProperties: false };
  const nested = coreType.Object({ b: coreType.String() });
  const effectNested = struct({ b: Schema.String });
  const shapes = {
    core: coreType.Object(
      {
        a: coreType.String(),
        n: nested,
        l: coreType.Array(nested),
        o: coreType.Optional(nested),
      },
      closed,
    ),
    effect: struct({
      a: Schema.String,
      n: effectNested,
      l: Schema.Array(effectNested),
      o: Schema.optional(effectNested),
    }),
  };
  const ok = { a: "x", n: { b: "y" }, l: [{ b: "y" }] };

  async function ask(
    input: unknown,
    strict: boolean | "deep" | undefined,
    method?: "GET",
    schemas: { core: any; effect: Schema.Codec<any, any> } = shapes,
  ) {
    resetGlobalRegistry();
    const classic = coreService("probe");
    classic.action({
      name: "go",
      method,
      input: schemas.core,
      execute: ({ input }: any) => input,
    });
    const service = defineService("probe");
    service.action({
      name: "go",
      method,
      strict,
      input: schemas.effect,
      execute: ({ input }) => Effect.succeed(input),
    });
    const apps = [
      coreTestApp({ services: [classic] }),
      effectTestApp({ services: [service] }),
    ];
    try {
      const out = [];
      for (const { fetch } of apps) {
        const response = method
          ? await fetch(
              `/api/probe/go?${new URLSearchParams(input as Record<string, string>)}`,
            )
          : await fetch("/api/probe/go", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(input),
            });
        const { requestId: _id, ...body } = await response.json();
        out.push({ status: response.status, body });
      }
      return out as [(typeof out)[0], (typeof out)[0]];
    } finally {
      for (const app of apps) await app.cleanup();
    }
  }

  it("rejects an extra key at the root the same way", async () => {
    const [classic, effect] = await ask({ ...ok, z: 1 }, true);
    expect(classic.status).toBe(400);
    expect(classic.body.errors).toEqual([
      { path: "/z", message: "Unexpected property" },
    ]);
    expect(effect).toEqual(classic);
  });

  it("accepts an extra key in a nested object, an array item and an optional object", async () => {
    const input = {
      ...ok,
      n: { b: "y", extra: 1 },
      l: [{ b: "y", extra: 1 }],
      o: { b: "y", extra: 1 },
    };
    const [classic, effect] = await ask(input, true);
    expect(classic.status).toBe(200);
    expect(effect.status).toBe(200);
    // Core hands `execute` the body as it came; effect decodes it, so a struct drops what it does not declare.
    expect(classic.body).toEqual(input);
    expect(effect.body).toEqual({
      ...ok,
      o: { b: "y" },
    });
  });

  it("accepts an extra key inside a nullable or union object", async () => {
    const schemas = {
      core: coreType.Object(
        {
          n: coreType.Union([nested, coreType.Null()]),
          u: coreType.Union([nested, coreType.String()]),
        },
        closed,
      ),
      effect: struct({
        n: Schema.NullOr(effectNested),
        u: Schema.Union([effectNested, Schema.String]),
      }),
    };
    const input = { n: { b: "y", extra: 1 }, u: { b: "y", extra: 1 } };
    const [classic, effect] = await ask(input, true, undefined, schemas);
    expect(classic.status).toBe(200);
    expect(effect.status).toBe(200);
    const [rejected, effectRejected] = await ask(
      { ...input, z: 1 },
      true,
      undefined,
      schemas,
    );
    expect(rejected.status).toBe(400);
    expect(effectRejected).toEqual(rejected);
  });

  it("reports no union failure for a nested extra key beside another failure", async () => {
    const schemas = {
      core: coreType.Object(
        { a: coreType.String(), n: coreType.Union([nested, coreType.Null()]) },
        closed,
      ),
      effect: struct({
        a: Schema.String,
        n: Schema.NullOr(effectNested),
      }),
    };
    const [classic, effect] = await ask(
      { a: 1, n: { b: "y", extra: 1 } },
      true,
      undefined,
      schemas,
    );
    expect(classic.status).toBe(400);
    expect(effect).toEqual(classic);
  });

  it("still reports a check on a nested object that an extra key kept from running", async () => {
    const schemas = {
      core: coreType.Object(
        { n: coreType.Object({ a: coreType.Number(), b: coreType.Number() }) },
        closed,
      ),
      effect: struct({
        n: struct({ a: Schema.Number, b: Schema.Number }).check(
          Schema.makeFilter(({ a, b }: { a: number; b: number }) =>
            a < b ? undefined : "a must be below b",
          ),
        ),
      }),
    };
    const [, effect] = await ask(
      { n: { a: 2, b: 1, extra: 1 } },
      true,
      undefined,
      schemas,
    );
    expect(effect.status).toBe(400);
    expect(effect.body.errors).toEqual([
      { path: "/n", message: "a must be below b" },
    ]);
  });

  it("reports only the root's extra keys when nested ones are there too", async () => {
    const [classic, effect] = await ask(
      { ...ok, n: { b: "y", extra: 1 }, z: 1 },
      true,
    );
    expect(classic.status).toBe(400);
    expect(effect).toEqual(classic);
  });

  it("still reports a nested failure that is not an extra key", async () => {
    const [classic, effect] = await ask(
      { ...ok, n: { b: 1, extra: 1 }, z: 1 },
      true,
    );
    expect(classic.status).toBe(400);
    expect(effect).toEqual(classic);
  });

  it("applies to a query the same way", async () => {
    const query = {
      core: coreType.Object({ a: coreType.String() }, closed),
      effect: struct({ a: Schema.String }),
    };
    const [rejected, effectRejected] = await ask(
      { a: "x", b: "1" },
      true,
      "GET",
      query,
    );
    expect(rejected.status).toBe(400);
    expect(effectRejected).toEqual(rejected);
    const [accepted, effectAccepted] = await ask(
      { a: "x" },
      true,
      "GET",
      query,
    );
    expect(accepted.status).toBe(200);
    expect(effectAccepted).toEqual(accepted);
  });

  it('closes every object with strict: "deep", as a core schema that closes each one', async () => {
    const deep = {
      core: coreType.Object(
        { n: coreType.Object({ b: coreType.String() }, closed) },
        closed,
      ),
      effect: struct({ n: effectNested }),
    };
    const input = { n: { b: "y", extra: 1 } };
    const [classic, effect] = await ask(input, "deep", undefined, deep);
    expect(classic.status).toBe(400);
    expect(classic.body.errors).toEqual([
      { path: "/n/extra", message: "Unexpected property" },
    ]);
    expect(effect).toEqual(classic);
  });
});

describe("a body that is not JSON, against core", () => {
  const run = async (
    path: string,
    headers: Record<string, string> = { "content-type": "application/json" },
  ) => {
    resetGlobalRegistry();
    const classic = coreService("probe");
    classic.action({
      name: "go",
      input: coreType.Object({ a: coreType.String() }),
      execute: () => "ok",
    });
    const classicApp = coreTestApp({
      services: [classic],
      endpoints: [{ method: "POST", path: "/raw", handler: () => "ok" }],
    });
    const service = defineService("probe");
    service.action({
      name: "go",
      input: Schema.Struct({ a: Schema.String }),
      execute: () => Effect.succeed("ok"),
    });
    const effectApp = effectTestApp({ services: [service] });
    effectApp.app.endpoint({
      method: "POST",
      path: "/raw",
      handler: () => Effect.succeed("ok"),
    });
    try {
      const results = [];
      for (const { fetch } of [classicApp, effectApp]) {
        const response = await fetch(path, {
          method: "POST",
          headers: { ...headers, "x-request-id": "req_mine" },
          body: "{not json",
        });
        results.push({
          status: response.status,
          type: response.headers.get("content-type")?.split(";")[0],
          ids: [
            response.headers.get("x-trace-id")?.startsWith("tr_"),
            response.headers.get("x-request-id"),
          ],
          body: await response.json(),
        });
      }
      return results as [(typeof results)[0], (typeof results)[0]];
    } finally {
      await classicApp.cleanup();
      await effectApp.cleanup();
    }
  };

  it("answers an action as a ValidationError with the trace headers", async () => {
    const [classic, effect] = await run("/api/probe/go");
    expect(classic).toEqual({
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
    expect(effect).toEqual(classic);
  });

  it("answers a raw endpoint the same", async () => {
    const [classic, effect] = await run("/raw");
    expect(classic.body).toMatchObject({
      name: "ValidationError",
      errors: [{ path: "", message: "Body is not valid JSON" }],
    });
    expect(effect).toEqual(classic);
  });
});

describe("how a body is read, against core", () => {
  const bodies: [string, string | undefined, string][] = [
    ["a JSON null", "application/json", "null"],
    ["JSON under a mixed-case type", "Application/JSON", '{"a":"x"}'],
    ["bad JSON as text/plain", "text/plain", "{bad"],
    ["good JSON as text/plain", "text/plain", '{"a":"x"}'],
    ["bad JSON with no content type", undefined, "{bad"],
    ["an empty body with no content type", undefined, ""],
    ["a form that is not a form", "application/x-www-form-urlencoded", "%%%"],
    ["a form with the field", "application/x-www-form-urlencoded", "a=x"],
  ];
  const targets = [
    "/api/probe/go",
    "/api/probe/opt",
    "/raw",
    "/api/probe/noin",
  ];

  /** `over` "http" sends through a real listener, as a client does: there an empty body reaches the handler as no body. */
  async function ask(
    path: string,
    type: string | undefined,
    body: string | undefined,
    over: "handle" | "http" = "handle",
  ) {
    resetGlobalRegistry();
    const classic = coreService("probe");
    classic.action({
      name: "go",
      input: coreType.Object({ a: coreType.String() }),
      execute: () => "ok",
    });
    classic.action({
      name: "opt",
      input: coreType.Object({ a: coreType.Optional(coreType.String()) }),
      execute: () => "ok",
    });
    classic.action({ name: "noin", execute: () => "ok" });
    classic.action({
      name: "any",
      input: coreType.Unknown(),
      execute: () => "ok",
    });
    const classicApp = coreTestApp({
      services: [classic],
      endpoints: [{ method: "POST", path: "/raw", handler: () => "ok" }],
    });
    const service = defineService("probe");
    service.action({
      name: "go",
      input: Schema.Struct({ a: Schema.String }),
      execute: () => Effect.succeed("ok"),
    });
    service.action({
      name: "opt",
      input: Schema.Struct({ a: Schema.optional(Schema.String) }),
      execute: () => Effect.succeed("ok"),
    });
    service.action({ name: "noin", execute: () => Effect.succeed("ok") });
    service.action({
      name: "any",
      input: Schema.Unknown,
      execute: () => Effect.succeed("ok"),
    });
    const effectApp = effectTestApp({ services: [service] });
    effectApp.app.endpoint({
      method: "POST",
      path: "/raw",
      handler: () => Effect.succeed("ok"),
    });
    const init: RequestInit = {
      method: "POST",
      headers: type ? { "content-type": type } : {},
      ...(body === undefined ? {} : { body }),
    };
    try {
      const results = [];
      for (const { app, fetch } of [classicApp, effectApp]) {
        if (over === "http") app.listen(0);
        const response = await (over === "http"
          ? globalThis.fetch(
              `http://localhost:${app.server!.port}${path}`,
              init,
            )
          : fetch(path, init));
        const { requestId: _id, ...rest } = await response
          .json()
          .catch(() => ({ requestId: undefined }));
        results.push({ status: response.status, body: rest });
      }
      return results as [(typeof results)[0], (typeof results)[0]];
    } finally {
      await classicApp.cleanup();
      await effectApp.cleanup();
    }
  }

  for (const path of targets.slice(0, 3))
    for (const [name, type, body] of bodies)
      it(`reads ${name} for ${path} as core does`, async () => {
        const [classic, effect] = await ask(path, type, body);
        expect(effect).toEqual(classic);
      });

  for (const path of targets)
    for (const type of ["application/json", "Application/JSON"])
      for (const body of [undefined, ""])
        it(`reads ${type} with ${body === undefined ? "no body" : "an empty body"} for ${path} over a real listener as core does`, async () => {
          const [classic, effect] = await ask(path, type, body, "http");
          expect(effect).toEqual(classic);
        });

  for (const [name, type, body] of [
    ["a JSON null", "application/json", "null"],
    ["no body", "application/json", undefined],
    ["an object", "application/json", '{"a":"x"}'],
  ] as const)
    it(`reads ${name} for an input of any value over a real listener as core does`, async () => {
      const [classic, effect] = await ask("/api/probe/any", type, body, "http");
      expect(effect).toEqual(classic);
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
    const app = effectTestApp({ services: [service] });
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
        const [classic, effect] = await ask(path, type, '{"a":"x"}', "http");
        expect(effect).toEqual(classic);
      });

  for (const body of ["a=x&a=y", "a=x"])
    it(`reads the form ${body} for a list as core does`, async () => {
      resetGlobalRegistry();
      const classic = coreService("probe");
      classic.action({
        name: "many",
        input: coreType.Object({ a: coreType.Array(coreType.String()) }),
        execute: (input: any) => input,
      });
      const service = defineService("probe");
      service.action({
        name: "many",
        input: Schema.Struct({ a: Schema.Array(Schema.String) }),
        execute: (input) => Effect.succeed(input),
      });
      const apps = [
        coreTestApp({ services: [classic] }),
        effectTestApp({ services: [service] }),
      ];
      try {
        const [classicBody, effectBody] = await Promise.all(
          apps.map(async ({ fetch }) => {
            const response = await fetch("/api/probe/many", {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body,
            });
            const { requestId: _id, ...rest } = await response.json();
            // Core's success body also carries its context, which has nothing to compare.
            return {
              status: response.status,
              errors: rest.errors,
              input: rest.input ?? rest,
            };
          }),
        );
        expect(effectBody.status).toBe(classicBody.status);
        expect(effectBody.errors).toEqual(classicBody.errors);
        expect(effectBody.input).toMatchObject(classicBody.input);
      } finally {
        for (const app of apps) await app.cleanup();
      }
    });

  it("is the one place the two differ: an action with no input does not read its body", async () => {
    const [classic, effect] = await ask(
      "/api/probe/noin",
      "application/json",
      "{bad",
    );
    expect(classic.status).toBe(400);
    expect(effect.status).toBe(200);
  });
});

describe("createTestApp().fetch, against core", () => {
  it("routes a Request, a URL and a path the same, with and without an init", async () => {
    resetGlobalRegistry();
    const classic = coreService("probe");
    classic.action({
      name: "echo",
      input: coreType.Object({ id: coreType.String() }),
      output: coreType.Object({ id: coreType.String() }),
      execute: ({ input }: any) => ({ id: input.id }),
    });
    const classicApp = coreTestApp({ services: [classic] });
    const service = defineService("probe");
    service.action({
      name: "echo",
      input: Schema.Struct({ id: Schema.String }),
      output: Schema.Struct({ id: Schema.String }),
      execute: ({ input }) => Effect.succeed({ id: input.id }),
    });
    const effectApp = effectTestApp({ services: [service] });
    const post = (body: unknown) => ({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const calls: Array<(fetch: typeof classicApp.fetch) => Promise<Response>> =
      [
        (fetch) => fetch("/api/probe/echo", post({ id: "a" })),
        (fetch) =>
          fetch(new URL("http://localhost/api/probe/echo"), post({ id: "b" })),
        (fetch) =>
          fetch(
            new Request("http://localhost/api/probe/echo", post({ id: "c" })),
          ),
        // An init overrides the Request's own fields, as in `fetch`.
        (fetch) =>
          fetch(
            new Request("http://localhost/api/probe/echo", post({ id: "x" })),
            post({ id: "d" }),
          ),
        (fetch) => fetch(new Request("http://localhost/api/probe/nope")),
      ];
    try {
      const answers = [];
      for (const call of calls) {
        const [classicAnswer, effectAnswer] = await Promise.all(
          [classicApp, effectApp].map(async ({ fetch }) => {
            const response = await call(fetch);
            return [response.status, (await response.text()).slice(0, 80)];
          }),
        );
        expect(effectAnswer).toEqual(classicAnswer!);
        answers.push(classicAnswer);
      }
      expect(answers).toEqual([
        [200, '{"id":"a"}'],
        [200, '{"id":"b"}'],
        [200, '{"id":"c"}'],
        [200, '{"id":"d"}'],
        [404, expect.any(String)],
      ]);
    } finally {
      await classicApp.cleanup();
      await effectApp.cleanup();
    }
  });
});

describe("onResponse and onError, against core", () => {
  const ORIGIN = "https://app.example.com";

  /** The same app on both: what an action, a failure and a plugin's middleware do, with both hooks set. */
  function hooked() {
    resetGlobalRegistry();
    resetEffectRegistry();
    const reported: { classic: string[]; effect: string[] } = {
      classic: [],
      effect: [],
    };
    const report = (side: "classic" | "effect", request: Request, error: any) =>
      reported[side].push(
        `${new URL(request.url).pathname} ${error instanceof Error ? error.message : String(error)}`,
      );
    const hooks = (side: "classic" | "effect") => ({
      requestLogging: false as const,
      cors: { origin: [ORIGIN] },
      onResponse: ({
        headers,
        status,
      }: {
        headers: Headers;
        status: number;
      }) => {
        headers.set("x-frame-options", "DENY");
        headers.append("vary", "Cookie");
        if (status >= 500) headers.set("cache-control", "no-store");
      },
      onError: ({ error, request }: { error: unknown; request: Request }) =>
        void report(side, request, error),
    });
    const classicService = coreService("hooks");
    classicService.action({
      name: "ok",
      execute: () => ({ ok: true }),
    });
    classicService.action({
      name: "boom",
      execute: () => {
        throw new Error("secret");
      },
    });
    classicService.action({
      name: "val",
      input: coreType.Object({ a: coreType.String() }),
      execute: () => ({}),
    });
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
    const classic = coreBrick({
      ...hooks("classic"),
      services: [classicService],
    });
    const effect = track(
      brick({
        ...hooks("effect"),
        onError: ({ error, request }) =>
          Effect.sync(() => void report("effect", request, error)),
        onResponse: (context) =>
          Effect.sync(() => hooks("effect").onResponse(context)),
        services: [service],
      }),
    );
    return { classic, effect, reported };
  }

  /** Every header but the ones that differ per request, and the content type without its charset. */
  const headersOf = (response: Response) =>
    [...response.headers]
      .map(([name, value]) => [
        name,
        name === "content-type" ? value.split(";")[0]! : value,
      ])
      .filter(
        ([name]) =>
          ![
            "x-trace-id",
            "x-request-id",
            "traceparent",
            "content-length",
          ].includes(name),
      )
      .sort(([a], [b]) => a.localeCompare(b));

  it("sets the same headers on every kind of response, and reports the same failures", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { classic, effect, reported } = hooked();
      const requests: [string, string, RequestInit?][] = [
        ["action", "POST /api/hooks/ok"],
        ["invalid", "POST /api/hooks/val", { body: "{}" }],
        ["failed", "POST /api/hooks/boom"],
        ["not found", "GET /nope"],
        ["health", "GET /_health"],
        ["openapi", "GET /openapi.json"],
        ["docs", "GET /docs"],
        [
          "preflight",
          "OPTIONS /api/hooks/ok",
          {
            headers: {
              origin: ORIGIN,
              "access-control-request-method": "POST",
            },
          },
        ],
        ["cors", "POST /api/hooks/ok", { headers: { origin: ORIGIN } }],
      ];
      for (const [name, route, init] of requests) {
        const [method, path] = route.split(" ") as [string, string];
        const request = () =>
          new Request(`http://localhost${path}`, {
            method,
            ...init,
            headers: { "content-type": "application/json", ...init?.headers },
          });
        const [fromEffect, fromClassic] = [
          await effect.handle(request()),
          await classic.handle(request()),
        ];
        expect(headersOf(fromEffect), name).toEqual(headersOf(fromClassic));
        expect(fromEffect.headers.get("x-frame-options"), name).toBe("DENY");
        expect(fromEffect.status, name).toBe(fromClassic.status);
      }
      expect(reported.effect).toEqual(["/api/hooks/boom secret"]);
      expect(reported.classic).toEqual(reported.effect);
    } finally {
      log.mockRestore();
    }
  });
});

describe("an output key set to undefined, against core", () => {
  const post = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  };
  const cases: [string, any, any, any][] = [
    [
      "an optional field",
      coreType.Object({
        name: coreType.String(),
        domain: coreType.Optional(coreType.String()),
      }),
      Schema.Struct({
        name: Schema.String,
        domain: Schema.optional(Schema.String),
      }),
      { name: "a", domain: undefined },
    ],
    [
      "an optionalKey field",
      coreType.Object({ domain: coreType.Optional(coreType.String()) }),
      Schema.Struct({ domain: Schema.optionalKey(Schema.String) }),
      { domain: undefined },
    ],
    [
      "a nested object and an array of objects",
      coreType.Object({
        a: coreType.Object({ b: coreType.Optional(coreType.String()) }),
        list: coreType.Array(
          coreType.Object({ c: coreType.Optional(coreType.Number()) }),
        ),
      }),
      Schema.Struct({
        a: Schema.Struct({ b: Schema.optional(Schema.String) }),
        list: Schema.Array(
          Schema.Struct({ c: Schema.optional(Schema.Number) }),
        ),
      }),
      { a: { b: undefined }, list: [{ c: undefined }, { c: 1 }] },
    ],
    [
      "an explicit null",
      coreType.Object({
        a: coreType.Union([coreType.String(), coreType.Null()]),
        b: coreType.Optional(
          coreType.Union([coreType.String(), coreType.Null()]),
        ),
      }),
      Schema.Struct({
        a: Schema.NullOr(Schema.String),
        b: Schema.optional(Schema.NullOr(Schema.String)),
      }),
      { a: null, b: null },
    ],
    [
      "no output schema",
      undefined,
      undefined,
      { a: undefined, list: [{ b: undefined }] },
    ],
  ];

  for (const [name, core, effect, value] of cases)
    it(`omits it for ${name}`, async () => {
      resetGlobalRegistry();
      const classic = coreService("probe");
      classic.action({ name: "go", output: core, execute: () => value });
      const service = defineService("probe");
      service.action({
        name: "go",
        output: effect,
        execute: () => Effect.succeed(value),
      });
      const classicApp = coreTestApp({ services: [classic] });
      const effectApp = effectTestApp({ services: [service] });
      try {
        const [a, b] = await Promise.all(
          [classicApp, effectApp].map(async ({ fetch }) => {
            const response = await fetch("/api/probe/go", post);
            return [response.status, await response.text()];
          }),
        );
        expect(b).toEqual(a!);
        expect(a![1]).not.toContain("undefined");
      } finally {
        await classicApp.cleanup();
        await effectApp.cleanup();
      }
    });
});

describe("a body over its limit, against core", () => {
  const LIMIT = 100;
  const SECRET = "whsec-wire-secret";
  const hex = (text: string) =>
    new Bun.CryptoHasher("sha256", SECRET).update(text).digest("hex");
  /** A JSON payload of exactly `bytes` bytes. */
  const payload = (bytes: number) => {
    const wrapper = JSON.stringify({ action: "" }).length;
    return JSON.stringify({ action: "a".repeat(bytes - wrapper) });
  };
  /** The same bytes, with no Content-Length: a chunked body is counted as it arrives. */
  const chunked = (text: string, chunk = 16) => {
    const bytes = new TextEncoder().encode(text);
    let offset = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) return controller.close();
        controller.enqueue(bytes.slice(offset, offset + chunk));
        offset += chunk;
      },
    });
  };
  const targets = ["/raw", "/api/hooks/signed"] as const;
  const sizes: [string, number][] = [
    ["under the limit", LIMIT - 1],
    ["exactly at the limit", LIMIT],
    ["one byte over", LIMIT + 1],
    ["far over", LIMIT * 50],
  ];

  async function ask(path: string, size: number, streamed: boolean) {
    resetGlobalRegistry();
    resetEffectRegistry();
    const text = payload(size);
    const request = () =>
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature": hex(text),
        },
        body: streamed ? chunked(text) : text,
        ...(streamed && { duplex: "half" }),
      } as RequestInit);
    const hooks = coreService("hooks");
    hooks.webhook({
      name: "signed",
      verify: coreHmac({ secret: SECRET, header: "x-signature" }),
      input: coreType.Object({ action: coreType.String() }),
      maxBodyBytes: LIMIT,
      replay: false,
      execute: () => {},
    } as never);
    const classicApp = coreTestApp({
      services: [hooks],
      endpoints: [
        {
          method: "POST",
          path: "/raw",
          maxBodyBytes: LIMIT,
          handler: ({ body }: any) => ({ got: JSON.stringify(body).length }),
        },
      ],
    });
    const effectHooks = defineService("hooks");
    effectHooks.webhook({
      name: "signed",
      verify: hmacSignature({ secret: SECRET, header: "x-signature" }),
      input: Schema.Struct({ action: Schema.String }),
      maxBodyBytes: LIMIT,
      replay: false,
      execute: () => Effect.void,
    } as never);
    const effectApp = effectTestApp({ services: [effectHooks] });
    effectApp.app.endpoint({
      method: "POST",
      path: "/raw",
      maxBodyBytes: LIMIT,
      handler: ({ body }) =>
        Effect.succeed({ got: JSON.stringify(body).length }),
    });
    try {
      const results = [];
      for (const { app } of [classicApp, effectApp]) {
        const response = await app.handle(request());
        const {
          requestId: _id,
          traceId: _trace,
          ...rest
        } = await response.json().catch(() => ({}) as Record<string, unknown>);
        results.push({
          status: response.status,
          ids: [
            response.headers.has("x-trace-id"),
            response.headers.has("x-request-id"),
          ],
          body: rest,
        });
      }
      return results as [(typeof results)[0], (typeof results)[0]];
    } finally {
      await classicApp.cleanup();
      await effectApp.cleanup();
    }
  }

  for (const path of targets)
    for (const [name, size] of sizes)
      for (const streamed of [false, true])
        it(`answers ${path} the same for a body ${name}, ${streamed ? "chunked" : "with Content-Length"}`, async () => {
          const [classic, effect] = await ask(path, size, streamed);
          expect(effect).toEqual(classic);
          expect(classic.status).toBe(size > LIMIT ? 413 : 200);
          if (size > LIMIT)
            expect(classic.body).toMatchObject({
              code: "PAYLOAD_TOO_LARGE",
              message: `Request body exceeds ${LIMIT} bytes`,
              status: 413,
            });
        });
});
