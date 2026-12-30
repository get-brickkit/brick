import { expect, it, spyOn } from "bun:test";
import {
  Config,
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Redacted,
  Ref,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import * as Brick from "../src";
import { TestApp } from "../src/testing";
import { OUTBOX_DDL, SCHEDULES_DDL } from "./events-helpers";
import { effectTestApp } from "./helpers";
import { schedule, scheduleTable } from "../../schedules/src";

class Actor extends Context.Service<Actor, { id: string }>()("test/Actor") {}
class Sent extends Context.Service<Sent, Ref.Ref<string[]>>()("test/Sent") {}

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 3 }));

/** An orders service whose middleware provides the caller, and an action that records who shipped what. */
function orders() {
  const service = Brick.Service("orders", {
    middleware: [
      Brick.Middleware({
        provides: Actor,
        error: Brick.Unauthorized,
        resolve: ({ request }) => {
          const id = request.headers.get("x-user");
          return id
            ? Effect.succeed({ id })
            : Effect.fail(new Brick.Unauthorized({ message: "Sign in" }));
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
        return yield* new Brick.Forbidden({ message: "No" });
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
  const service = Brick.Service("orders");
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

it("starts without the config its calls do not reach, and names the one a call does", async () => {
  const pay = Brick.Service("pay", {
    config: { key: Config.Redacted("TESTAPP_KEY"), unused: Config.Port("P") },
  });
  const charge = pay.action({
    name: "charge",
    execute: ({ ctx }) => Effect.succeed(Redacted.value(ctx.config.key)),
  });
  const plain = pay.action({ name: "plain", execute: () => Effect.succeed(1) });
  const provided = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({ TESTAPP_KEY: "sk_test" }),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* plain.run()).toBe(1);
      expect(yield* charge.run()).toBe("sk_test");
    }).pipe(
      Effect.provide(TestApp.layer({ services: [pay], layer: provided })),
    ),
  );
  const log = spyOn(console, "error").mockImplementation(() => {});
  const error = await Effect.runPromise(
    Effect.flip(charge.run()).pipe(
      Effect.provide(TestApp.layer({ services: [pay] })),
    ),
  );
  expect(error._tag).toBe("InternalServerError");
  expect(log.mock.calls.flat().map(String).join(" ")).toContain(
    "Missing required config: TESTAPP_KEY",
  );
  log.mockRestore();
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
  const poller = Brick.background(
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

/** A service over an in-memory database with the schedule and outbox tables, and the layer that creates them. */
function eventsApp(name: string) {
  const database = Brick.Database("main", {
    tables: {
      schedules: scheduleTable("sqlite"),
      outbox: Brick.outboxTable("sqlite"),
    },
    sqlite: ":memory:",
  });
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db) =>
      Effect.andThen(db.run(SCHEDULES_DDL), db.run(OUTBOX_DDL)),
    ),
  ).pipe(Layer.provide(database.layer));
  return { service: Brick.Service(name, { database }), migrate };
}

it("drives a schedule with the TestClock", async () => {
  const { service, migrate } = eventsApp("clock_schedules");
  let runs = 0;
  schedule(service, {
    name: "tick",
    every: "1m",
    run: () => Effect.sync(() => void runs++),
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const { events } = yield* TestApp;
      const drain = Effect.promise(() => events.schedules.drain());
      yield* drain;
      expect(runs).toBe(1);
      // Not due again for a minute, however long the wall clock runs.
      yield* drain;
      expect(runs).toBe(1);
      yield* TestClock.adjust("10 minutes");
      yield* drain;
      expect(runs).toBe(2);
    }).pipe(
      Effect.provide(
        TestApp.layer({
          services: [service],
          layer: migrate,
          events: { dispatch: { timer: false } },
        }),
      ),
    ),
  );
});

it("waits out an outbox retry on the TestClock", async () => {
  const { service, migrate } = eventsApp("clock_outbox");
  let attempts = 0;
  service.listener({
    name: "flaky",
    on: "mail.*",
    run: () =>
      Effect.suspend(() =>
        ++attempts === 1 ? Effect.fail(new Error("later")) : Effect.void,
      ),
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const { app, events } = yield* TestApp;
      yield* Effect.promise(() =>
        app.runPromise(Brick.emitEvent("mail.queued", {})),
      );
      const drain = Effect.promise(() => events.drain());
      yield* drain;
      expect(attempts).toBe(1);
      // The retry waits for its backoff, which only the TestClock ends.
      yield* drain;
      expect(attempts).toBe(1);
      yield* TestClock.adjust("1 hour");
      yield* drain;
      expect(attempts).toBe(2);
    }).pipe(
      Effect.provide(
        TestApp.layer({
          services: [service],
          layer: migrate,
          events: { dispatch: { timer: false } },
        }),
      ),
    ),
  );
});

it("says what an app without events or schedules lacks", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const test = yield* TestApp;
      expect(() => test.events).toThrow("has no events");
      expect(Object.keys({ ...test })).toEqual(["app", "fetch"]);
    }).pipe(Effect.provide(TestApp.layer({ services: [] }))),
  );
  const { service, migrate } = eventsApp("no_schedules");
  service.listener({ name: "seen", on: "mail.*", run: () => Effect.void });
  await Effect.runPromise(
    Effect.gen(function* () {
      const { events } = yield* TestApp;
      expect(yield* Effect.promise(() => events.drain())).toBe(0);
      expect(() => events.schedules).toThrow("has no schedules");
    }).pipe(
      Effect.provide(TestApp.layer({ services: [service], layer: migrate })),
    ),
  );
});

it("fails with the error of a layer that does not build", async () => {
  const failing = Layer.effectDiscard(Effect.fail(new Error("db unreachable")));
  const error = await Effect.runPromise(
    Effect.flip(
      Effect.void.pipe(
        Effect.provide(TestApp.layer({ services: [], layer: failing })),
      ),
    ),
  );
  expect(String(error)).toContain("db unreachable");
});
