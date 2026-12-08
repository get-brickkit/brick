import { describe, expect, it, spyOn } from "bun:test";
import { Context, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  RateLimited,
  StorageUnavailableError,
  Unauthorized,
  defineMiddleware,
  toWireError,
  brick,
  clientAddress,
  defineService,
  defineStorage,
  generateOpenApiSpec,
  memory,
  type AnyService,
  type BrickApp,
  type RateLimits,
  type StandardError,
} from "../src";
import { markAddressSource } from "../src/rate-limit";
import { TestApp } from "../src/testing";
import { get, postJson, track } from "./helpers";

const Login = Schema.Struct({ email: Schema.String });

const memoryStorage = () => defineStorage({ driver: memory() });

function limited(
  rateLimit: RateLimits,
  extra: object = {},
  options: { storage?: ReturnType<typeof memoryStorage> } = {},
) {
  const service = defineService("auth", options);
  const action = service.action({
    name: "login",
    input: Login,
    rateLimit: rateLimit as any,
    execute: () => Effect.succeed({ ok: true }),
    ...extra,
  });
  return { service, action };
}

const serve = (
  service: AnyService,
  options: Partial<Parameters<typeof brick>[0]> = {},
) =>
  track(
    brick({
      services: [service],
      storage: memoryStorage(),
      requestLogging: false,
      ...options,
    }),
  );

const login = (app: BrickApp, email = "a@b.c", headers = {}) =>
  postJson(app, "/api/auth/login", { email }, headers);

