import { describe, expect, it } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Layer } from "effect";
import {
  brick,
  defineDatabase,
  defineListener,
  definePlugin,
  defineSchedule,
  defineService,
  emitEvent,
  outboxTable,
  scheduleTable,
  useDeps,
} from "../src";
import { OUTBOX_DDL, SCHEDULES_DDL } from "./events-helpers";
import { postJson, track } from "./helpers";

interface Carrier {
  book(orderId: string): string;
}
const carrier = (prefix: string): Carrier => ({
  book: (orderId) => `${prefix}_${orderId}`,
});

const items = sqliteTable("ambient_items", {
  id: integer("id").primaryKey(),
  label: text("label"),
});
const outbox = outboxTable("sqlite");
const schedules = scheduleTable("sqlite");

let serial = 0;

/** A service over an in-memory database with the outbox and schedule tables created. */
function setup(deps: Record<string, unknown>) {
  const database = defineDatabase({
    tables: { items, outbox, schedules },
    sqlite: ":memory:",
  });
  const service = defineService(`ambient_${++serial}`, { database, deps });
  service.action({
    name: "emit",
    execute: ({ ctx }) => emitEvent(ctx, "ping", "x"),
  });
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db: any) =>
      Effect.andThen(db.run(OUTBOX_DDL), db.run(SCHEDULES_DDL)),
    ),
  ).pipe(Layer.provide(database.layer)) as Layer.Layer<never, any, never>;
  return { service, migrate };
}

const ping = (app: Parameters<typeof postJson>[0], service: { name: string }) =>
  postJson(app, `/api/${service.name}/emit`, {});

describe("useDeps() with no argument", () => {
  it("gives a listener the deps of its app's services", async () => {
    const seen: string[] = [];
    const { service, migrate } = setup({ carrier: carrier("a") });
    const app = track(
      brick({
        services: [service],
        layer: migrate,
        events: {
          listeners: [
            defineListener({
              name: "book",
              on: "ping",
              run: ({ payload }) =>
                Effect.map(useDeps<{ carrier: Carrier }>(), (deps) => {
                  seen.push(deps.carrier.book(payload as string));
                }),
            }),
          ],
          dispatch: { timer: false },
        },
        requestLogging: false,
        docs: false,
      }),
    );
    await ping(app, service);
    await app.events!.drain();
    expect(seen).toEqual(["a_x"]);
  });

  it("gives a schedule the deps of all its app's services", async () => {
    const seen: unknown[] = [];
    const { service, migrate } = setup({ carrier: carrier("sched") });
    const other = defineService(`ambient_other_${++serial}`, {
      deps: { label: "o" },
    });
    const app = track(
      brick({
        services: [service, other],
        layer: migrate,
        events: {
          schedules: [
            defineSchedule({
              name: "book",
              every: "1h",
              run: () =>
                Effect.map(useDeps<{ carrier: Carrier }>(), (deps) => {
                  seen.push(deps.carrier.book("x"), Object.keys(deps));
                }),
            }),
          ],
          dispatch: { timer: false },
        },
        requestLogging: false,
        docs: false,
      }),
    );
    expect(await app.events!.schedules!.drain()).toBe(1);
    expect(seen).toEqual(["sched_x", ["carrier", "label"]]);
  });

  it("throws on a name two services give different values", async () => {
    const seen: unknown[] = [];
    const shared = carrier("s");
    const { service, migrate } = setup({ carrier: carrier("a"), shared });
    const second = defineService(`ambient_second_${++serial}`, {
      deps: { carrier: carrier("b"), shared },
    });
    const app = track(
      brick({
        services: [service, second],
        layer: migrate,
        events: {
          listeners: [
            defineListener({
              name: "read",
              on: "ping",
              run: () =>
                Effect.map(
                  useDeps<{ carrier: Carrier; shared: Carrier }>(),
                  (deps) => {
                    seen.push(deps.shared, () => deps.carrier, {
                      ...deps,
                    });
                    seen.push(useDeps(second).carrier.book("x"));
                  },
                ),
            }),
          ],
          dispatch: { timer: false },
        },
        requestLogging: false,
        docs: false,
      }),
    );
    await ping(app, service);
    await app.events!.drain();
    expect(seen[0]).toBe(shared);
    expect(seen[1] as () => unknown).toThrow(
      'useDeps().carrier is ambiguous: services "' +
        service.name +
        '" and "' +
        second.name +
        '" both declare dep "carrier" with different values. Call useDeps(service) with the service you mean.',
    );
    expect(seen.slice(2)).toEqual([{ shared }, "b_x"]);
  });

  it("dies outside a listener or schedule, saying where it works", async () => {
    const error = await Effect.runPromise(
      Effect.flip(Effect.sandbox(useDeps())),
    );
    expect(String(error)).toContain("useDeps() was called outside a Brick app");
  });

  it("gives a plugin's listeners the plugin's deps, never the host's", async () => {
    const seen: string[] = [];
    const { service, migrate } = setup({ carrier: carrier("host") });
    const tracking = definePlugin({
      name: "@acme/tracking",
      deps: { carrier: {} as Carrier },
      app: ({ listeners }) =>
        listeners(
          defineListener({
            name: "plugin-book",
            on: "ping",
            run: ({ payload }) =>
              Effect.map(useDeps<{ carrier: Carrier }>(), (deps) => {
                seen.push(deps.carrier.book(payload as string));
              }),
          }),
        ),
    });
    const installed = tracking({}, { deps: { carrier: carrier("p") } });
    const app = track(
      brick({
        services: [service],
        layer: migrate,
        plugins: [installed],
        // The plugin's listener joins the app's, with or without an `events` option of its own.
        events: { dispatch: { timer: false } },
        requestLogging: false,
        docs: false,
      }),
    );
    await ping(app, service);
    await app.events!.drain();
    expect(seen).toEqual(["p_x"]);
  });

  it("adds a plugin's listeners when the app has no events option", async () => {
    const seen: string[] = [];
    const { service, migrate } = setup({});
    const tracking = definePlugin({
      name: "@acme/tracking-only",
      app: ({ listeners }) =>
        listeners(
          defineListener({
            name: "plugin-only",
            on: "ping",
            run: () => Effect.sync(() => void seen.push("heard")),
          }),
        ),
    });
    const installed = tracking();
    const app = track(
      brick({
        services: [service],
        layer: migrate,
        plugins: [installed],
        requestLogging: false,
        docs: false,
      }),
    );
    expect(app.events).toBeDefined();
    await ping(app, service);
    await app.events!.drain();
    expect(seen).toEqual(["heard"]);
  });
});
