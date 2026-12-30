import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Context, Effect, Layer, ManagedRuntime, Schema, Scope } from "effect";
import * as Brick from "../src";
import * as dispatchers from "../src/events/dispatcher";
import { Execution } from "../src/events/execution";
import { createEvents } from "../src/events/hub";
import type { AppPart, AppPartContext, PartRunner } from "../src/part";
import { OUTBOX_DDL } from "./events-helpers";
import { schedule } from "../../schedules/src";

// The seam a package fills with work beside requests: a small fake part beside a listener.

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const DUE = new Date("2026-01-01T00:00:00Z");

function setup() {
  const log: string[] = [];
  let context!: AppPartContext;
  const make = dispatchers.makeDispatcher;
  const spy = spyOn(dispatchers, "makeDispatcher").mockImplementation(
    (config) => {
      const real = make(config);
      const noted = <A>(step: string, effect: Effect.Effect<A>) =>
        Effect.suspend(() => {
          log.push(step);
          return effect;
        });
      return {
        ...real,
        start: noted("dispatcher start", real.start),
        stop: noted("dispatcher stop", real.stop),
        drain: noted("dispatcher drain", real.drain),
      };
    },
  );
  cleanups.push(() => spy.mockRestore());
  const runner = (where: string): PartRunner => ({
    start: Effect.sync(() => void log.push(`${where} start`)),
    stop: Effect.sync(() => void log.push(`${where} stop`)),
    drain: Effect.sync(() => (log.push(`${where} drain`), 2)),
    nextAt: Effect.sync(() => (log.push(`${where} nextAt`), DUE)),
    fire: (name) =>
      name === "mine"
        ? Effect.sync(() => (log.push(`${where} fire`), true))
        : undefined,
  });
  const part: AppPart = {
    bind: () => ({
      durable: [],
      definition: {},
      make: (given) =>
        Effect.sync(() => {
          context = given;
          return {
            own: runner("part"),
            forEvent: () => runner("event part"),
          };
        }),
    }),
  };
  const database = Brick.Database("main", {
    tables: { outbox: Brick.outboxTable("sqlite") },
    sqlite: ":memory:",
  });
  const service = Brick.Service("parts", {
    database,
    events: { made: Schema.Struct({}) },
  });
  const listener = service.listener({
    name: "deliver",
    on: service.events.made,
    run: () => Effect.void,
  });
  const events = createEvents(
    { listeners: [listener], parts: [part], dispatch: { timer: false } },
    [service],
  );
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db) => db.run(OUTBOX_DDL)),
  ).pipe(Layer.provide(database.layer));
  const runtime = ManagedRuntime.make(
    events.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(database.layer, migrate)),
    ) as Layer.Layer<any, any, never>,
  );
  cleanups.push(() => runtime.dispose());
  const run = <A>(effect: Effect.Effect<A, unknown, any>) =>
    runtime.runPromise(effect as Effect.Effect<A, unknown, never>);
  const host = <A>(use: (host: Brick.EventsHub["host"]) => Effect.Effect<A>) =>
    run(Brick.Events.use((hub) => use(hub.host)));
  return { log, events: events.bind(runtime), run, host, part: () => context };
}

describe("a part of the app", () => {
  it("starts and stops after the dispatchers", async () => {
    const { log, events } = setup();
    await events.start();
    await events.stop();
    expect(log).toEqual([
      "dispatcher start",
      "part start",
      "dispatcher stop",
      "part stop",
    ]);
    expect(events.schedules).toBeUndefined();
  });

  it("is drained and asked for its next time by a host, and not by app.events.drain", async () => {
    const { log, events, host } = setup();
    expect(await events.drain()).toBe(0);
    expect(log.splice(0)).toEqual(["dispatcher drain"]);
    expect(await host((h) => h.drain)).toBe(2);
    expect(log.splice(0)).toEqual(["dispatcher drain", "part drain"]);
    expect(await host((h) => h.nextAt)).toEqual(DUE);
    expect(log).toEqual(["part nextAt"]);
  });

  it("is fired by its own names", async () => {
    const { log, host } = setup();
    expect(await host((h) => h.fire("mine", DUE))).toBe(true);
    expect(log).toEqual(["part fire"]);
    await expect(host((h) => h.fire("other", DUE))).rejects.toThrow(
      "No schedule named 'other'",
    );
  });

  it("has a runner of its own for a platform event", async () => {
    const { log, host, run } = setup();
    const scope = Effect.runSync(Scope.make());
    await run(
      Brick.Events.use((hub) => hub.host.drain).pipe(
        Effect.provideService(Execution, Context.make(Scope.Scope, scope)),
      ),
    );
    expect(log).toContain("event part drain");
    expect(log).not.toContain("part drain");
    await host((h) => h.nextAt);
    expect(log).toContain("part nextAt");
  });

  it("runs a part's work in a scope of its own", async () => {
    const { log, run, part } = setup();
    await run(Brick.Events.use(() => Effect.void));
    const handle = Effect.addFinalizer(() =>
      Effect.sync(() => void log.push("released")),
    );
    await run(
      part().run({
        declared: { name: "job" } as never,
        input: { attempt: 1 },
        handle,
        failed: "job failed",
        where: { place: "schedule", name: "job", attempt: 1 },
      }),
    );
    expect(log).toEqual(["released"]);
  });

  it("stops the app when its bind throws", () => {
    const part: AppPart = {
      bind: () => {
        throw new Error("what is wrong");
      },
    };
    expect(() => createEvents({ parts: [part] }, [])).toThrow("what is wrong");
    const service = Brick.Service("unbound", {});
    schedule(service, { name: "job", every: "1h", run: () => Effect.void });
    expect(() => Brick.App({ services: [service] })).toThrow(
      "no service database holds one",
    );
  });

  it("is all core knows: nothing in src imports the schedules package", () => {
    const src = resolve(import.meta.dir, "../src");
    const importing = [...new Bun.Glob("**/*.ts").scanSync(src)].filter(
      (file) =>
        /(?:from|import\()\s*["'](?:@brickkit\/schedules|[./]*\/schedules\/)/.test(
          readFileSync(resolve(src, file), "utf8"),
        ),
    );
    expect(importing).toEqual([]);
    expect(readFileSync(resolve(src, "events/hub.ts"), "utf8")).toContain(
      'from "../part"',
    );
  });
});