describe("rate limits", () => {
  it("refuses the call after max with 429, Retry-After and the error envelope", async () => {
    const { service } = limited({ per: () => "k", max: 3, windowMs: 60_000 });
    const app = serve(service);
    for (let i = 0; i < 3; i++) expect((await login(app)).status).toBe(200);
    const refused = await login(app);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(await refused.json()).toMatchObject({
      name: "ActionExecutionError",
      code: "RATE_LIMITED",
      status: 429,
      details: { retryAfterSeconds: 60 },
      requestId: expect.any(String),
    });
  });

  it("lets calls through again once the window ends", async () => {
    const { service } = limited({ per: () => "k", max: 1, windowMs: 200 });
    const app = serve(service);
    expect((await login(app)).status).toBe(200);
    const refused = await login(app);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("1");
    await Bun.sleep(250);
    expect((await login(app)).status).toBe(200);
  });

  it("refuses at the first entry over its max", async () => {
    const { service } = limited([
      { per: () => "k", max: 1, windowMs: 60_000 },
      { per: () => "k", max: 1, windowMs: 3_600_000 },
    ]);
    const app = serve(service);
    expect((await login(app)).status).toBe(200);
    const refused = await login(app);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
  });

  it("lets exactly max of many concurrent calls through", async () => {
    const { service } = limited({ per: () => "k", max: 5, windowMs: 60_000 });
    const app = serve(service);
    const statuses = await Promise.all(
      Array.from({ length: 40 }, () => login(app).then((r) => r.status)),
    );
    expect(statuses.filter((status) => status === 200)).toHaveLength(5);
    expect(statuses.filter((status) => status === 429)).toHaveLength(35);
  });

  it("hashes a key part longer than 128 characters, and still tells keys apart", async () => {
    const { service } = limited({
      per: ({ input }) => input.email,
      max: 1,
      windowMs: 60_000,
    });
    const app = serve(service);
    const long = (tail: string) => "x".repeat(200) + tail;
    expect((await login(app, long("a"))).status).toBe(200);
    expect((await login(app, long("b"))).status).toBe(200);
    expect((await login(app, long("a"))).status).toBe(429);
  });

  it("does not count a malformed call, and counts one a guard refuses", async () => {
    const { service } = limited(
      { per: () => "k", max: 2, windowMs: 60_000 },
      { guard: () => Effect.fail(new Unauthorized({ message: "no" })) },
    );
    const app = serve(service);
    for (let i = 0; i < 5; i++)
      expect((await postJson(app, "/api/auth/login", {})).status).toBe(400);
    expect((await login(app)).status).toBe(401);
    expect((await login(app)).status).toBe(401);
    expect((await login(app)).status).toBe(429);
  });

  it("keys by the custom function, and skips the limit when it returns null or undefined", async () => {
    const { service } = limited({
      per: ({ input }) =>
        input.email === "skip"
          ? null
          : input.email === "none"
            ? undefined
            : input.email,
      max: 1,
      windowMs: 60_000,
    });
    const app = serve(service);
    expect((await login(app, "a")).status).toBe(200);
    expect((await login(app, "b")).status).toBe(200);
    expect((await login(app, "a")).status).toBe(429);
    for (let i = 0; i < 3; i++) {
      expect((await login(app, "skip")).status).toBe(200);
      expect((await login(app, "none")).status).toBe(200);
    }
  });

  it("keeps keys with separators and newlines apart, and each action and entry apart", async () => {
    const service = defineService("auth");
    const per = ({ input }: { input: { readonly email: string } }) =>
      input.email;
    for (const name of ["login", "login:0"])
      service.action({
        name,
        // `login:0` reads `:0` as a path parameter, an input key that Login does not declare.
        strict: false,
        input: Login,
        rateLimit: [
          { per, max: 1, windowMs: 60_000 },
          { per, max: 1, windowMs: 60_000 },
        ],
        execute: () => Effect.succeed({ ok: true }),
      });
    const app = serve(service);
    for (const email of ["a:b", "a", "b", "a\nb", 'a","b', "a\\", "0"])
      expect((await login(app, email)).status).toBe(200);
    expect((await login(app, "1:x")).status).toBe(200);
    expect(
      (await postJson(app, "/api/auth/login:0", { email: "x" })).status,
    ).toBe(200);
    expect(
      (await postJson(app, "/api/auth/login:0", { email: "a:b" })).status,
    ).toBe(200);
    expect((await login(app, "a:b")).status).toBe(429);
  });

  it("an app can refuse a call itself with RateLimited", async () => {
    const service = defineService("auth");
    service.action({
      name: "login",
      execute: () =>
        Effect.fail(new RateLimited({ details: { retryAfterSeconds: 7 } })),
    });
    const refused = await postJson(serve(service), "/api/auth/login");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("7");
    expect((await refused.json()).message).toBe("Too Many Requests");
  });

  it("counts in-process calls with a custom key", async () => {
    const { action } = limited(
      { per: () => "k", max: 1, windowMs: 60_000 },
      {},
      { storage: memoryStorage() },
    );
    const refused = await Effect.runPromise(
      Effect.gen(function* () {
        yield* action.run({ email: "a" });
        return yield* Effect.flip(action.run({ email: "a" }));
      }),
    );
    expect(toWireError(refused)).toMatchObject({
      code: "RATE_LIMITED",
      status: 429,
    });
  });
  it("times the window on the Effect clock, so TestClock moves it", async () => {
    const { service, action } = limited({
      per: () => "k",
      max: 1,
      windowMs: 60_000,
    });
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* action.run({ email: "a" });
        const refused = yield* Effect.flip(action.run({ email: "a" }));
        yield* TestClock.adjust("59 seconds");
        const stillRefused = yield* Effect.flip(action.run({ email: "a" }));
        yield* TestClock.adjust("1 second");
        const after = yield* action.run({ email: "a" });
        return { refused, stillRefused, after };
      }).pipe(
        Effect.provide(
          TestApp.layer({ services: [service], storage: memoryStorage() }),
        ),
      ),
    );
    expect(toWireError(outcome.refused).details).toEqual({
      retryAfterSeconds: 60,
    });
    expect(toWireError(outcome.stillRefused).details).toEqual({
      retryAfterSeconds: 1,
    });
    expect(outcome.after).toEqual({ ok: true });
  });
});

