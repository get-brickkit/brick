import { describe, it, expect, beforeEach } from "bun:test";
import {
  defineService,
  defineAction,
  resetGlobalRegistry,
  t,
  brick,
  ValidationError,
} from "@brickkit/core";
import { createBrickClient } from "@brickkit/core/client";

describe("server", () => {
  beforeEach(() => {
    resetGlobalRegistry();
  });

  it("should mount services and execute POST and GET actions", async () => {
    const dealsService = defineService("deals");

    const dealsDb: Array<{ id: string; title: string; amount: number }> = [];

    const createDeal = defineAction({
      name: "createDeal",
      input: t.Object({
        title: t.String({ minLength: 3 }),
        amount: t.Number({ minimum: 0 }),
      }),
      output: t.Object({
        id: t.String(),
        title: t.String(),
        amount: t.Number(),
      }),
      execute: async ({ input }) => {
        const record = {
          id: `deal_${dealsDb.length + 1}`,
          title: input.title,
          amount: input.amount,
        };
        dealsDb.push(record);
        return record;
      },
    });

    const listDeals = defineAction({
      name: "listDeals",
      method: "GET",
      output: t.Object({
        deals: t.Array(
          t.Object({
            id: t.String(),
            title: t.String(),
            amount: t.Number(),
          }),
        ),
      }),
      execute: async () => {
        return { deals: dealsDb };
      },
    });

    dealsService.action(createDeal);
    dealsService.action(listDeals);

    const app = brick({ services: [dealsService] });

    const healthRes = await app.handle(
      new Request("http://localhost:4000/_health"),
    );
    expect(healthRes.status).toBe(200);
    const healthJson = await healthRes.json();
    expect(healthJson.status).toBe("ok");

    const infoRes = await app.handle(
      new Request("http://localhost:4000/_brick/services"),
    );
    expect(infoRes.status).toBe(200);
    const infoJson = await infoRes.json();
    expect(infoJson.services.length).toBe(1);
    expect(infoJson.services[0].name).toBe("deals");

    const createRes = await app.handle(
      new Request("http://localhost:4000/api/deals/create-deal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Enterprise License", amount: 50000 }),
      }),
    );
    expect(createRes.status).toBe(200);
    const createData = await createRes.json();
    expect(createData.id).toBe("deal_1");
    expect(createData.title).toBe("Enterprise License");
    expect(createRes.headers.get("x-trace-id")).toMatch(/.+/);

    const invalidRes = await app.handle(
      new Request("http://localhost:4000/api/deals/create-deal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Bad Deal", amount: -10 }),
      }),
    );
    expect(invalidRes.status).toBe(400);
    const invalidData = await invalidRes.json();
    expect(invalidData.name).toBe("ValidationError");
    expect(invalidData.errors.length).toBeGreaterThan(0);

    const listRes = await app.handle(
      new Request("http://localhost:4000/api/deals/list-deals"),
    );
    expect(listRes.status).toBe(200);
    const listData = await listRes.json();
    expect(listData.deals.length).toBe(1);
    expect(listData.deals[0].title).toBe("Enterprise License");
  });
});

describe("a body that is not JSON", () => {
  beforeEach(resetGlobalRegistry);

  const app = () => {
    const orders = defineService("orders");
    const ship = orders.action({
      name: "ship",
      input: t.Object({ id: t.String() }),
      execute: () => "shipped",
    });
    return {
      ship,
      app: brick({
        services: [orders],
        requestLogging: false,
        endpoints: [{ method: "POST", path: "/raw/:id", handler: () => "ok" }],
      }),
    };
  };
  const send = (path: string, headers: Record<string, string> = {}) =>
    app().app.handle(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: "{not json",
      }),
    );

  it("fails an action as a 400 ValidationError with the trace headers, not Elysia's problem+json", async () => {
    const response = await send("/api/orders/ship", {
      "x-trace-id": "tr_mine",
      "x-request-id": "req_mine",
    });
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toStartWith(
      "application/json",
    );
    expect([
      response.headers.get("x-trace-id"),
      response.headers.get("x-request-id"),
    ]).toEqual(["tr_mine", "req_mine"]);
    expect(await response.json()).toEqual({
      name: "ValidationError",
      code: "VALIDATION_FAILED",
      message: "Validation failed for action 'ship' input",
      status: 400,
      errors: [{ path: "", message: "Body is not valid JSON" }],
      requestId: "req_mine",
    });
  });

  it("fails a raw endpoint the same way, and mints ids when the caller sent none", async () => {
    const response = await send("/raw/7");
    expect(response.status).toBe(400);
    expect(response.headers.get("x-trace-id")).toStartWith("tr_");
    expect(await response.json()).toMatchObject({
      name: "ValidationError",
      message: "Validation failed for action 'endpoint' input",
      errors: [{ path: "", message: "Body is not valid JSON" }],
    });
  });

  it("matches the JSON content type in any case", async () => {
    const response = await send("/api/orders/ship", {
      "content-type": "Application/JSON",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      name: "ValidationError",
      errors: [{ path: "", message: "Body is not valid JSON" }],
    });
  });

  it("reaches the typed client as a ValidationError", async () => {
    const { app: server, ship } = app();
    const client = createBrickClient<any>({
      baseUrl: "http://localhost",
      contract: { orders: { ship } },
      fetch: ((url: string, init: RequestInit) =>
        server.handle(
          new Request(url, { ...init, body: "{not json" }),
        )) as unknown as typeof fetch,
    });
    const error = await client.orders
      .ship({ id: "o1" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).errors).toEqual([
      { path: "", message: "Body is not valid JSON" },
    ]);
  });
});
