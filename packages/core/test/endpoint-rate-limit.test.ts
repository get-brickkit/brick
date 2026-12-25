import { describe, expect, it, spyOn } from "bun:test";
import { Effect } from "effect";
import * as Brick from "../src";
import { endpointPaths } from "../src/endpoints";
import { get, track } from "./helpers";

const storage = () => Brick.Storage({ driver: Brick.memory() });
const byHeader = ({ request }: { request: Request }) =>
  request.headers.get("x-ip") ?? undefined;

function pixel(extra: Partial<Brick.EndpointDefinition> = {}) {
  const calls: string[] = [];
  const endpoint: Brick.EndpointDefinition = {
    method: "GET",
    path: "/px/:id",
    rateLimit: { per: "ip", max: 2, windowMs: 60_000 },
    handler: ({ params }) =>
      Effect.sync(() => {
        calls.push(params.id!);
        return "pixel";
      }),
    ...extra,
  };
  const app = track(
    Brick.App({
      services: [],
      endpoints: [endpoint],
      storage: storage(),
      clientIp: byHeader,
      requestLogging: false,
    }),
  );
  return { app, calls };
}

const hit = (app: ReturnType<typeof pixel>["app"], ip = "1.1.1.1", id = "a") =>
  get(app, `/px/${id}`, { "x-ip": ip });

