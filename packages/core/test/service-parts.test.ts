import { describe, expect, it } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer, Schema } from "effect";
import * as Brick from "../src";
import { defineListener, defineSchedule } from "../src";
import { sync, waitFor } from "./events-helpers";
import { definePartElsewhere } from "./fixtures/define-elsewhere";
import { track } from "./helpers";

const notes = sqliteTable("notes", { body: text("body").primaryKey() });

/** A database of its own, with its tables made when the app starts. */
function makeDatabase<const T extends Record<string, unknown>>(
  tables: T,
  name = "main",
) {
  const database = Brick.Database(name, {
    tables: { notes, ...tables },
    sqlite: ":memory:",
  });
  const migrate = Layer.effectDiscard(Brick.syncSchema(database)).pipe(
    Layer.provide(database.layer),
  );
  return { database, migrate };
}

/** `orders`, which records `orders.shipped` when its action runs. */
function makeOrders() {
  const { database, migrate } = makeDatabase({
    outbox: Brick.outboxTable("sqlite"),
    schedules: Brick.scheduleTable("sqlite"),
  });
  const orders = Brick.Service("orders", {
    database,
    events: { shipped: Schema.Struct({ id: Schema.String }) },
  });
  const ship = orders.action({
    name: "ship",
    input: Schema.Struct({ id: Schema.String }),
    execute: ({ input }) => Brick.emitEvent(orders.events.shipped, input),
  });
  return { orders, ship, database, migrate };
}

const silent = { requestLogging: false, docs: false } as const;
const manual = { dispatch: { timer: false } } as const;

