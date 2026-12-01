import { describe, expect, it } from "bun:test";
import { integer, pgTable, serial, text } from "drizzle-orm/pg-core";
import { Effect, Layer } from "effect";
import {
  brick,
  defineDatabase,
  defineListener,
  defineService,
  emitEvent,
  outboxTable,
  runInTransaction,
  syncSchema,
  type BrickApp,
  type EventDelivery,
} from "../src";
import { sync, waitFor } from "./events-helpers";
import {
  cleanupAfterAll,
  requireDatabase,
  unique,
  useDatabase,
} from "./postgres";

const url = requireDatabase("app-run.postgres");
const suite = url ? describe : describe.skip;
useDatabase();

suite("app.runPromise on Postgres", () => {
  it("records an event from outside a request in the Postgres outbox, joined to a transaction", async () => {
    const suffix = unique();
    const items = pgTable(`items_${suffix}`, {
      id: serial("id").primaryKey(),
      label: text("label").notNull(),
      count: integer("count").notNull().default(0),
    });
    const outbox = outboxTable("postgres", { name: `outbox_${suffix}` });
    cleanupAfterAll(
      `drop table if exists "items_${suffix}", "outbox_${suffix}"`,
    );
    const database = defineDatabase({
      postgres: url!,
      tables: { items, outbox },
    });
    const heard: EventDelivery[] = [];
    const app: BrickApp = brick({
      services: [defineService(`app_run_pg_${suffix}`, { database })],
      layer: Layer.effectDiscard(syncSchema(database)).pipe(
        Layer.provide(database.layer),
      ) as Layer.Layer<never, any, never>,
      events: {
        listeners: [
          defineListener({
            name: "heard",
            on: "mail.*",
            run: (delivery) => sync(() => heard.push(delivery)),
          }),
        ],
        dispatch: { timer: false },
      },
      requestLogging: false,
      docs: false,
    });
    const write = (label: string, fail: boolean) =>
      app.runPromise(
        Effect.flatMap(database.Database, (db: any) =>
          runInTransaction(db, (tx) =>
            Effect.gen(function* () {
              yield* tx.insert(items).values({ label });
              yield* emitEvent({ db }, "mail.queued", {
                label,
              });
              if (fail) return yield* Effect.fail(new Error("boom"));
            }),
          ),
        ),
      );
    // From a timer, as a library callback would.
    await new Promise<void>((resolve, reject) =>
      setTimeout(() => write("kept", false).then(() => resolve(), reject), 1),
    );
    await expect(write("undone", true)).rejects.toThrow("boom");
    await app.events!.drain();
    await waitFor(() => heard.length === 1);
    expect(heard.map((d) => (d.payload as any).label)).toEqual(["kept"]);
    const rows: any[] = await app.runPromise<any, unknown>(
      Effect.flatMap(
        database.Database,
        (db: any) => db.select().from(items) as Effect.Effect<any>,
      ),
    );
    expect(rows.map((row) => row.label)).toEqual(["kept"]);
    await app.stop();
  });
});
