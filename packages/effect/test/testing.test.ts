import { expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import { defineService } from "../src";
import { createTestApp } from "../src/testing";

it("builds an app with a fetch that needs no port, and cleans it up", async () => {
  const orders = defineService("orders");
  orders.action({
    name: "ship",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ tracking: Schema.String }),
    execute: ({ input }) => Effect.succeed({ tracking: `trk_${input.id}` }),
  });
  const { app, fetch, cleanup } = createTestApp({
    services: [orders],
    prefix: "/v1",
  });
  expect(app.definition.prefix).toBe("/v1");
  const response = await fetch("/v1/orders/ship", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "o2" }),
  });
  expect(await response.json()).toEqual({ tracking: "trk_o2" });
  const server = app.listen(0);
  await cleanup();
  await expect(
    globalThis.fetch(new URL("/_health", server.url)),
  ).rejects.toThrow();
});