describe("service.listener", () => {
  it("writes with ctx.db, in an app with no events option", async () => {
    const { orders, ship, database, migrate } = makeOrders();
    orders.listener({
      name: "note-shipped",
      on: orders.events.shipped,
      run: ({ payload, ctx }) =>
        ctx.db.insert(notes).values({ body: payload.id }),
    });
    const app = track(
      Brick.App({ services: [orders], layer: migrate, ...silent }),
    );
    expect(app.definition.events?.dispatch).toBe(true);
    await app.start();
    await app.runPromise(ship.run({ id: "o1" }));
    await app.events!.drain();
    expect(
      await app.runPromise(
        Effect.flatMap(database.Database, (db) => db.select().from(notes)),
      ),
    ).toEqual([{ body: "o1" }]);
  });

  it("handles another service's event and writes to its own database", async () => {
    const { orders, ship, database, migrate } = makeOrders();
    const own = makeDatabase({}, "own");
    const reports = Brick.Service("reports", { database: own.database });
    reports.listener({
      name: "add-to-report",
      on: orders.events.shipped,
      run: function* ({ payload, deliveryId, ctx }) {
        yield* ctx.db
          .insert(notes)
          .values({ body: `${payload.id} ${deliveryId.split(":")[1]}` });
      },
    });
    const app = track(
      Brick.App({
        services: [orders, reports],
        layer: Layer.merge(migrate, own.migrate),
        events: manual,
        ...silent,
      }),
    );
    await app.runPromise(ship.run({ id: "o1" }));
    expect(await app.events!.drain()).toBe(1);
    const rows = (handle: typeof database | typeof own.database) =>
      app.runPromise(
        Effect.flatMap(handle.Database as typeof database.Database, (db) =>
          db.select().from(notes),
        ),
      );
    expect(await rows(own.database)).toEqual([{ body: "o1 add-to-report" }]);
    expect(await rows(database)).toEqual([]);
  });

  it("gives run no db without a database, no request, and what `uses` names from the layer", async () => {
    const { orders, ship, migrate } = makeOrders();
    class Mailer extends Context.Service<
      Mailer,
      { send: (to: string) => Effect.Effect<void> }
    >()("parts/Mailer") {}
    const sent: string[] = [];
    let ctxSeen: object | undefined;
    const mailing = Brick.Service("mailing", { uses: [Mailer] });
    mailing.listener({
      name: "mail",
      on: orders.events.shipped,
      run: function* ({ payload, ctx }) {
        ctxSeen = ctx;
        yield* (yield* Mailer).send(payload.id);
      },
    });
    const app = track(
      Brick.App({
        services: [orders, mailing],
        layer: Layer.merge(
          migrate,
          Layer.succeed(Mailer)({ send: (to) => sync(() => sent.push(to)) }),
        ),
        events: manual,
        ...silent,
      }),
    );
    await app.runPromise(ship.run({ id: "o1" }));
    await app.events!.drain();
    expect(sent).toEqual(["o1"]);
    expect(ctxSeen).toEqual({});
  });

  it("retries by the config defineListener takes", async () => {
    const { orders, ship, migrate } = makeOrders();
    class Refused extends Schema.TaggedError<Refused>()("Refused", {}) {}
    orders.listener({
      name: "refuse",
      on: orders.events.shipped,
      errors: [Refused],
      retry: (error) => (error._tag === "Refused" ? "dead" : "retry"),
      run: () => Effect.fail(new Refused()),
    });
    const app = track(
      Brick.App({
        services: [orders],
        layer: migrate,
        events: manual,
        ...silent,
      }),
    );
    await app.runPromise(ship.run({ id: "o1" }));
    await app.events!.drain();
    expect(await app.events!.counts()).toMatchObject({ dead: 1 });
  });

  it("runs as a durable workflow with workflow: true", async () => {
    const { orders, ship, database, migrate } = makeOrders();
    const durable = Brick.Service("durable", {
      database,
      uses: [Brick.WorkflowEngine.WorkflowEngine],
    });
    durable.listener({
      name: "fulfil",
      on: orders.events.shipped,
      workflow: true,
      run: function* ({ payload, ctx }) {
        const body = yield* Brick.Activity.make({
          name: "reserve",
          success: Schema.String,
          execute: Effect.succeed(`reserved ${payload.id}`),
        });
        yield* ctx.db.insert(notes).values({ body });
      },
    });
    const app = track(
      Brick.App({
        services: [orders, durable],
        layer: Layer.merge(migrate, Brick.workflowEngine(database)),
        events: manual,
        ...silent,
      }),
    );
    expect(app.definition.events!.listeners).toEqual([
      { name: "fulfil", on: ["orders.shipped"], kind: "workflow" },
    ]);
    await app.runPromise(ship.run({ id: "o1" }));
    await app.events!.drain();
    const rows = () =>
      app.runPromise(
        Effect.flatMap(database.Database, (db) => db.select().from(notes)),
      );
    await waitFor(async () => (await rows()).length > 0);
    expect(await rows()).toEqual([{ body: "reserved o1" }]);
  });

  it("validates as defineListener does", () => {
    const service = Brick.Service("orders");
    expect(() =>
      service.listener({ name: "a:b", on: "x", run: () => Effect.void }),
    ).toThrow("must not contain ':'");
    expect(() =>
      service.listener({ name: "a", on: "x", run: undefined as never }),
    ).toThrow("run must be a function");
    expect(service.listListeners()).toEqual([]);
  });
});

describe("service.schedule", () => {
  it("writes with ctx.db, in an app with no events option", async () => {
    const { orders, database, migrate } = makeOrders();
    orders.schedule({
      name: "nightly",
      cron: "0 3 * * *",
      run: ({ schedule, trigger, ctx }) =>
        ctx.db.insert(notes).values({ body: `${schedule} ${trigger}` }),
    });
    const app = track(
      Brick.App({ services: [orders], layer: migrate, ...silent }),
    );
    const { schedules } = app.events!;
    expect(await schedules!.trigger("nightly")).toBe(true);
    expect(await schedules!.drain()).toBe(1);
    expect(
      await app.runPromise(
        Effect.flatMap(database.Database, (db) => db.select().from(notes)),
      ),
    ).toEqual([{ body: "nightly manual" }]);
  });
});

