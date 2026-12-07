import { describe, expect, it } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Layer, Logger, References, Schema } from "effect";
import {
  brick,
  defineDatabase,
  defineListener,
  defineService,
  emitEvent,
  type EventDelivery,
  outboxTable,
  runInTransaction,
  scheduleTable,
} from "../src";
import { OUTBOX_DDL, SCHEDULES_DDL } from "./events-helpers";
import { postJson, track } from "./helpers";

const items = sqliteTable("call_items", {
  id: integer("id").primaryKey(),
  label: text("label"),
});

let serial = 0;

/** A service over an in-memory database with the outbox and schedule tables created. */
function setup(catalog = true) {
  const database = defineDatabase({
    tables: {
      items,
      outbox: outboxTable("sqlite"),
      schedules: scheduleTable("sqlite"),
    },
    sqlite: ":memory:",
  });
  const events = {
    placed: Schema.Struct({ id: Schema.String }),
  };
  const service = defineService(
    `call_${++serial}`,
    catalog ? { database, events } : { database },
  );
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db: any) =>
      Effect.andThen(db.run(OUTBOX_DDL), db.run(SCHEDULES_DDL)),
    ),
  ).pipe(Layer.provide(database.layer)) as Layer.Layer<never, any, never>;
  return { service, migrate };
}

const withListener = (
  service: ReturnType<typeof setup>["service"],
  migrate: Layer.Layer<never, any, never>,
  run: (delivery: EventDelivery) => Effect.Effect<void>,
) =>
  track(
    brick({
      services: [service],
      layer: migrate,
      events: {
        listeners: [defineListener({ name: "seen", on: "*", run })],
        dispatch: { timer: false },
      },
      requestLogging: false,
      docs: false,
    }),
  );

describe("emitEvent without a ctx", () => {
  it("records from an action, with the call's trace id", async () => {
    const { service, migrate } = setup();
    const seen: unknown[] = [];
    service.action({
      name: "place",
      execute: function* () {
        yield* emitEvent(service.events.placed, { id: "o1" });
      },
    });
    const app = withListener(service, migrate, ({ name, payload, traceId }) =>
      Effect.sync(() => void seen.push([name, payload, traceId])),
    );
    const response = await postJson(
      app,
      `/api/${service.name}/place`,
      {},
      { "x-trace-id": "tr_mine" },
    );
    expect(response.status).toBe(200);
    await app.events!.drain();
    expect(seen).toEqual([[`${service.name}.placed`, { id: "o1" }, "tr_mine"]]);
  });

  it("commits with the transaction it is in, or not at all", async () => {
    const { service, migrate } = setup();
    const seen: string[] = [];
    service.action({
      name: "place",
      input: Schema.Struct({ fail: Schema.Boolean }),
      execute: ({ ctx, input }) =>
        runInTransaction(ctx.db, () =>
          Effect.gen(function* () {
            yield* emitEvent(service.events.placed, { id: "o1" });
            if (input.fail) yield* Effect.fail("rolled back");
          }),
        ).pipe(Effect.ignore),
    });
    const app = withListener(service, migrate, ({ payload }) =>
      Effect.sync(() => void seen.push((payload as { id: string }).id)),
    );
    await postJson(app, `/api/${service.name}/place`, { fail: true });
    await app.events!.drain();
    expect(seen).toEqual([]);
    await postJson(app, `/api/${service.name}/place`, { fail: false });
    await app.events!.drain();
    expect(seen).toEqual(["o1"]);
  });

  it("records from a listener and from app.runPromise, outside any call", async () => {
    const { service, migrate } = setup(false);
    const seen: string[] = [];
    const app = withListener(service, migrate, ({ name }) =>
      name === `${service.name}.first`
        ? emitEvent(`${service.name}.second`, {})
        : Effect.sync(() => void seen.push(name)),
    );
    await app.runPromise(emitEvent(`${service.name}.first`, {}));
    await app.events!.drain();
    await app.events!.drain();
    expect(seen).toEqual([`${service.name}.second`]);
  });
});

describe("Effect.log", () => {
  it("carries the request id and trace id of the call, and reaches captured logs", async () => {
    const lines: string[] = [];
    const { service } = setup();
    service.action({
      name: "hello",
      execute: function* () {
        yield* Effect.log("hello", { id: 7 });
        yield* Effect.logError("careful");
      },
    });
    const logs = Logger.layer([
      Logger.make(({ message, fiber }) => {
        lines.push(
          JSON.stringify([
            message,
            fiber.getRef(References.CurrentLogAnnotations),
          ]),
        );
      }),
    ]);
    const app = track(
      brick({
        services: [service],
        layer: logs,
        requestLogging: false,
        docs: false,
      }),
    );
    const response = await postJson(
      app,
      `/api/${service.name}/hello`,
      {},
      { "x-request-id": "req_mine", "x-trace-id": "tr_mine" },
    );
    expect(response.status).toBe(200);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      [["hello", { id: 7 }], { requestId: "req_mine", traceId: "tr_mine" }],
      [["careful"], { requestId: "req_mine", traceId: "tr_mine" }],
    ]);
  });
});