describe("rateLimit on endpoints", () => {
  it("answers the 429 an action answers, and never runs the handler", async () => {
    const { app, calls } = pixel();
    expect((await hit(app)).status).toBe(200);
    expect((await hit(app)).status).toBe(200);
    const refused = await hit(app);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(refused.headers.get("x-request-id")).toMatch(/.+/);
    expect(await refused.json()).toMatchObject({
      name: "ActionExecutionError",
      code: "RATE_LIMITED",
      status: 429,
      details: { retryAfterSeconds: 60 },
      requestId: expect.any(String),
    });
    expect(calls).toHaveLength(2);
    // Another address has its own window.
    expect((await hit(app, "2.2.2.2")).status).toBe(200);
  });

  it("answers what onRateLimited returns, with the retry time and the request", async () => {
    const seen: unknown[] = [];
    const { app, calls } = pixel({
      onRateLimited: ({ retryAfterSeconds, params, query, request }) => {
        seen.push({ retryAfterSeconds, params, query, url: request.url });
        return new Response("GIF89a", {
          status: 200,
          headers: { "content-type": "image/gif" },
        });
      },
    });
    await hit(app);
    await hit(app);
    const limited = await get(app, "/px/z?utm=1", { "x-ip": "1.1.1.1" });
    expect(limited.status).toBe(200);
    expect(limited.headers.get("content-type")).toBe("image/gif");
    expect(limited.headers.get("x-trace-id")).toMatch(/.+/);
    expect(await limited.text()).toBe("GIF89a");
    expect(seen).toEqual([
      {
        retryAfterSeconds: 60,
        params: { id: "z" },
        query: { utm: "1" },
        url: "http://localhost/px/z?utm=1",
      },
    ]);
    expect(calls).toEqual(["a", "a"]);
  });

  it("can answer a redirect", async () => {
    const { app } = pixel({
      rateLimit: { per: "ip", max: 1, windowMs: 60_000 },
      onRateLimited: () =>
        new Response(null, { status: 302, headers: { location: "/slow" } }),
    });
    await hit(app);
    const limited = await hit(app);
    expect(limited.status).toBe(302);
    expect(limited.headers.get("location")).toBe("/slow");
  });

  it("counts by a per function of the path parameters, before the body is read", async () => {
    const { app, calls } = pixel({
      method: "POST",
      rateLimit: {
        per: ({ input, ctx }) =>
          `${input.params.id}:${Brick.clientAddress(ctx)}`,
        max: 1,
        windowMs: 60_000,
      },
      maxBodyBytes: 4,
    });
    const post = (id: string, body = "") =>
      app.handle(
        new Request(`http://localhost/px/${id}`, {
          method: "POST",
          headers: { "x-ip": "1.1.1.1" },
          body,
        }),
      );
    expect((await post("a")).status).toBe(200);
    expect((await post("b")).status).toBe(200);
    expect((await post("a")).status).toBe(429);
    // Over the body limit, but refused by the limit first.
    expect((await post("a", "too long a body")).status).toBe(429);
    expect(calls).toEqual(["a", "b"]);
  });

  it("applies every limit of a list and skips one whose per returns nothing", async () => {
    const { app } = pixel({
      rateLimit: [
        { per: "ip", max: 5, windowMs: 60_000 },
        { per: ({ input }) => input.params.id, max: 1, windowMs: 60_000 },
        { per: () => undefined, max: 1, windowMs: 60_000 },
      ],
    });
    expect((await hit(app, "1.1.1.1", "a")).status).toBe(200);
    expect((await hit(app, "2.2.2.2", "a")).status).toBe(429);
    expect((await hit(app, "2.2.2.2", "b")).status).toBe(200);
  });

  it("counts in the storage of the service it names", async () => {
    const service = Brick.Service("px", { storage: storage() });
    const endpoint: Brick.EndpointDefinition = {
      method: "GET",
      path: "/own",
      service,
      rateLimit: { per: "ip", max: 1, windowMs: 60_000 },
      handler: () => Effect.succeed("ok"),
    };
    // No app storage: the service's serves it.
    const app = track(
      Brick.App({
        services: [service],
        endpoints: [endpoint],
        clientIp: byHeader,
        requestLogging: false,
      }),
    );
    expect((await get(app, "/own", { "x-ip": "9.9.9.9" })).status).toBe(200);
    expect((await get(app, "/own", { "x-ip": "9.9.9.9" })).status).toBe(429);
  });

  it("works on an endpoint added with app.endpoint()", async () => {
    const app = track(
      Brick.App({
        services: [],
        storage: storage(),
        clientIp: byHeader,
        requestLogging: false,
      }),
    );
    app.endpoint({
      method: "GET",
      path: "/late",
      rateLimit: { per: "ip", max: 1, windowMs: 60_000 },
      handler: () => Effect.succeed("ok"),
    });
    expect((await get(app, "/late", { "x-ip": "1.1.1.1" })).status).toBe(200);
    expect((await get(app, "/late", { "x-ip": "1.1.1.1" })).status).toBe(429);
  });

  it("refuses per actor, since it counts before the middleware", () => {
    const actor: Brick.EndpointDefinition = {
      method: "GET",
      path: "/me",
      // @ts-expect-error an endpoint has no actor, so the type refuses "actor" too
      rateLimit: { per: "actor", max: 1, windowMs: 1000 },
      handler: () => Effect.succeed("ok"),
    };
    expect(() => Brick.App({ services: [], endpoints: [actor] })).toThrow(
      `Endpoint 'GET /me' limits per "actor", but an endpoint's limit counts before its middleware runs`,
    );
    const app = track(Brick.App({ services: [], requestLogging: false }));
    expect(() => app.endpoint(actor)).toThrow('limits per "actor"');
  });

  it("refuses an invalid limit", () => {
    const define = (rateLimit: unknown) => () =>
      Brick.App({
        services: [],
        endpoints: [
          {
            method: "GET",
            path: "/x",
            rateLimit: rateLimit as never,
            handler: () => Effect.succeed("ok"),
          },
        ],
      });
    expect(define({ per: "ip", max: 0, windowMs: 1000 })).toThrow(
      "Endpoint 'GET /x': each rateLimit needs per",
    );
    expect(define([])).toThrow("Endpoint 'GET /x': rateLimit is an empty list");
  });

  it("dies saying what is missing when there is no storage", async () => {
    const app = track(
      Brick.App({
        services: [],
        endpoints: [
          {
            method: "GET",
            path: "/x",
            rateLimit: { per: () => "k", max: 1, windowMs: 1000 },
            handler: () => Effect.succeed("ok"),
          },
        ],
        requestLogging: false,
      }),
    );
    const response = await get(app, "/x");
    expect(response.status).toBe(500);
  });

  it("is described in OpenAPI as a 429 with Retry-After and the error schema", () => {
    const { app } = pixel();
    const [endpoint] = app.listEndpoints();
    const operation = endpointPaths([endpoint!])["/px/{id}"].get;
    expect(operation.responses["429"].headers["Retry-After"]).toBeDefined();
    expect(JSON.stringify(operation.responses["429"].content)).toContain(
      "ErrorEnvelope",
    );
    expect(operation.responses["503"]).toBeUndefined();
    expect(JSON.stringify(operation)).not.toContain("windowMs");
  });

  it("describes the 503 of a limit that rejects, and no 429 where onRateLimited answers in its own format", () => {
    const { app } = pixel({
      rateLimit: {
        per: "ip",
        max: 1,
        windowMs: 1000,
        whenStorageDown: "reject",
      },
      onRateLimited: () => new Response("no"),
    });
    const document = Brick.generateOpenApiSpec({ services: [] });
    const [endpoint] = app.listEndpoints();
    const { responses } = endpointPaths([endpoint!])["/px/{id}"].get;
    expect(document.components.schemas.ErrorEnvelope).toBeDefined();
    expect(responses["429"]).toBeUndefined();
    expect(responses["503"].headers["Retry-After"]).toBeDefined();
    expect(JSON.stringify(responses["503"].content)).toContain(
      "SERVICE_UNAVAILABLE",
    );
  });
});

