import { expect, it } from "bun:test";
import { Context, Effect, Layer, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  Forbidden,
  background,
  defineService,
  middleware,
  Unauthorized,
} from "../src";
import { TestApp } from "../src/testing";
import { effectTestApp } from "./helpers";

class Actor extends Context.Service<Actor, { id: string }>()("test/Actor") {}
class Sent extends Context.Service<Sent, Ref.Ref<string[]>>()("test/Sent") {}

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 3 }));

/** An orders service whose middleware provides the caller, and an action that records who shipped what. */
function orders() {
  const service = defineService("orders", {
    middleware: [
      middleware({
        provides: Actor,
        error: Unauthorized,
        resolve: ({ request }) => {
          const id = request.headers.get("x-user");
          return id
            ? Effect.succeed({ id })
            : Effect.fail(new Unauthorized({ message: "Sign in" }));
        },
      }),
    ],
  });
  const ship = service.action({
    name: "ship",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ tracking: Schema.String }),
    guard: function* () {
      if ((yield* Actor).id === "banned")
        return yield* new Forbidden({ message: "No" });
    },
    execute: function* ({ input }) {
      const actor = yield* Actor;
      yield* Ref.update(yield* Sent, (sent) => [
        ...sent,
        `${actor.id}:${input.id}`,
      ]);
      return { tracking: `trk_${input.id}` };
    },
  });
  return { service, ship };
}
const SentLive = Layer.effect(Sent)(Ref.make<string[]>([]));
const as = (id: string) => Layer.succeed(Actor)({ id });

it("builds an app with a fetch that needs no port, and cleans it up", async () => {
  const service = defineService("orders");
  service.action({
    name: "ship",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ tracking: Schema.String }),
    execute: ({ input }) => Effect.succeed({ tracking: `trk_${input.id}` }),
  });
  const { app, fetch, cleanup } = await effectTestApp({
    services: [service],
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

it("runs an action in the test's own Effect, with a double for what the middleware provides", async () => {
  const { service, ship } = orders();
  await Effect.runPromise(
    Effect.gen(function* () {
      const shipped = yield* ship.run({ id: "o1" });
      expect(shipped).toEqual({ tracking: "trk_o1" });
      expect(yield* Ref.get(yield* Sent)).toEqual(["u1:o1"]);
      // The guard runs as it does over HTTP.
      const refused = yield* Effect.flip(
        ship.run({ id: "o2" }).pipe(Effect.provide(as("banned"))),
      );
      expect(refused._tag).toBe("Forbidden");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestApp.layer({ services: [service], layer: SentLive }),
          as("u1"),
        ),
      ),
    ),
  );
});

it("shares its layer between run and fetch, and stops with the scope", async () => {
  const { service, ship } = orders();
  const stopped = await Effect.runPromise(
    Effect.gen(function* () {
      const { app, fetch } = yield* TestApp;
      yield* ship.run({ id: "a" }).pipe(Effect.provide(as("u1")));
      const response = yield* Effect.promise(() =>
        fetch("/api/orders/ship", {
          method: "POST",
          headers: { "content-type": "application/json", "x-user": "u2" },
          body: JSON.stringify({ id: "b" }),
        }),
      );
      expect(response.status).toBe(200);
      expect(yield* Ref.get(yield* Sent)).toEqual(["u1:a", "u2:b"]);
      const unsigned = yield* Effect.promise(() =>
        fetch("/api/orders/ship", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "c" }),
        }),
      );
      expect(unsigned.status).toBe(401);
      return app;
    }).pipe(
      Effect.provide(TestApp.layer({ services: [service], layer: SentLive })),
    ),
  );
  expect(() => stopped.runFork(Effect.void)).toThrow("has stopped");
});

it("drives a background loop with the TestClock", async () => {
  let polls = 0;
  const poller = background(
    "test.poll",
    Effect.sync(() => void polls++),
    { every: "10 seconds" },
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* settle;
      expect(polls).toBe(1);
      yield* TestClock.adjust("9 seconds");
      yield* settle;
      expect(polls).toBe(1);
      yield* TestClock.adjust("1 second");
      yield* settle;
      expect(polls).toBe(2);
      yield* TestClock.adjust("30 seconds");
      yield* settle;
      expect(polls).toBe(5);
    }).pipe(Effect.provide(TestApp.layer({ services: [], layer: poller }))),
  );
  // Closing the layer's scope stopped the loop.
  const after = polls;
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(polls).toBe(after);
});