describe('per: "ip"', () => {
  const listen = (
    service: AnyService,
    options: Partial<Parameters<typeof brick>[0]> = {},
  ) => {
    const app = serve(service, options);
    const { port } = app.listen(0);
    return (headers: Record<string, string> = {}) =>
      fetch(`http://localhost:${port}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ email: "a@b.c" }),
      });
  };

  it("counts by the socket peer, and never by X-Forwarded-For", async () => {
    const { service } = limited({ per: "ip", max: 2, windowMs: 60_000 });
    const call = listen(service);
    expect((await call({ "x-forwarded-for": "1.1.1.1" })).status).toBe(200);
    expect((await call({ "x-forwarded-for": "2.2.2.2" })).status).toBe(200);
    expect((await call({ "x-forwarded-for": "3.3.3.3" })).status).toBe(429);
  });

  it("counts by the address clientIp returns", async () => {
    const { service } = limited({ per: "ip", max: 1, windowMs: 60_000 });
    const peers: (string | undefined)[] = [];
    const call = listen(service, {
      clientIp: ({ request, peer }) => {
        peers.push(peer);
        return request.headers.get("fly-client-ip") ?? peer;
      },
    });
    expect((await call({ "fly-client-ip": "1.1.1.1" })).status).toBe(200);
    expect((await call({ "fly-client-ip": "2.2.2.2" })).status).toBe(200);
    expect((await call({ "fly-client-ip": "1.1.1.1" })).status).toBe(429);
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(429);
    expect(peers[0]).toMatch(/^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/);
  });

  it("counts by clientIp through app.handle, where there is no peer", async () => {
    const { service } = limited({ per: "ip", max: 1, windowMs: 60_000 });
    const peers: (string | undefined)[] = [];
    const app = serve(service, {
      clientIp: ({ request, peer }) => {
        peers.push(peer);
        return request.headers.get("fly-client-ip") ?? undefined;
      },
    });
    const via = { "fly-client-ip": "1.1.1.1" };
    expect((await login(app, "a", via)).status).toBe(200);
    expect((await login(app, "a", via)).status).toBe(429);
    expect((await login(app)).status).toBe(200);
    expect((await login(app)).status).toBe(200);
    expect(peers).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("is skipped without an address: in-process, and through app.handle", async () => {
    const { service, action } = limited(
      { per: "ip", max: 1, windowMs: 60_000 },
      {},
      { storage: memoryStorage() },
    );
    const app = serve(service);
    for (let i = 0; i < 3; i++) {
      expect((await login(app)).status).toBe(200);
      expect(await Effect.runPromise(action.run({ email: "a" }))).toEqual({
        ok: true,
      });
    }
  });

  it("fails the call when clientIp returns anything but a non-empty string or undefined", async () => {
    const { service } = limited({ per: "ip", max: 5, windowMs: 60_000 });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const bad of ["", 7, Promise.resolve("1.1.1.1")]) {
        const app = serve(service, { clientIp: (() => bad) as never });
        expect((await login(app)).status).toBe(500);
      }
    } finally {
      log.mockRestore();
    }
  });

  it("counts every spelling of an address, an IPv6 /64 and a mapped or NAT64 IPv4 address as one", () => {
    const at = (address: string) => {
      const request = new Request("http://x");
      markAddressSource(request, { clientIp: () => address });
      return clientAddress({ request });
    };
    expect(at("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(at("::ffff:102:304")).toBe("1.2.3.4");
    expect(at("64:ff9b::1.2.3.4")).toBe("1.2.3.4");
    expect(at("2001:DB8:0:1::5")).toBe(at("2001:db8:0:1:0:0:0:9"));
    expect(at("2001:db8:0:1::5")).not.toBe(at("2001:db8:0:2::5"));
    expect(at("fe80::1%eth0")).toBe(at("fe80::1"));
  });
});

describe('per: "actor"', () => {
  class Actor extends Context.Service<Actor, { id: string | null }>()(
    "test/Actor",
  ) {}
  // An anonymous caller is an actor without an id, so it has no identity and counts by IP.
  const Caller = defineMiddleware({
    provides: Actor,
    resolve: ({ request }) =>
      Effect.succeed({ id: request.headers.get("x-user") }),
    identity: (actor) => (actor.id ? { id: actor.id, tenant: "acme" } : null),
  });
  const crm = (storage?: ReturnType<typeof memoryStorage>) =>
    defineService("crm", {
      ...(storage && { storage }),
      middleware: [Caller],
    });

  it("counts each actor apart, and an anonymous caller by IP", async () => {
    const service = crm();
    service.action({
      name: "export",
      rateLimit: { per: "actor", max: 1, windowMs: 60_000 },
      execute: () => Effect.succeed("ok"),
    });
    const app = track(
      brick({
        services: [service],
        storage: memoryStorage(),
        requestLogging: false,
      }),
    );
    const { port } = app.listen(0);
    const call = (user?: string) =>
      fetch(`http://localhost:${port}/api/crm/export`, {
        method: "POST",
        headers: user ? { "x-user": user } : {},
      });
    expect((await call("u1")).status).toBe(200);
    expect((await call("u2")).status).toBe(200);
    expect((await call("u1")).status).toBe(429);
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(429);
    expect((await call("::1")).status).toBe(200);
    expect((await call("127.0.0.1")).status).toBe(200);
  });

  it("keys a per function by the call itself, counting before the middleware", async () => {
    const service = crm();
    service.action({
      name: "export",
      rateLimit: {
        per: ({ ctx }) => ctx.request.headers.get("x-user"),
        max: 1,
        windowMs: 60_000,
      },
      execute: () => Effect.succeed("ok"),
    });
    const app = track(
      brick({
        services: [service],
        storage: memoryStorage(),
        requestLogging: false,
      }),
    );
    const call = (user?: string) =>
      postJson(app, "/api/crm/export", {}, user ? { "x-user": user } : {});
    expect((await call("u1")).status).toBe(200);
    expect((await call("u1")).status).toBe(429);
    // No header: the function returned null, so the call is not limited.
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(200);
  });

  it("counts in-process calls by the ctx's user", async () => {
    const service = crm(memoryStorage());
    const exportAll = service.action({
      name: "export",
      rateLimit: { per: "actor", max: 2, windowMs: 60_000 },
      execute: () => Effect.succeed("ok"),
    });
    const ctx = {
      request: new Request("http://x", { headers: { "x-user": "u1" } }),
    };
    // The middleware resolves the actor from ctx.request, so no Actor is needed in R.
    const call = () =>
      exportAll.run(undefined, ctx) as Effect.Effect<string, StandardError>;
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* call();
        const second = yield* call();
        const refused = yield* Effect.flip(call());
        return { first, second, refused };
      }),
    );
    expect(outcome).toMatchObject({ first: "ok", second: "ok" });
    expect(toWireError(outcome.refused)).toMatchObject({
      code: "RATE_LIMITED",
      status: 429,
    });
  });
});

