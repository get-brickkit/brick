import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import { brick, defineService, defineTool, useDeps, useService } from "../src";
import { createMcpRegistry } from "../src";
import { postJson, track } from "./helpers";

interface Carrier {
  book(orderId: string): string;
}
const carrier = (prefix: string): Carrier => ({
  book: (orderId) => `${prefix}_${orderId}`,
});

function ordersService(name: string, prefix = "trk") {
  const service = defineService(name, { deps: { carrier: carrier(prefix) } });
  service.action({
    name: "ship",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ tracking: Schema.String }),
    execute: ({ input, ctx }) =>
      Effect.succeed({ tracking: ctx.deps.carrier.book(input.id) }),
  });
  return service;
}

const call = async (
  app: Parameters<typeof postJson>[0],
  path: string,
  body: unknown,
) => ((await (await postJson(app, path, body)).json()) as any).tracking;

describe("service deps", () => {
  it("gives actions the service's deps as ctx.deps", async () => {
    const app = track(
      brick({ services: [ordersService("orders")], requestLogging: false }),
    );
    expect(await call(app, "/api/orders/ship", { id: "o1" })).toBe("trk_o1");
  });

  it("gives the service's context and identity hooks their deps, over HTTP and in-process alike", async () => {
    const seen: unknown[] = [];
    const booked = carrier("trk");
    const orders = defineService("hooked", {
      deps: { carrier: booked },
      context: (ctx) => {
        seen.push(ctx.deps.carrier);
        return Effect.succeed({});
      },
      identity: (ctx) => {
        seen.push(ctx.deps.carrier);
        return Effect.succeed(null);
      },
    });
    const ping = orders.action({
      name: "ping",
      execute: () => Effect.succeed("ok"),
    });
    const app = track(brick({ services: [orders], requestLogging: false }));
    await postJson(app, "/api/hooked/ping", {});
    await Effect.runPromise(ping.run());
    expect(seen).toEqual([booked, booked, booked, booked]);
  });

  it("refuses deps that are not an object, and a dep that is undefined", () => {
    for (const deps of ["oops", [1, 2], null, new Map(), new Date()])
      expect(() => defineService("bad", { deps: deps as any })).toThrow(
        'Service "bad": deps must be a plain object of values by name',
      );
    expect(() =>
      defineService("orders", { deps: { carrier: undefined } }),
    ).toThrow(
      'Service "orders": dep "carrier" is undefined; pass a value or leave it out',
    );
  });

  it("keeps the deps of two services in one app apart, over HTTP and through a tool call", async () => {
    const billing = defineService("billing", {
      deps: { carrier: carrier("billing") },
    });
    billing.tool(
      defineTool({
        name: "billing_book",
        input: Schema.Struct({}),
        execute: ({ ctx }) => Effect.succeed(ctx.deps.carrier.book("x")),
      }),
    );
    const registry = createMcpRegistry({ services: [billing] });
    const orders = ordersService("orders", "orders");
    orders.action({
      name: "viaTool",
      output: Schema.Struct({ tracking: Schema.String }),
      execute: ({ ctx }) =>
        Effect.map(registry.callTool("billing_book", {}, ctx), (tracking) => ({
          tracking: tracking as string,
        })),
    });
    const app = track(
      brick({ services: [billing, orders], requestLogging: false }),
    );
    expect(await call(app, "/api/orders/ship", { id: "1" })).toBe("orders_1");
    expect(await call(app, "/api/orders/via-tool", {})).toBe("billing_x");
    expect(
      await Effect.runPromise(
        registry.callTool("billing_book", {}) as Effect.Effect<unknown>,
      ),
    ).toBe("billing_x");
  });

  it("lets a unit test replace one dep when calling an action directly", async () => {
    const orders = defineService("orders", {
      deps: { carrier: carrier("real"), label: "kept" },
    });
    const ship = orders.action({
      name: "ship",
      input: Schema.Struct({ id: Schema.String }),
      output: Schema.String,
      execute: ({ input, ctx }) =>
        Effect.succeed(`${ctx.deps.label} ${ctx.deps.carrier.book(input.id)}`),
    });
    expect(
      await Effect.runPromise(
        ship.execute({
          input: { id: "o1" },
          ctx: { deps: { carrier: carrier("fake") } },
        }),
      ),
    ).toBe("kept fake_o1");
    expect(await Effect.runPromise(ship.run({ id: "o1" }))).toBe(
      "kept real_o1",
    );
  });

  it("runs a call to another service with that service's deps, never the caller's", async () => {
    const billing = defineService("billing", {
      deps: { carrier: carrier("billing") },
    });
    const book = billing.action({
      name: "book",
      output: Schema.String,
      execute: ({ ctx }) =>
        Effect.succeed(
          `${ctx.deps.carrier.book("x")} ${Object.keys(ctx.deps)}`,
        ),
    });
    const orders = defineService("orders", {
      deps: { carrier: carrier("orders"), secret: "s" },
    });
    orders.action({
      name: "ship",
      output: Schema.Array(Schema.String),
      execute: ({ ctx }) =>
        Effect.all([
          useService(billing).book({}, ctx) as Effect.Effect<string>,
          book.execute({ ctx }),
          book.run(undefined, ctx),
          book.execute({ ctx: { ...ctx, db: undefined } as never }),
          book.execute({
            ctx: { request: ctx.request, deps: ctx.deps } as never,
          }),
        ]),
    });
    const app = track(
      brick({ services: [billing, orders], requestLogging: false }),
    );
    const seen = await (await postJson(app, "/api/orders/ship", {})).json();
    expect(seen).toEqual(Array(5).fill("billing_x carrier"));
    expect(
      await Effect.runPromise(
        orders.getAction("ship")!.execute({
          ctx: { deps: { carrier: carrier("fake") } },
        }) as Effect.Effect<unknown>,
      ),
    ).toEqual(Array(5).fill("billing_x carrier"));
  });

  it("returns a service's deps through useDeps(service), outside any app", () => {
    const orders = ordersService("orders", "own");
    const deps = useDeps(orders);
    expect(deps.carrier.book("1")).toBe("own_1");
    expect(Object.isFrozen(deps)).toBe(true);
  });
});