describe("onRateLimited", () => {
  const over = async (onRateLimited: unknown) => {
    const { app, calls } = pixel({
      rateLimit: { per: "ip", max: 1, windowMs: 60_000 },
      onRateLimited: onRateLimited as never,
    });
    await hit(app);
    const responses = [await hit(app), await hit(app)];
    return { responses, calls };
  };

  it("answers the 429 error, and logs once, when it returns anything but a Response", async () => {
    for (const hook of [
      async () => new Response("late"),
      () => "string",
      () => undefined,
      () => {
        throw new Error("hook bug");
      },
    ]) {
      const error = spyOn(console, "error").mockImplementation(() => {});
      try {
        const { responses, calls } = await over(hook);
        for (const response of responses) {
          expect(response.status).toBe(429);
          expect(response.headers.get("retry-after")).toBe("60");
          expect(await response.json()).toMatchObject({ code: "RATE_LIMITED" });
        }
        expect(calls).toHaveLength(1);
        expect(error).toHaveBeenCalledTimes(1);
        expect(error.mock.calls[0]?.join(" ")).toContain("onRateLimited");
      } finally {
        error.mockRestore();
      }
    }
  });

  it("is a type error to give it an async function", () => {
    // @ts-expect-error a promise is not a Response
    const hook: Brick.EndpointDefinition["onRateLimited"] = async () =>
      new Response("late");
    expect(hook).toBeDefined();
  });

  it("is refused at mount without a rateLimit", () => {
    const orphan = {
      method: "GET",
      path: "/x",
      onRateLimited: () => new Response("no"),
      handler: () => Effect.succeed("ok"),
    } satisfies Brick.EndpointDefinition;
    expect(() => Brick.App({ services: [], endpoints: [orphan] })).toThrow(
      "Endpoint 'GET /x' sets onRateLimited but no rateLimit",
    );
    const app = track(Brick.App({ services: [], requestLogging: false }));
    expect(() => app.endpoint(orphan)).toThrow(
      "onRateLimited but no rateLimit",
    );
  });

  it("keeps the trace headers of the server on a custom answer, over its own", async () => {
    const { app } = pixel({
      rateLimit: { per: "ip", max: 1, windowMs: 60_000 },
      onRateLimited: () =>
        new Response("no", {
          status: 200,
          headers: { "x-trace-id": "mine", "x-request-id": "mine" },
        }),
    });
    await hit(app);
    const limited = await get(app, "/px/a", {
      "x-ip": "1.1.1.1",
      "x-request-id": "req-7",
    });
    expect(limited.headers.get("x-request-id")).toBe("req-7");
    expect(limited.headers.get("x-trace-id")).not.toBe("mine");
    expect(limited.headers.get("x-trace-id")).toMatch(/.+/);
  });
});

describe("rateLimit on endpoints, edge cases", () => {
  it("does not let HEAD reach the handler or count", async () => {
    const { app, calls } = pixel();
    const head = await app.handle(
      new Request("http://localhost/px/a", {
        method: "HEAD",
        headers: { "x-ip": "1.1.1.1" },
      }),
    );
    expect(head.status).toBe(404);
    expect(calls).toHaveLength(0);
    expect((await hit(app)).status).toBe(200);
    expect((await hit(app)).status).toBe(200);
  });

  it("warns once when a per ip limit finds no address, and does not limit", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const calls: string[] = [];
      const app = track(
        Brick.App({
          services: [],
          endpoints: [
            {
              method: "GET",
              path: "/noaddr",
              rateLimit: { per: "ip", max: 1, windowMs: 60_000 },
              handler: () => Effect.sync(() => void calls.push("x")),
            },
          ],
          storage: storage(),
          requestLogging: false,
        }),
      );
      for (let i = 0; i < 3; i++)
        expect((await get(app, "/noaddr")).status).toBe(200);
      expect(calls).toHaveLength(3);
      const lines = warn.mock.calls.filter(([line]) =>
        String(line).includes("no client address"),
      );
      expect(lines).toHaveLength(1);
      expect(String(lines[0]?.[0])).toContain("endpoint 'GET /noaddr'");
    } finally {
      warn.mockRestore();
    }
  });

  it("serves a count limit from memory and refuses a reject limit that follows it, while the storage is down", async () => {
    const inner = Brick.memory();
    let down = false;
    const flaky = Brick.Storage({
      driver: {
        ...inner,
        increment: (key, ttlMs) =>
          down
            ? Promise.reject(
                new Brick.StorageUnavailableError({ message: "down" }),
              )
            : inner.increment(key, ttlMs),
      },
    });
    const mixed = track(
      Brick.App({
        services: [],
        endpoints: [
          {
            method: "GET",
            path: "/mixed",
            rateLimit: [
              { per: () => "a", max: 1, windowMs: 60_000 },
              {
                per: () => "b",
                max: 5,
                windowMs: 60_000,
                whenStorageDown: "reject",
              },
            ],
            handler: () => Effect.succeed("ok"),
          },
        ],
        storage: flaky,
        requestLogging: false,
      }),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await get(mixed, "/mixed")).status).toBe(200);
      down = true;
      // The count limit is served from memory, the reject limit behind it refuses.
      const refused = await get(mixed, "/mixed");
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe("1");
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
});