describe("rate limits at startup", () => {
  it("counts in the service's own storage when the app has none", async () => {
    const { service } = limited(
      { per: () => "k", max: 1, windowMs: 60_000 },
      {},
      { storage: memoryStorage() },
    );
    const app = serve(service, { storage: undefined });
    expect((await login(app)).status).toBe(200);
    expect((await login(app)).status).toBe(429);
  });

  it("fails the call, naming what is missing, when neither the service nor the app has a storage", async () => {
    const { service } = limited({ per: () => "k", max: 1, windowMs: 1000 });
    const app = serve(service, { storage: undefined });
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await login(app)).status).toBe(500);
      expect(error.mock.calls.flat().join(" ")).toContain(
        `Action 'login' of service "auth", which declares rateLimit, needs a key-value storage`,
      );
    } finally {
      error.mockRestore();
    }
  });

  it('refuses per: "actor" on a service without identity', () => {
    expect(() =>
      defineService("anon").action({
        name: "export",
        rateLimit: { per: "actor", max: 1, windowMs: 1000 },
        execute: () => Effect.succeed("ok"),
      }),
    ).toThrow(
      `Service "anon": action 'export' limits per "actor", but no middleware of the service declares an identity`,
    );
  });

  it("refuses a limit without a positive integer max and windowMs, or a known per", () => {
    const define = (rateLimit: unknown) => () =>
      defineService("s").action({
        name: "x",
        rateLimit: rateLimit as never,
        execute: () => Effect.succeed(1),
      });
    for (const bad of [
      { per: "ip", max: 0, windowMs: 1000 },
      { per: "ip", max: 1.5, windowMs: 1000 },
      { per: "ip", max: 1, windowMs: 0 },
      { per: "user", max: 1, windowMs: 1000 },
    ])
      expect(define(bad)).toThrow("each rateLimit needs per");
  });

  it("refuses an empty list", () => {
    expect(() =>
      defineService("s").action({
        name: "x",
        rateLimit: [],
        execute: () => Effect.succeed(1),
      }),
    ).toThrow("rateLimit is an empty list");
  });
});

