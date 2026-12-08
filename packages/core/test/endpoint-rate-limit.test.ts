import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  brick,
  clientAddress,
  defineService,
  defineStorage,
  memory,
  type EndpointDefinition,
} from "../src";
import { endpointPaths } from "../src/endpoints";
import { get, track } from "./helpers";

const storage = () => defineStorage({ driver: memory() });
const byHeader = ({ request }: { request: Request }) =>
  request.headers.get("x-ip") ?? undefined;

function pixel(extra: Partial<EndpointDefinition> = {}) {
  const calls: string[] = [];
  const endpoint: EndpointDefinition = {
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
    brick({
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
        per: ({ input, ctx }) => `${input.params.id}:${clientAddress(ctx)}`,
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
    const service = defineService("px", { storage: storage() });
    const endpoint: EndpointDefinition = {
      method: "GET",
      path: "/own",
      service,
      rateLimit: { per: "ip", max: 1, windowMs: 60_000 },
      handler: () => Effect.succeed("ok"),
    };
    // No app storage: the service's serves it.
    const app = track(
      brick({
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
      brick({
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

  it("refuses per actor, since an endpoint runs no middleware", () => {
    const actor = {
      method: "GET",
      path: "/me",
      rateLimit: { per: "actor", max: 1, windowMs: 1000 },
      handler: () => Effect.succeed("ok"),
    } satisfies EndpointDefinition;
    expect(() => brick({ services: [], endpoints: [actor] })).toThrow(
      `Endpoint 'GET /me' limits per "actor", but an endpoint runs no middleware`,
    );
    const app = track(brick({ services: [], requestLogging: false }));
    expect(() => app.endpoint(actor)).toThrow('limits per "actor"');
  });

  it("refuses an invalid limit", () => {
    const define = (rateLimit: unknown) => () =>
      brick({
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
      brick({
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

  it("is described in OpenAPI as a 429 with Retry-After", () => {
    const { app } = pixel();
    const [endpoint] = app.listEndpoints();
    const operation = endpointPaths([endpoint!])["/px/{id}"].get;
    expect(operation.responses["429"].headers["Retry-After"]).toBeDefined();
    expect(JSON.stringify(operation)).not.toContain("windowMs");
  });
});
