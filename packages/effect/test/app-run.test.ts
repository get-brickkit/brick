import { describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Fiber, Layer } from "effect";
import {
  brick,
  defineDatabase,
  defineListener,
  defineService,
  emitEvent,
  outboxTable,
  runInTransaction,
  type EventDelivery,
} from "../src";
import { OUTBOX_DDL, sync } from "./events-helpers";
import { track } from "./helpers";

const items = sqliteTable("items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  label: text("label").notNull(),
});
const outbox = outboxTable("sqlite");

let serial = 0;
function setup(stops = track) {
  const heard: EventDelivery[] = [];
  const database = defineDatabase({
    tables: { items, outbox },
    sqlite: ":memory:",
  });
  const service = defineService(`app_run_${++serial}`, { database });
  const app = stops(
    brick({
      services: [service],
      layer: Layer.effectDiscard(
        Effect.flatMap(database.Database, (db: any) =>
          Effect.andThen(
            db.run(
              sql`create table if not exists items (id integer primary key autoincrement, label text not null)`,
            ),
            db.run(OUTBOX_DDL),
          ),
        ),
      ).pipe(Layer.provide(database.layer)) as Layer.Layer<never, any, never>,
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
    }),
  );
  const emit = (name: string, payload: unknown) => emitEvent(name, payload);
  return { app, database, heard, emit };
}

describe("app.runPromise and app.runFork", () => {
  it("is what a bare Effect.runPromise lacks: the app's events", async () => {
    const { emit } = setup();
    await expect(
      Effect.runPromise(emit("mail.queued", { to: "a@x.test" }) as any),
    ).rejects.toThrow("the app has no events");
  });

  it("emits from a timer callback, outside any request", async () => {
    const { app, heard, emit } = setup();
    await new Promise<void>((resolve, reject) =>
      setTimeout(
        () =>
          app
            .runPromise(emit("mail.queued", { to: "a@x.test" }))
            .then(() => resolve(), reject),
        1,
      ),
    );
    await app.events!.drain();
    expect(heard).toMatchObject([
      { name: "mail.queued", payload: { to: "a@x.test" } },
    ]);
  });

  it("emits from a plain async function, before and after start()", async () => {
    const { app, heard, emit } = setup();
    const queueMail = (to: string) =>
      app.runPromise(emit("mail.queued", { to }));
    await queueMail("before@x.test");
    await app.start();
    await queueMail("after@x.test");
    await app.events!.drain();
    expect(heard.map((d) => (d.payload as any).to).sort()).toEqual([
      "after@x.test",
      "before@x.test",
    ]);
  });

  it("joins a transaction opened inside the effect, and rolls back with it", async () => {
    const { app, database, heard, emit } = setup();
    const write = (label: string, fail: boolean) =>
      app.runPromise(
        Effect.flatMap(database.Database, (db: any) =>
          runInTransaction(db, (tx) =>
            Effect.gen(function* () {
              yield* tx
                .insert(items)
                .values({ label }) as Effect.Effect<unknown>;
              yield* emit("mail.queued", { label });
              if (fail) return yield* Effect.fail(new Error("boom"));
            }),
          ),
        ),
      );
    await write("kept", false);
    await expect(write("undone", true)).rejects.toThrow("boom");
    await app.events!.drain();
    expect(heard.map((d) => (d.payload as any).label)).toEqual(["kept"]);
    const rows: any[] = await app.runPromise<any, unknown>(
      Effect.flatMap(
        database.Database,
        (db: any) => db.select().from(items) as Effect.Effect<any>,
      ),
    );
    expect(rows.map((row) => row.label)).toEqual(["kept"]);
  });

  it("forks a fiber you can join", async () => {
    const { app, heard, emit } = setup();
    const fiber = app.runFork(emit("mail.queued", { to: "fork@x.test" }));
    await Effect.runPromise(Fiber.join(fiber));
    await app.events!.drain();
    expect(heard).toHaveLength(1);
  });

  it("rejects once the app has stopped", async () => {
    // A second stop() throws on the disposed runtime, so this app is not tracked.
    const { app, emit } = setup((made) => made);
    await app.runPromise(emit("mail.queued", {}));
    await app.stop();
    await expect(app.runPromise(emit("mail.queued", {}))).rejects.toThrow(
      "the app has stopped",
    );
    expect(() => app.runFork(emit("mail.queued", {}))).toThrow(
      "the app has stopped",
    );
  });
});