describe("rate limits while the storage is down", () => {
  function flaky() {
    const inner = memory();
    const state = { down: false };
    const storage = defineStorage({
      driver: {
        ...inner,
        increment: (key, ttlMs) =>
          state.down
            ? Promise.reject(new StorageUnavailableError({ message: "down" }))
            : inner.increment(key, ttlMs),
      },
    });
    return { state, storage };
  }

  it("counts in process memory and warns once", async () => {
    const { state, storage } = flaky();
    const { service } = limited({ per: () => "k", max: 2, windowMs: 60_000 });
    const app = serve(service, { storage });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await login(app)).status).toBe(200);
      state.down = true;
      expect((await login(app)).status).toBe(200);
      expect((await login(app)).status).toBe(200);
      expect((await login(app)).status).toBe(429);
      expect(
        warn.mock.calls.filter(([line]) =>
          String(line).includes("storage is unavailable"),
        ),
      ).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses an action with 503 when its limit says whenStorageDown: reject", async () => {
    const { state, storage } = flaky();
    const { service } = limited({
      per: () => "k",
      max: 2,
      windowMs: 60_000,
      whenStorageDown: "reject",
    });
    const app = serve(service, { storage });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await login(app)).status).toBe(200);
      state.down = true;
      for (let i = 0; i < 3; i++) {
        const refused = await login(app);
        expect(refused.status).toBe(503);
        expect(await refused.json()).toMatchObject({
          code: "SERVICE_UNAVAILABLE",
          status: 503,
          message: "Rate limit storage is unavailable; retry later",
        });
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("lets a reject limit use the storage again once the probe is due, without a quiet period or another request", async () => {
    const { state, storage } = flaky();
    const { service, action } = limited({
      per: () => "k",
      max: 100,
      windowMs: 600_000,
      whenStorageDown: "reject",
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const run = Effect.map(
            Effect.exit(action.run({ email: "a" })),
            (exit) => exit._tag === "Success",
          );
          const first = yield* run;
          state.down = true;
          const down = yield* run;
          // The storage is back, but the probe is not due yet: still refused, cheaply.
          state.down = false;
          yield* TestClock.adjust("500 millis");
          const early = yield* run;
          // Due: the call tries the storage itself and is served.
          yield* TestClock.adjust("600 millis");
          const recovered = yield* run;
          // And the next one needs no wait.
          const next = yield* run;
          // Down again: a due probe that fails refuses, and the next one waits for the next probe.
          state.down = true;
          yield* TestClock.adjust("5 seconds");
          const failed = yield* run;
          state.down = false;
          const waiting = yield* run;
          yield* TestClock.adjust("1 second");
          const back = yield* run;
          return { first, down, early, recovered, next, failed, waiting, back };
        }).pipe(
          Effect.provide(TestApp.layer({ services: [service], storage })),
        ),
      );
      expect(outcome).toEqual({
        first: true,
        down: false,
        early: false,
        recovered: true,
        next: true,
        failed: false,
        waiting: false,
        back: true,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("answers a rejected call with Retry-After, and neither logs it nor gives it to onError, while a real 5xx still is", async () => {
    const { state, storage } = flaky();
    const { service } = limited({
      per: () => "k",
      max: 5,
      windowMs: 60_000,
      whenStorageDown: "reject",
    });
    service.action({
      name: "broken",
      input: Login,
      execute: () => Effect.die(new Error("boom")),
    });
    const reported: unknown[] = [];
    const app = serve(service, {
      storage,
      onError: ({ error }: { error: unknown }) =>
        Effect.sync(() => void reported.push(error)),
    } as never);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      state.down = true;
      for (let i = 0; i < 5; i++) {
        const refused = await login(app);
        expect(refused.status).toBe(503);
        expect(refused.headers.get("retry-after")).toBe("1");
        expect(await refused.json()).toMatchObject({
          details: { retryAfterSeconds: 1 },
        });
      }
      expect(reported).toHaveLength(0);
      expect(error).not.toHaveBeenCalled();
      expect(
        warn.mock.calls.filter(([line]) =>
          String(line).includes("storage is unavailable"),
        ),
      ).toHaveLength(1);
      expect(
        (await postJson(app, "/api/auth/broken", { email: "a" })).status,
      ).toBe(500);
      expect(reported).toHaveLength(1);
      expect(error).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("decides per limit: one that counts keeps serving beside one that rejects", async () => {
    const { state, storage } = flaky();
    const { service } = limited([
      { per: () => "a", max: 5, windowMs: 60_000 },
      { per: () => "b", max: 5, windowMs: 60_000, whenStorageDown: "reject" },
    ]);
    const lenient = limited({ per: () => "a", max: 5, windowMs: 60_000 });
    const app = serve(service, { storage });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      state.down = true;
      expect((await login(app)).status).toBe(503);
      const open = serve(lenient.service, { storage });
      expect((await login(open)).status).toBe(200);
    } finally {
      warn.mockRestore();
    }
  });

  it("serves an endpoint on in-memory counts by default, and refuses it with 503 on request", async () => {
    const { state, storage } = flaky();
    const endpoint = (path: string, whenStorageDown?: "count" | "reject") => ({
      method: "GET" as const,
      path,
      rateLimit: {
        per: () => "k",
        max: 1,
        windowMs: 60_000,
        ...(whenStorageDown && { whenStorageDown }),
      },
      onRateLimited: () => new Response("limited", { status: 202 }),
      handler: () => Effect.succeed("ok"),
    });
    const app = track(
      brick({
        services: [],
        endpoints: [endpoint("/open"), endpoint("/strict", "reject")],
        storage,
        requestLogging: false,
      }),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      state.down = true;
      expect((await get(app, "/open")).status).toBe(200);
      // Counted in memory: over its max, it gets the custom answer.
      expect((await get(app, "/open")).status).toBe(202);
      // A rejected request is not a limited one: the 503 error, not onRateLimited.
      const refused = await get(app, "/strict");
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({
        code: "SERVICE_UNAVAILABLE",
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("is described in OpenAPI with a 503 when a limit rejects", () => {
    const { service } = limited({
      per: "ip",
      max: 1,
      windowMs: 1000,
      whenStorageDown: "reject",
    });
    const spec = generateOpenApiSpec({ services: [service] });
    expect(spec.paths["/api/auth/login"].post.responses["503"]).toBeDefined();
  });

  it("refuses a whenStorageDown that is neither count nor reject", () => {
    expect(
      () =>
        limited({
          per: "ip",
          max: 1,
          windowMs: 1000,
          whenStorageDown: "ignore" as never,
        }).service,
    ).toThrow("whenStorageDown");
  });
});

describe("rate limits elsewhere", () => {
  it("is described in OpenAPI, without its key", () => {
    const { service } = limited({ per: "ip", max: 1, windowMs: 1000 });
    const spec = generateOpenApiSpec({ services: [service] });
    const operation = spec.paths["/api/auth/login"].post;
    expect(operation.responses["429"].headers["Retry-After"]).toBeDefined();
    expect(JSON.stringify(spec)).not.toContain("windowMs");
  });
});