describe("a service's parts in an app", () => {
  it("run beside events.listeners, events.schedules and a plugin's listeners", async () => {
    const { orders, ship, migrate } = makeOrders();
    const heard: string[] = [];
    const hear = (delivery: Brick.EventDelivery) =>
      sync(() => heard.push(delivery.listener));
    const own = orders.listener({
      name: "own",
      on: orders.events.shipped,
      run: hear,
    });
    orders.schedule({ name: "own", every: "1h", run: () => Effect.void });
    const plugin = Brick.Plugin({
      name: "@acme/hears",
      app: ({ listeners }) =>
        listeners(defineListener({ name: "plugin", on: "*", run: hear })),
    });
    const app = track(
      Brick.App({
        services: [orders],
        layer: migrate,
        plugins: [plugin()],
        events: {
          ...manual,
          // Listed too, as an app that moved to `service.listener` may leave it: it is one listener.
          listeners: [
            own,
            defineListener({ name: "listed", on: "orders.*", run: hear }),
          ],
          schedules: [
            defineSchedule({
              name: "listed",
              every: "1h",
              run: () => Effect.void,
            }),
          ],
        },
        ...silent,
      }),
    );
    await app.runPromise(ship.run({ id: "o1" }));
    expect(await app.events!.drain()).toBe(3);
    expect(heard.sort()).toEqual(["listed", "own", "plugin"]);
    expect(app.definition.events!.schedules!.map(({ name }) => name)).toEqual([
      "listed",
      "own",
    ]);
  });

  it("throw when two services give them one name", () => {
    const { orders } = makeOrders();
    const { database } = makeDatabase({}, "own");
    const other = Brick.Service("other", { database });
    for (const service of [orders, other])
      service.listener({ name: "same", on: "x", run: () => Effect.void });
    const create = () => Brick.App({ services: [orders, other], ...silent });
    expect(create).toThrow("Duplicate event listener 'same'");
    expect(create).toThrow(Brick.DuplicateNameError);

    const third = Brick.Service("third");
    for (const service of [orders, third])
      service.schedule({ name: "same", every: "1h", run: () => Effect.void });
    expect(() => Brick.App({ services: [orders, third], ...silent })).toThrow(
      "Duplicate schedule 'same'",
    );
  });

  it("replace a part the same file defines again, and refuse one from another file", () => {
    const service = Brick.Service("orders");
    for (const kind of ["listener", "schedule"] as const) {
      const config = {
        name: "ship",
        run: () => Effect.void,
        ...(kind === "listener" ? { on: "x" } : { every: "1h" }),
      } as any;
      // An action of the same name is another thing.
      service.action({ name: "ship", execute: () => Effect.void });
      const list = () =>
        kind === "listener" ? service.listListeners() : service.listSchedules();
      const defined = [1, 2].map(() => (service as any)[kind](config));
      expect(list()).toEqual([defined[1]!]);
      expect(() => definePartElsewhere(service, kind, config)).toThrow(
        `Brick: duplicate ${kind} "ship" in service "orders"`,
      );
    }
  });

  it("leave with a plugin whose setup fails", () => {
    const { orders } = makeOrders();
    const broken = Brick.Plugin({
      name: "@acme/broken",
      service: ({ service }): void => {
        service.listener({ name: "a", on: "x", run: () => Effect.void });
        service.schedule({ name: "a", every: "1h", run: () => Effect.void });
        throw new Error("setup failed");
      },
    });
    expect(() => orders.use(broken())).toThrow("setup failed");
    expect(orders.listListeners()).toEqual([]);
    expect(orders.listSchedules()).toEqual([]);
  });

  it("add no events to an app without any", () => {
    const app = Brick.App({ services: [Brick.Service("bare")], ...silent });
    expect(app.events).toBeUndefined();
    expect(app.definition.events).toBeUndefined();
  });
});
