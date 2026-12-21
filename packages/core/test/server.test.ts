import { expect, it } from "bun:test";
import { Context, Effect, Layer, Schema } from "effect";
import * as Brick from "../src";
import { get, postJson, track } from "./helpers";

const Deal = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  amount: Schema.Number,
});

function deals() {
  const store: (typeof Deal.Type)[] = [];
  const service = Brick.Service("deals");
  service.action({
    name: "createDeal",
    input: Schema.Struct({
      title: Schema.String.check(Schema.isMinLength(3)),
      amount: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
    output: Deal,
    execute: ({ input }) =>
      Effect.sync(() => {
        const deal = { id: `deal_${store.length + 1}`, ...input };
        store.push(deal);
        return deal;
      }),
  });
  service.action({
    name: "listDeals",
    method: "GET",
    input: Schema.Struct({
      min: Schema.optional(Schema.Number),
      open: Schema.optional(Schema.Boolean),
      ids: Schema.optional(Schema.Array(Schema.String)),
    }),
    output: Schema.Struct({ deals: Schema.Array(Deal), query: Schema.Unknown }),
    execute: ({ input }) =>
      Effect.succeed({
        deals: store.filter((deal) => deal.amount >= (input.min ?? 0)),
        query: input,
      }),
  });
  return service;
}

it("serves POST and GET actions with the success body and error JSON of core", async () => {
  const app = track(Brick.App({ services: [deals()], requestLogging: false }));

  const health = await get(app, "/_health");
  expect(health.status).toBe(200);
  expect((await health.json()).status).toBe("ok");

  const created = await postJson(app, "/api/deals/create-deal", {
    title: "Enterprise License",
    amount: 50000,
  });
  expect(created.status).toBe(200);
  expect(await created.json()).toEqual({
    id: "deal_1",
    title: "Enterprise License",
    amount: 50000,
  });
  expect(created.headers.get("x-trace-id")).toMatch(/.+/);
  await postJson(app, "/api/deals/create-deal", { title: "Small", amount: 5 });

  const invalid = await postJson(app, "/api/deals/create-deal", {
    title: "Bad Deal",
    amount: -10,
  });
  expect(invalid.status).toBe(400);
  const body = await invalid.json();
  expect(body).toMatchObject({
    name: "ValidationError",
    code: "VALIDATION_FAILED",
    status: 400,
    errors: [{ path: "/amount", message: expect.any(String) }],
    requestId: expect.stringMatching(/^req_/),
  });

  const listed = await get(
    app,
    "/api/deals/list-deals?min=100&open=true&ids=a&ids=b",
  );
  expect(listed.status).toBe(200);
  const list = await listed.json();
  expect(list.deals).toHaveLength(1);
  expect(list.query).toEqual({ min: 100, open: true, ids: ["a", "b"] });

  const badQuery = await get(app, "/api/deals/list-deals?min=lots");
  expect(badQuery.status).toBe(400);
  expect((await badQuery.json()).errors[0].path).toBe("/min");
});

it("answers a missing body, a body that is not JSON, and an unknown route", async () => {
  const app = track(Brick.App({ services: [deals()], requestLogging: false }));
  const empty = await app.handle(
    new Request("http://localhost/api/deals/create-deal", { method: "POST" }),
  );
  expect(empty.status).toBe(400);
  // One issue per absent key.
  expect((await empty.json()).errors).toEqual([
    { path: "/title", message: "Expected required property" },
    { path: "/amount", message: "Expected required property" },
  ]);

  const broken = await app.handle(
    new Request("http://localhost/api/deals/create-deal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{nope",
    }),
  );
  expect(broken.status).toBe(400);
  expect(await broken.json()).toMatchObject({
    name: "ValidationError",
    errors: [{ path: "", message: "Body is not valid JSON" }],
  });

  const missing = await get(app, "/api/nope", { "x-request-id": "r1" });
  expect(missing.status).toBe(404);
  expect(missing.headers.get("content-type")).toStartWith(
    "application/problem+json",
  );
  expect(await missing.json()).toEqual({
    type: "not-found",
    code: "not-found",
    status: 404,
    title: "Not Found",
  });
});

it("answers strings as text, nothing as an empty body, and anything else as JSON", async () => {
  const service = Brick.Service("shapes");
  const shapes: Record<string, unknown> = {
    text: "hi",
    nothing: undefined,
    num: 5,
    nil: null,
    list: [1, 2],
    flag: false,
  };
  for (const [name, value] of Object.entries(shapes))
    service.action({ name, execute: () => Effect.succeed(value) });
  const app = track(Brick.App({ services: [service], requestLogging: false }));
  const read = async (name: string) => {
    const response = await postJson(app, `/api/shapes/${name}`);
    return [
      response.status,
      response.headers.get("content-type"),
      await response.text(),
    ];
  };
  expect(await read("text")).toEqual([
    200,
    expect.stringContaining("text/plain"),
    "hi",
  ]);
  expect(await read("nothing")).toEqual([200, null, ""]);
  expect(await read("num")).toEqual([
    200,
    expect.stringContaining("application/json"),
    "5",
  ]);
  expect(await read("nil")).toEqual([
    200,
    expect.stringContaining("application/json"),
    "null",
  ]);
  expect(await read("list")).toEqual([
    200,
    expect.stringContaining("application/json"),
    "[1,2]",
  ]);
  expect(await read("flag")).toEqual([
    200,
    expect.stringContaining("application/json"),
    "false",
  ]);
});

it("serves the OpenAPI document and the Scalar page, or neither with docs off", async () => {
  const on = track(
    Brick.App({
      services: [deals()],
      title: "Deals",
      version: "2.0.0",
      requestLogging: false,
    }),
  );
  const spec = await get(on, "/openapi.json");
  expect(spec.headers.get("content-type")).toContain("application/json");
  expect((await spec.json()).info).toMatchObject({
    title: "Deals",
    version: "2.0.0",
  });
  const page = await get(on, "/docs");
  expect(page.headers.get("content-type")).toContain("text/html");
  expect(await page.text()).toContain('data-url="/openapi.json"');
  const off = track(
    Brick.App({ services: [deals()], docs: false, requestLogging: false }),
  );
  expect((await get(off, "/openapi.json")).status).toBe(404);
  expect((await get(off, "/docs")).status).toBe(404);
});

it("describes itself like core's app: services, prefix and routes", () => {
  const app = track(
    Brick.App({ services: [deals()], prefix: "/v1", requestLogging: false }),
  );
  expect(app.definition.prefix).toBe("/v1");
  expect(app.definition.services.map((service) => service.name)).toEqual([
    "deals",
  ]);
  expect(app.definition.routes).toEqual([
    expect.objectContaining({
      method: "GET",
      path: "/v1/deals/list-deals",
      inputSource: "query",
    }),
    {
      method: "POST",
      path: "/v1/deals/create-deal",
      service: "deals",
      action: "createDeal",
      kind: "action",
      input: true,
      output: true,
      context: false,
      authorize: false,
      inputSource: "body",
    },
  ]);
});

it("logs `METHOD path → status`, errors included", async () => {
  const lines: string[] = [];
  const service = Brick.Service("items");
  service.action({
    name: "boom",
    execute: () => Effect.fail(new Brick.Conflict({ message: "kaput" })),
  });
  const app = track(
    Brick.App({
      services: [service],
      requestLogging: { logger: (line) => lines.push(line) },
    }),
  );
  await postJson(app, "/api/items/boom");
  await get(app, "/api/items/missing");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(/^POST \/api\/items\/boom → 409 \(\d+ms\)$/);
  expect(lines[1]).toMatch(/^GET \/api\/items\/missing → 404 \(\d+ms\)$/);
});

class Counter extends Context.Service<
  Counter,
  { opened: number; closed: number }
>()("test/Counter") {}

it("builds the layer once, on the first request, and releases it when the app stops", async () => {
  const state = { opened: 0, closed: 0 };
  const layer = Layer.effect(Counter)(
    Effect.acquireRelease(
      Effect.sync(() => {
        state.opened++;
        return state;
      }),
      (current) => Effect.sync(() => void current.closed++),
    ),
  );
  const service = Brick.Service("scoped");
  service.action({
    name: "go",
    execute: () => Counter.use((counter) => Effect.succeed(counter.opened)),
  });
  const app = Brick.App({ services: [service], layer, requestLogging: false });
  expect(state.opened).toBe(0);
  await postJson(app, "/api/scoped/go");
  await postJson(app, "/api/scoped/go");
  expect(state).toEqual({ opened: 1, closed: 0 });
  await app.stop();
  expect(state).toEqual({ opened: 1, closed: 1 });
});

it("listens on a port with Bun.serve and stops it", async () => {
  const app = Brick.App({ services: [deals()], requestLogging: false });
  const server = app.listen(0);
  const response = await fetch(new URL("/_health", server.url));
  expect(response.status).toBe(200);
  await app.stop();
  await expect(fetch(new URL("/_health", server.url))).rejects.toThrow();
});
