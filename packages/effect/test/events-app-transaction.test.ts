import { describe, expect, it, spyOn } from "bun:test";
import { integer, pgTable, serial, text } from "drizzle-orm/pg-core";
import {
  integer as int,
  sqliteTable,
  text as txt,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime } from "effect";
import {
  defineDatabase,
  defineListener,
  defineService,
  emitEvent,
  outboxTable,
  runInTransaction,
  syncSchema,
  type EventDelivery,
} from "../src";
import { createEvents } from "../src/events/hub";
import { disposeAfter, OUTBOX_DDL, waitFor } from "./events-helpers";
import {
  cleanupAfterAll,
  requireDatabase,
  unique,
  useDatabase,
} from "./postgres";

/**
 * An event emitted inside a transaction the app opened itself (drizzle's own
 * `db.transaction`, not `runInTransaction`) is woken after the outermost commit:
 * never before it, never on a rollback, and without the poll interval.
 */

const url = requireDatabase("events-app-transaction.postgres");
useDatabase();

async function setup(engine: "sqlite" | "postgres") {
  const heard: EventDelivery[] = [];
  const listener = defineListener({
    name: "heard",
    on: "item.refunded",
    run: (delivery) => Effect.sync(() => void heard.push(delivery)),
  });
  let database: any;
  let items: any;
  let migrate: Layer.Layer<never, any, never>;
  if (engine === "sqlite") {
    items = sqliteTable("items", {
      id: int("id").primaryKey({ autoIncrement: true }),
      label: txt("label").notNull(),
    });
    database = defineDatabase({
      sqlite: ":memory:",
      tables: { items, outbox: outboxTable("sqlite") },
    });
    migrate = Layer.effectDiscard(
      Effect.flatMap(database.Database, (db: any) =>
        Effect.andThen(
          db.run(
            sql`create table items (id integer primary key autoincrement, label text not null)`,
          ),
          db.run(OUTBOX_DDL),
        ),
      ),
    ).pipe(Layer.provide(database.layer)) as Layer.Layer<never, any, never>;
  } else {
    const suffix = unique();
    items = pgTable(`items_${suffix}`, {
      id: serial("id").primaryKey(),
      label: text("label").notNull(),
      count: integer("count").notNull().default(0),
    });
    const outbox = outboxTable("postgres", { name: `outbox_${suffix}` });
    cleanupAfterAll(
      `drop table if exists "items_${suffix}", "outbox_${suffix}"`,
    );
    database = defineDatabase({
      postgres: url!,
      tables: { items, outbox },
      max: 10,
    });
    migrate = Layer.effectDiscard(syncSchema(database)).pipe(
      Layer.provide(database.layer),
    ) as Layer.Layer<never, any, never>;
  }
  const service = defineService(`app_tx_${engine}_${unique()}`, { database });
  // A poll interval far longer than a test: only a wake-up can deliver in time.
  const events = createEvents(
    { listeners: [listener], dispatch: { timer: true, intervalMs: 60_000 } },
    [service],
  );
  const runtime = disposeAfter(
    ManagedRuntime.make(
      events.layer.pipe(
        Layer.provideMerge(
          Layer.merge(database.layer, migrate) as Layer.Layer<any, any, never>,
        ),
      ),
    ),
  );
  const db: any = await runtime.runPromise(database.Database);
  const hub = events.bind(runtime);
  await hub.start();
  const run = (effect: Effect.Effect<any, any, any>): Promise<any> =>
    runtime.runPromise(effect);
  return { db, hub, run, items, heard, ctx: { db, traceId: "tr_app" } };
}

/** What the dispatcher logged: other suites in the process write to `console.error` too. */
const brickErrors = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter(([tag]) => tag === "[Brick events]");

const engines: ["sqlite" | "postgres", boolean][] = [
  ["sqlite", true],
  ["postgres", !!url],
];

for (const [engine, enabled] of engines)
  (enabled ? describe : describe.skip)(
    `emitEvent in a transaction the app opened (${engine})`,
    () => {
      it("delivers after the commit, promptly, and not before it", async () => {
        const { db, run, items, heard, ctx } = await setup(engine);
        const error = spyOn(console, "error").mockImplementation(() => {});
        try {
          await run(
            db.transaction((tx: any) =>
              Effect.gen(function* () {
                yield* tx.insert(items).values({ label: "kept" });
                yield* emitEvent(ctx, "item.refunded", { id: 1 });
                // Longer than any wake-up takes: a premature delivery would be here by now.
                yield* Effect.sleep("400 millis");
                expect(heard).toHaveLength(0);
              }),
            ),
          );
          await waitFor(() => heard.length === 1, 3_000);
          expect(heard[0]!.payload).toEqual({ id: 1 });
          expect(heard[0]!.traceId).toBe("tr_app");
          expect(brickErrors(error)).toEqual([]);
        } finally {
          error.mockRestore();
        }
      });

      it("never delivers an event whose transaction rolled back", async () => {
        const { db, run, items, heard, ctx } = await setup(engine);
        const error = spyOn(console, "error").mockImplementation(() => {});
        try {
          await expect(
            run(
              db.transaction((tx: any) =>
                Effect.gen(function* () {
                  yield* tx.insert(items).values({ label: "gone" });
                  yield* emitEvent(ctx, "item.refunded", { id: 2 });
                  yield* Effect.sleep("100 millis");
                  return yield* Effect.fail(new Error("rolled back"));
                }),
              ),
            ),
          ).rejects.toThrow("rolled back");
          await Bun.sleep(500);
          expect(heard).toHaveLength(0);
          expect(await run(db.select().from(items))).toHaveLength(0);
          expect(brickErrors(error)).toEqual([]);
        } finally {
          error.mockRestore();
        }
      });

      it("waits for the outermost commit when Brick's own transaction is nested in the app's", async () => {
        const { db, run, items, heard, ctx } = await setup(engine);
        const error = spyOn(console, "error").mockImplementation(() => {});
        try {
          await run(
            db.transaction((tx: any) =>
              Effect.gen(function* () {
                yield* runInTransaction(tx, (inner) =>
                  Effect.gen(function* () {
                    yield* inner.insert(items).values({ label: "kept" });
                    yield* emitEvent(ctx, "item.refunded", { id: 3 });
                  }),
                );
                yield* Effect.sleep("400 millis");
                expect(heard).toHaveLength(0);
              }),
            ),
          );
          await waitFor(() => heard.length === 1, 3_000);
          expect(brickErrors(error)).toEqual([]);
        } finally {
          error.mockRestore();
        }
      });

      it("does not let the wake-up of a transaction that ended fail on its connection", async () => {
        const { db, run, items, heard, ctx } = await setup(engine);
        const error = spyOn(console, "error").mockImplementation(() => {});
        try {
          for (let id = 10; id < 15; id++)
            await run(
              db.transaction((tx: any) =>
                Effect.gen(function* () {
                  yield* tx.insert(items).values({ label: `n${id}` });
                  yield* emitEvent(ctx, "item.refunded", { id });
                }),
              ),
            );
          await waitFor(() => heard.length === 5, 3_000);
          await Bun.sleep(100);
          expect(brickErrors(error)).toEqual([]);
        } finally {
          error.mockRestore();
        }
      });
    },
  );
