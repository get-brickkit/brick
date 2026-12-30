import {
  afterAll,
  afterEach,
  describe,
  expect,
  it,
  setSystemTime,
  spyOn,
} from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Clock,
  Context,
  Effect,
  Layer,
  Logger,
  ManagedRuntime,
  References,
  Schema,
} from "effect";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { eq, sql } from "drizzle-orm";
import * as Brick from "../src";
import { makeEvents } from "../src/events/catalog";
import { makeListener } from "../src/events/listener";
import { CurrentCall } from "../src/context";
import { DashboardIdentity } from "../src/dashboard-identity";
import { createEvents } from "../src/events/hub";
import { AppStorage } from "../src/storage";
import { disposeAfter, OUTBOX_DDL, sync, waitFor } from "./events-helpers";
import { backlogSuite, claimSuite, type ListenerConfig } from "./events-suite";
import { postJson, track } from "./helpers";
import { durable } from "../../workflows/src";

const items = sqliteTable("items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  label: text("label").notNull(),
});
const outbox = Brick.outboxTable("sqlite");

const dir = mkdtempSync(join(tmpdir(), "brick-events-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let serial = 0;

const migrate = (
  database: Brick.AnyDatabaseHandle,
): Layer.Layer<never, any, never> =>
  Layer.effectDiscard(
    Effect.flatMap(database.Database, (db) =>
      Effect.andThen(
        db.run(
          sql`create table if not exists items (id integer primary key autoincrement, label text not null)`,
        ),
        db.run(OUTBOX_DDL),
      ),
    ),
  ).pipe(Layer.provide(database.layer)) as Layer.Layer<never, any, never>;

/** An app's events over a database of their own, built the way `Brick.App` builds them. */
async function setup(
  listeners: ListenerConfig[],
  dispatch: object | false = {},
  sqlite: string = ":memory:",
  extra: Layer.Layer<never> = Layer.empty,
) {
  const database = Brick.Database("main", {
    tables: { items, outbox },
    sqlite,
  });
  const service = Brick.Service(`events_test_${++serial}`, { database });
  const options: Parameters<typeof createEvents>[0] = {
    listeners: listeners.map((config) => makeListener(config)),
    dispatch: dispatch && { timer: false, maxBackoffMs: 5, ...dispatch },
  };
  const events = createEvents(options, [service]);
  const runtime = disposeAfter(
    ManagedRuntime.make(
      events.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(database.layer, migrate(database), extra),
        ),
      ),
    ),
  );
  const db = await runtime.runPromise(database.Database);
  const hub = events.bind(runtime);
  const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
    runtime.runPromise(effect as Effect.Effect<A, E, never>);
  const rows = (): Promise<any[]> => run(db.select().from(outbox));
  const record = (
    name = "item.create",
    payload: unknown = { id: 1 },
    context: { traceId?: string; source?: string } = {
      traceId: "tr_9",
      source: "s.i",
    },
  ) =>
    run(
      Brick.Events.use((events) =>
        events.transaction(db, context, (_tx, rec) => rec(name, payload)),
      ),
    );
  return {
    database,
    service,
    db,
    events,
    hub,
    runtime,
    run,
    rows,
    record,
    outbox,
  };
}

/** Delivers until `done` holds: retries wait out their (short) backoff. */
const settle = (
  hub: { drain(): Promise<number> },
  done: () => boolean | Promise<boolean>,
) => waitFor(async () => (await hub.drain(), done()));

/** The SQL statements bun:sqlite runs while `body` does. */
async function sqlDuring(body: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const query = Database.prototype.query;
  const spy = spyOn(Database.prototype, "query").mockImplementation(function (
    this: Database,
    text: string,
    ...rest: any[]
  ) {
    seen.push(text);
    return (query as any).call(this, text, ...rest);
  });
  try {
    await body();
  } finally {
    spy.mockRestore();
  }
  return seen;
}

const claimSelects = (statements: string[]) =>
  statements.filter(
    (text) => text.startsWith("select") && text.includes('from "brick_outbox"'),
  );
const claims = (statements: string[]) =>
  statements.filter((text) => text === "BEGIN IMMEDIATE").length;

/** Hubs a test started with a short timer: stopped after it, so none ticks on past its database. */
const started: { stop(): Promise<void> }[] = [];
const startHub = async (hub: {
  start(): Promise<void>;
  stop(): Promise<void>;
}) => {
  started.push(hub);
  await hub.start();
};
afterEach(async () => {
  await Promise.all(started.splice(0).map((hub) => hub.stop().catch(() => {})));
});

const noop = () => Effect.void;

it("delivers an event whose payload is null", async () => {
  const seen: unknown[] = [];
  const run = ({ payload }: Brick.EventDelivery) =>
    sync(() => seen.push(payload));
  const { hub, record, rows } = await setup([
    { name: "one", on: "item.*", run },
    { name: "two", on: "item.*", run },
  ]);
  await record("item.cleared", null);
  await hub.drain();
  expect(seen).toEqual([null, null]);
  expect((await rows()).map(({ status }) => status)).toEqual([
    "delivered",
    "delivered",
  ]);
});

describe("makeListener", () => {
  const run = noop;
  it("refuses a bad name, no event, and a bad attempt count", () => {
    expect(() => makeListener({ name: "", on: "a", run })).toThrow(
      "needs a name",
    );
    expect(() => makeListener({ name: "a:b", on: "a", run })).toThrow(
      "must not contain ':'",
    );
    expect(() => makeListener({ name: "a", on: [], run })).toThrow(
      "listens for nothing",
    );
    expect(() =>
      makeListener({ name: "a", on: "a", run, maxAttempts: 0 }),
    ).toThrow("maxAttempts");
  });

  it("refuses a bad concurrency and a bad claim timeout", () => {
    const base = { name: "a", on: "a", run: noop };
    for (const concurrency of [0, -1, 1.5, Number.NaN])
      expect(() => makeListener({ ...base, concurrency })).toThrow(
        "concurrency must be a positive integer",
      );
    for (const claimTimeout of [0, -1, "Infinity", "nonsense" as any])
      expect(() => makeListener({ ...base, claimTimeout })).toThrow(
        "claimTimeout must be a positive, finite duration",
      );
    expect(
      makeListener({ ...base, concurrency: 2, claimTimeout: "5 minutes" }),
    ).toMatchObject({ concurrency: 2, claimTimeout: "5 minutes" });
  });

  it("refuses a bad rateLimit", () => {
    const base = { name: "a", on: "x", run };
    for (const rateLimit of [
      null,
      {},
      [],
      { max: 0, windowMs: 1 },
      { max: 1, windowMs: 1.5 },
      { max: 1 },
    ])
      expect(() => makeListener({ ...base, rateLimit } as any)).toThrow(
        "Event listener 'a': rateLimit needs max and windowMs as positive integers",
      );
    for (const [option, value] of [
      ["per", "ip"],
      ["whenStorageDown", "reject"],
    ] as const)
      expect(() =>
        makeListener({
          ...base,
          rateLimit: { max: 1, windowMs: 1, [option]: value },
        }),
      ).toThrow(
        `Event listener 'a': \`${option}\` would be ignored in its rateLimit`,
      );
    const rateLimit = { max: 5, windowMs: 2000 };
    expect(makeListener({ ...base, rateLimit }).rateLimit).toEqual(rateLimit);
  });

  it("refuses concurrency, rateLimit and claimTimeout on a workflow listener", () => {
    const base = { name: "a", on: "a", run: durable(noop) };
    expect(() => makeListener({ ...base, concurrency: 2 } as any)).toThrow(
      "Event listener 'a': concurrency does not apply to a workflow listener",
    );
    expect(() =>
      makeListener({ ...base, claimTimeout: "1 minute" } as any),
    ).toThrow(
      "Event listener 'a': claimTimeout does not apply to a workflow listener",
    );
    expect(() =>
      makeListener({ ...base, rateLimit: { max: 1, windowMs: 1 } } as any),
    ).toThrow(
      "Event listener 'a': rateLimit does not apply to a workflow listener",
    );
    expect(makeListener(base).workflow).toBe(true);
  });

  it("accepts one name or a list", () => {
    expect(makeListener({ name: "a", on: "x", run }).on).toEqual(["x"]);
    expect(makeListener({ name: "a", on: ["x", "y.*"], run }).on).toEqual([
      "x",
      "y.*",
    ]);
  });

  it("types the payload of a declared event, and decodes it", async () => {
    const orders = makeEvents("orders", {
      shipped: Schema.Struct({
        id: Schema.String,
        at: Schema.DateFromString,
      }),
    });
    const heard: unknown[] = [];
    const listener = makeListener({
      name: "notify",
      on: orders.shipped,
      run: ({ payload }) => {
        const typed: { id: string; at: Date } = payload;
        return sync(() => heard.push(typed));
      },
    });
    expect(listener.on).toEqual(["orders.shipped"]);
    await Effect.runPromise(
      listener.run({
        id: "e",
        name: "orders.shipped",
        payload: { id: "o1", at: "2026-01-01T00:00:00.000Z" },
        occurredAt: new Date().toISOString(),
        listener: "notify",
        deliveryId: "e:notify",
        attempt: 1,
      }) as Effect.Effect<void>,
    );
    expect(heard).toEqual([{ id: "o1", at: new Date("2026-01-01T00:00:00Z") }]);
  });
});

describe("EventsHub", () => {
  it("warns when events are set but no database has an outbox", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const plain = Brick.Service(`events_test_${++serial}`, {
      database: Brick.Database("plain", {
        tables: { items },
        sqlite: ":memory:",
      }),
    });
    createEvents(
      { listeners: [makeListener({ name: "a", on: "x", run: noop })] },
      [plain],
    );
    expect(warn.mock.calls[0]?.[0]).toContain(
      "no service database has an outbox table",
    );
  });

  it("describes itself as plain data that survives structured clone", async () => {
    const { events, service } = await setup([
      { name: "a", on: ["x", "y.*"], run: noop },
    ]);
    const described = events.describe();
    expect(() => structuredClone(described)).not.toThrow();
    expect(described).toEqual({
      listeners: [{ name: "a", on: ["x", "y.*"], kind: "handler" }],
      dispatch: true,
      recorders: [service.name],
    });
  });
});

describe("recording events", () => {
  it("commits the events with the write, one row per listener", async () => {
    const { db, run, rows } = await setup([
      { name: "mail", on: "item.create", run: noop },
      { name: "audit", on: "item.*", run: noop },
      { name: "all", on: "*", run: noop },
      { name: "other", on: "order.create", run: noop },
    ]);
    await run(
      Brick.Events.use((events) =>
        events.transaction(
          db,
          { traceId: "tr_1", source: "svc.item" },
          (tx, record) =>
            Effect.gen(function* () {
              yield* tx.insert(items).values({ label: "a" });
              yield* record("item.create", { id: 1, row: { label: "a" } });
            }),
        ),
      ),
    );

    expect(await run(db.select().from(items))).toHaveLength(1);
    const recorded = await rows();
    expect(recorded.map((row) => row.listener).sort()).toEqual([
      "all",
      "audit",
      "mail",
    ]);
    const [first] = recorded;
    expect(first).toMatchObject({
      name: "item.create",
      payload: { id: 1, row: { label: "a" } },
      traceId: "tr_1",
      source: "svc.item",
      status: "pending",
      attempts: 0,
    });
    expect(new Set(recorded.map((row) => row.eventId)).size).toBe(1);
    expect(recorded.map((row) => row.id).sort()).toEqual([
      `${first.eventId}:all`,
      `${first.eventId}:audit`,
      `${first.eventId}:mail`,
    ]);
  });

  it("records nothing, and undoes the write, when the transaction fails", async () => {
    const { db, run, rows } = await setup([
      { name: "mail", on: "item.create", run: noop },
    ]);
    await expect(
      run(
        Brick.Events.use((events) =>
          events.transaction(db, {}, (tx, record) =>
            Effect.gen(function* () {
              yield* tx.insert(items).values({ label: "a" });
              yield* record("item.create", { id: 1 });
              return yield* Effect.fail(new Error("boom"));
            }),
          ),
        ),
      ),
    ).rejects.toThrow("boom");
    expect(await run(db.select().from(items))).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });

  it("records nothing for an event nobody listens for", async () => {
    const { run, record, rows } = await setup([
      { name: "mail", on: "item.create", run: noop },
    ]);
    expect(
      await run(
        Brick.Events.use((events) =>
          Effect.succeed(events.wants("item.create")),
        ),
      ),
    ).toBe(true);
    expect(
      await run(
        Brick.Events.use((events) =>
          Effect.succeed(events.wants("item.delete")),
        ),
      ),
    ).toBe(false);
    await record("item.delete", { id: 1 });
    expect(await rows()).toHaveLength(0);
  });

  it("lets transactions on one SQLite database take turns", async () => {
    const { db, run, rows } = await setup([
      { name: "mail", on: "item.create", run: noop },
    ]);
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        run(
          Brick.Events.use((events) =>
            events.transaction(db, {}, (tx, record) =>
              Effect.gen(function* () {
                yield* tx.insert(items).values({ label: `item ${index}` });
                yield* Effect.sleep(1);
                yield* record("item.create", { index });
              }),
            ),
          ),
        ),
      ),
    );
    expect(await run(db.select().from(items))).toHaveLength(20);
    expect(new Set((await rows()).map((row) => row.eventId)).size).toBe(20);
  });
});

describe("delivering events", () => {
  claimSuite(setup, startHub);
  backlogSuite(setup);

  it("runs the listener with the delivery, then marks the row delivered", async () => {
    const seen: Brick.EventDelivery[] = [];
    const ctx = await setup([
      { name: "mail", on: "item.create", run: (d) => sync(() => seen.push(d)) },
    ]);
    await ctx.record();
    expect(await ctx.hub.drain()).toBe(1);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      name: "item.create",
      payload: { id: 1 },
      traceId: "tr_9",
      source: "s.i",
      listener: "mail",
      attempt: 1,
    });
    expect(seen[0]!.deliveryId).toBe(`${seen[0]!.id}:mail`);
    expect(Number.isNaN(Date.parse(seen[0]!.occurredAt))).toBe(false);
    expect(await ctx.hub.counts()).toEqual({
      pending: 0,
      claimed: 0,
      delivered: 1,
      dead: 0,
    });
  });

  it("gives a listener the services of the app's layer", async () => {
    const seen: string[] = [];
    const Greeter = Context.Service<{ hello: string }, { hello: string }>(
      "test/Greeter",
    );
    const database = Brick.Database("main", {
      tables: { items, outbox },
      sqlite: ":memory:",
    });
    const service = Brick.Service(`events_test_${++serial}`, { database });
    service.action({
      name: "emit",
      execute: () => Brick.emitEvent("x", {}),
    });
    const greeting = Brick.Service(`greeting_${serial}`, { uses: [Greeter] });
    greeting.listener({
      name: "greet",
      on: "x",
      run: () => Greeter.use(({ hello }) => sync(() => seen.push(hello))),
    });
    const app = track(
      Brick.App({
        services: [service, greeting],
        layer: Layer.merge(
          migrate(database),
          Layer.succeed(Greeter, { hello: "hi" }),
        ) as Layer.Layer<{ hello: string }, any, never>,
        events: {
          dispatch: { timer: false },
        },
        requestLogging: false,
        docs: false,
      }),
    );
    const response = await app.handle(
      new Request("http://localhost/api/" + service.name + "/emit", {
        method: "POST",
      }),
    );
    expect(response.status).toBe(200);
    expect(await app.events!.drain()).toBe(1);
    expect(seen).toEqual(["hi"]);
  });

  it("delivers each listener of an event independently", async () => {
    const calls: string[] = [];
    const ctx = await setup([
      {
        name: "good",
        on: "item.create",
        run: () => sync(() => calls.push("good")),
      },
      {
        name: "bad",
        on: "item.create",
        run: () => Effect.fail(new Error("nope")),
        maxAttempts: 2,
      },
    ]);
    await ctx.record();
    await ctx.hub.drain();
    expect(calls).toEqual(["good"]);
    await settle(ctx.hub, async () => (await ctx.hub.counts()).dead === 1);
    expect(calls).toEqual(["good"]);
    expect(await ctx.hub.counts()).toEqual({
      pending: 0,
      claimed: 0,
      delivered: 1,
      dead: 1,
    });
  });

  it("counts a listener that dies as a failed delivery", async () => {
    const ctx = await setup([
      {
        name: "crash",
        on: "item.create",
        run: () =>
          Effect.sync(() => {
            throw new Error("thrown");
          }),
        maxAttempts: 1,
      },
    ]);
    await ctx.record();
    await ctx.hub.drain();
    expect(await ctx.rows()).toMatchObject([
      { status: "dead", lastError: "thrown" },
    ]);
  });

  it("retries a failing listener later, with the attempt counted", async () => {
    const attempts: number[] = [];
    const ctx = await setup([
      {
        name: "flaky",
        on: "item.create",
        run: (d) => {
          attempts.push(d.attempt);
          return d.attempt < 3
            ? Effect.fail(new Error(`fail ${d.attempt}`))
            : Effect.void;
        },
      },
    ]);
    await ctx.record();
    // Drain loops while ticks start deliveries: with the clock moving, a slow
    // tick lets the 5 ms backoff pass and the retry run in this same drain.
    setSystemTime(Date.now());
    try {
      await ctx.hub.drain();
    } finally {
      setSystemTime();
    }
    expect(attempts).toEqual([1]);
    expect(await ctx.hub.counts()).toEqual({
      pending: 1,
      claimed: 0,
      delivered: 0,
      dead: 0,
    });
    expect((await ctx.rows())[0].lastError).toBe("fail 1");
    await settle(ctx.hub, () => attempts.length === 3);
    expect(attempts).toEqual([1, 2, 3]);
    expect(await ctx.hub.counts()).toEqual({
      pending: 0,
      claimed: 0,
      delivered: 1,
      dead: 0,
    });
  });

  it("waits longer after each failure, up to maxBackoffMs", async () => {
    const ctx = await setup(
      [
        {
          name: "down",
          on: "item.create",
          run: () => Effect.fail(new Error("down")),
        },
      ],
      { maxBackoffMs: 60_000 },
    );
    await ctx.record();
    const delays: number[] = [];
    for (const attempts of [0, 3, 6]) {
      await ctx.run(
        ctx.db.update(outbox).set({ availableAt: new Date(), attempts }),
      );
      await ctx.hub.drain();
      delays.push((await ctx.rows())[0].availableAt.getTime() - Date.now());
    }
    // At most 1.5 s, then 8 to 12 s, then 60 to 90 s: the cap, not 64 to 96. A slow machine only shortens what is measured.
    expect(delays[0]).toBeLessThanOrEqual(1_500);
    expect(delays[1]).toBeGreaterThan(delays[0]!);
    expect(delays[2]).toBeGreaterThan(delays[1]!);
    expect(delays[2]).toBeLessThanOrEqual(90_000);
  });

  it("parks a delivery as dead when its attempts run out, and retries it on request", async () => {
    let fail = true;
    const ctx = await setup(
      [
        {
          name: "stubborn",
          on: "item.create",
          maxAttempts: 2,
          run: () => (fail ? Effect.fail(new Error("still no")) : Effect.void),
        },
      ],
      { maxBackoffMs: 1 },
    );
    await ctx.record();
    await settle(ctx.hub, async () => (await ctx.hub.counts()).dead === 1);
    expect(await ctx.hub.counts()).toEqual({
      pending: 0,
      claimed: 0,
      delivered: 0,
      dead: 1,
    });
    expect((await ctx.rows())[0]).toMatchObject({
      status: "dead",
      attempts: 2,
      lastError: "still no",
    });

    const [dead] = await ctx.hub.listDead();
    expect(dead).toMatchObject({
      deliveryId: (await ctx.rows())[0].id,
      name: "item.create",
      listener: "stubborn",
      attempts: 2,
      lastError: "still no",
      traceId: "tr_9",
    });

    fail = false;
    expect(await ctx.hub.retryDead()).toBe(1);
    expect(await ctx.hub.listDead()).toEqual([]);
    await ctx.hub.drain();
    expect(await ctx.hub.counts()).toEqual({
      pending: 0,
      claimed: 0,
      delivered: 1,
      dead: 0,
    });
    expect((await ctx.rows())[0].attempts).toBe(1);
  });

  it("parks a delivery whose listener is no longer registered", async () => {
    const file = join(dir, "db.sqlite");
    const ctx = await setup(
      [{ name: "gone", on: "item.create", run: noop }],
      {},
      file,
    );
    await ctx.record();
    const other = await setup([], { timer: false }, file);
    await other.hub.drain();
    expect((await ctx.rows())[0]).toMatchObject({ status: "dead" });
    expect((await ctx.rows())[0].lastError).toContain(
      "No listener named 'gone'",
    );
  });

  it("frees a capped listener's slot when a run fails or dies", async () => {
    let calls = 0;
    let active = 0;
    let peak = 0;
    const ctx = await setup([
      {
        name: "capped",
        on: "item.create",
        concurrency: 1,
        run: () =>
          Effect.suspend(() => {
            peak = Math.max(peak, ++active);
            const attempt = ++calls;
            return (
              attempt === 1
                ? Effect.die(new Error("died"))
                : attempt === 2
                  ? Effect.fail(new Error("failed"))
                  : Effect.void
            ).pipe(Effect.ensuring(sync(() => active--)));
          }),
      },
    ]);
    for (let i = 0; i < 3; i++) await ctx.record();
    await settle(ctx.hub, async () => (await ctx.hub.counts()).delivered === 3);
    expect(calls).toBe(5);
    expect(peak).toBe(1);
  });

  it("interrupts a capped delivery that runs past its claim, so one that never returns does not stop the listener", async () => {
    const lines: string[] = [];
    let calls = 0;
    let interrupted = 0;
    const ctx = await setup(
      [
        {
          name: "capped",
          on: "item.create",
          concurrency: 1,
          run: () =>
            Effect.suspend(() =>
              ++calls === 1
                ? Effect.never.pipe(
                    Effect.onInterrupt(() => sync(() => interrupted++)),
                  )
                : Effect.void,
            ),
        },
      ],
      { timer: true, intervalMs: 10, claimTimeoutMs: 50 },
      ":memory:",
      Logger.layer([
        Logger.make(({ message }) => void lines.push(String(message))),
      ]),
    );
    await startHub(ctx.hub);
    for (let i = 0; i < 3; i++) await ctx.record();
    await waitFor(async () => (await ctx.hub.counts()).delivered === 3);
    // The hung row ran again, as any stale claim does; the other two were delivered.
    expect(calls).toBe(4);
    expect(interrupted).toBe(1);
    const [first] = (await ctx.rows()).sort((a, b) => a.seq - b.seq);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Listener 'capped'");
    expect(lines[0]).toContain(`event ${first.eventId}`);
    expect(lines[0]).toMatch(/\(\d+ ms since claimed\)/);
  });

  it("parks a delivery that never returns once its attempts run out, and delivers the others meanwhile", async () => {
    const calls = { stuck: 0, mail: 0 };
    let interrupted = 0;
    const ctx = await setup(
      [
        {
          name: "stuck",
          on: "item.create",
          run: () =>
            Effect.suspend(() => {
              calls.stuck++;
              return Effect.never;
            }).pipe(Effect.onInterrupt(() => sync(() => interrupted++))),
        },
        {
          name: "mail",
          on: "item.update",
          run: () => sync(() => calls.mail++),
        },
      ],
      // The stuck row, taken again and again, fills both slots of the batch.
      {
        timer: true,
        intervalMs: 5,
        claimTimeoutMs: 30,
        batchSize: 2,
        maxAttempts: 3,
      },
    );
    await startHub(ctx.hub);
    await ctx.record();
    await waitFor(() => calls.stuck === 2);
    await ctx.record("item.update");
    await waitFor(async () => (await ctx.hub.counts()).dead === 1);
    // The last run ends as its claim does, so it may be a moment behind the row.
    await waitFor(() => interrupted === 3);
    expect(calls).toEqual({ stuck: 3, mail: 1 });
    const [dead] = await ctx.hub.listDead();
    expect(dead!.lastError).toContain("ran past its claim timeout");
  });

  it("parks a delivery whose process died on its last attempt, without running it again", async () => {
    let calls = 0;
    const ctx = await setup(
      [{ name: "crash", on: "item.create", run: () => sync(() => calls++) }],
      { claimTimeoutMs: 20, maxAttempts: 2 },
    );
    await ctx.record();
    const died = (attempts: number) =>
      ctx.run(
        ctx.db.update(outbox).set({
          status: "claimed",
          claimedAt: new Date(Date.now() - 1000),
          attempts,
        }),
      );
    await died(2);
    await ctx.hub.drain();
    expect(calls).toBe(0);
    expect((await ctx.rows())[0]).toMatchObject({
      status: "dead",
      attempts: 2,
    });
    // One try is left.
    await died(1);
    await ctx.hub.drain();
    expect(calls).toBe(1);
    expect((await ctx.rows())[0]).toMatchObject({ status: "delivered" });
  });

  it("runs a waiting retry once more when a deploy lowers maxAttempts below its attempts", async () => {
    let calls = 0;
    const ctx = await setup(
      [
        {
          name: "flaky",
          on: "item.create",
          run: () =>
            Effect.suspend(() => {
              calls++;
              return Effect.fail(new Error("still down"));
            }),
        },
      ],
      { maxAttempts: 2 },
    );
    await ctx.record();
    // It failed five times under the old limit.
    await ctx.run(ctx.db.update(outbox).set({ attempts: 5 }));
    await ctx.hub.drain();
    expect(calls).toBe(1);
    expect((await ctx.rows())[0]).toMatchObject({
      status: "dead",
      attempts: 6,
      lastError: "still down",
    });
  });

  it("counts a listener's cap across the outboxes of one process", async () => {
    let active = 0;
    let peak = 0;
    const databases = [1, 2].map(() =>
      Brick.Database("databases", {
        tables: { items, outbox },
        sqlite: ":memory:",
      }),
    );
    const services = databases.map((database) =>
      Brick.Service(`events_test_${++serial}`, { database }),
    );
    const events = createEvents(
      {
        listeners: [
          makeListener({
            name: "capped",
            on: "item.create",
            concurrency: 1,
            run: () =>
              Effect.gen(function* () {
                peak = Math.max(peak, ++active);
                yield* Effect.sleep(15);
                active--;
              }),
          }),
        ],
        dispatch: { timer: true, intervalMs: 5 },
      },
      services,
    );
    const [first, second] = databases;
    const runtime = disposeAfter(
      ManagedRuntime.make(
        events.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              first.layer,
              second.layer,
              migrate(first),
              migrate(second),
            ),
          ),
        ),
      ),
    );
    const dbs = [
      await runtime.runPromise(first.Database),
      await runtime.runPromise(second.Database),
    ];
    const hub = events.bind(runtime);
    await startHub(hub);
    for (let i = 0; i < 4; i++)
      for (const db of dbs)
        await runtime.runPromise(
          Brick.Events.use((events) =>
            events.transaction(db, {}, (_tx, record) =>
              record("item.create", { id: 1 }),
            ),
          ) as Effect.Effect<void, never, never>,
        );
    await waitFor(async () => (await hub.counts()).delivered === 8);
    expect(peak).toBe(1);
  });

  it("starts the next capped delivery when a slot frees, not on the next interval", async () => {
    let active = 0;
    let peak = 0;
    const ctx = await setup(
      [
        {
          name: "capped",
          on: "item.create",
          concurrency: 1,
          run: () =>
            Effect.gen(function* () {
              peak = Math.max(peak, ++active);
              yield* Effect.sleep(5);
              active--;
            }),
        },
      ],
      { timer: true, intervalMs: 60_000 },
    );
    await startHub(ctx.hub);
    for (let i = 0; i < 5; i++) await ctx.record();
    await waitFor(async () => (await ctx.hub.counts()).delivered === 5);
    expect(peak).toBe(1);
  });

  it("takes a slow delivery over by the dispatcher's claim timeout, unless its listener asks for longer", async () => {
    const file = join(dir, `claim-${++serial}.sqlite`);
    const calls = { short: 0, long: 0 };
    // Only the first run is slow: a takeover finishes at once.
    const slow = (name: "short" | "long") => () =>
      Effect.gen(function* () {
        if (++calls[name] === 1) yield* Effect.sleep(300);
      });
    const listeners: ListenerConfig[] = [
      { name: "short", on: "item.create", run: slow("short") },
      {
        name: "long",
        on: "item.create",
        claimTimeout: "10 seconds",
        run: slow("long"),
      },
    ];
    const first = await setup(listeners, { claimTimeoutMs: 50 }, file);
    const second = await setup(listeners, { claimTimeoutMs: 50 }, file);
    await first.record();
    const running = first.hub.drain();
    await waitFor(() => calls.short === 1 && calls.long === 1);
    await Bun.sleep(80);
    // The default claim is stale and taken again; the one with its own timeout is not.
    await second.hub.drain();
    await running;
    expect(calls).toEqual({ short: 2, long: 1 });
  });

  it("filters the claim by no listener when none sets an option, or none is at its cap", async () => {
    for (const options of [{}, { concurrency: 2 }]) {
      const ctx = await setup([
        { name: "mail", on: "item.create", ...options, run: noop },
      ]);
      await ctx.record();
      const statements = await sqlDuring(() => ctx.hub.drain());
      const selects = claimSelects(statements);
      expect(selects.length).toBeGreaterThan(0);
      for (const text of selects)
        expect(text.slice(text.indexOf("where"))).not.toContain('"listener"');
    }
  });

  it("runs two selects per tick, for due and abandoned rows, however many capped listeners there are", async () => {
    const ctx = await setup(
      Array.from({ length: 20 }, (_, index) => ({
        name: `capped-${index}`,
        on: "item.create",
        concurrency: 2,
        claimTimeout: index % 2 ? "1 minute" : "2 minutes",
        run: noop,
      })),
    );
    const statements = await sqlDuring(() => ctx.hub.drain());
    expect(claimSelects(statements)).toHaveLength(2);
  });

  it("works off a backlog at once, not one batch per interval", async () => {
    let done = 0;
    const ctx = await setup(
      [{ name: "mail", on: "item.create", run: () => sync(() => done++) }],
      { timer: true, intervalMs: 60_000, batchSize: 5 },
    );
    for (let i = 0; i < 100; i++) await ctx.record();
    await startHub(ctx.hub);
    await waitFor(() => done === 100);
    await waitFor(async () => (await ctx.hub.counts()).delivered === 100);
    // Each delivery was claimed once.
    for (const row of await ctx.rows()) expect(row.attempts).toBe(1);
  });

  it("keeps to the batch size while it works off a backlog", async () => {
    let active = 0;
    let peak = 0;
    let done = 0;
    const ctx = await setup(
      [
        {
          name: "slow",
          on: "item.create",
          run: () =>
            Effect.gen(function* () {
              peak = Math.max(peak, ++active);
              yield* Effect.sleep(5);
              active--;
              done++;
            }),
        },
      ],
      { timer: true, intervalMs: 60_000, batchSize: 4 },
    );
    for (let i = 0; i < 30; i++) await ctx.record();
    await startHub(ctx.hub);
    await waitFor(() => done === 30);
    expect(peak).toBe(4);
  });

  it("fills the batch past a capped listener's backlog with at most one more select", async () => {
    const done: string[] = [];
    let active = 0;
    let peak = 0;
    const ctx = await setup(
      [
        {
          name: "capped",
          on: "item.create",
          concurrency: 2,
          run: () =>
            Effect.gen(function* () {
              peak = Math.max(peak, ++active);
              yield* Effect.sleep(2);
              active--;
              done.push("capped");
            }),
        },
        {
          name: "free",
          on: "item.create",
          run: () => sync(() => done.push("free")),
        },
      ],
      { batchSize: 10 },
    );
    for (let i = 0; i < 20; i++) await ctx.record();
    const statements = await sqlDuring(async () => {
      expect(await ctx.hub.drain()).toBe(40);
    });
    expect(peak).toBe(2);
    expect(done.filter((name) => name === "free")).toHaveLength(20);
    // One for the due rows, one for the abandoned, and one more past the cap.
    expect(claimSelects(statements).length).toBeLessThanOrEqual(
      3 * claims(statements),
    );
  });

  it("takes one tick, not one per delivery, when capped deliveries finish together", async () => {
    const gate = Promise.withResolvers<void>();
    let started = 0;
    const ctx = await setup(
      [
        {
          name: "capped",
          on: "item.create",
          concurrency: 10,
          run: () =>
            started++ < 10 ? Effect.promise(() => gate.promise) : Effect.void,
        },
      ],
      { timer: true, intervalMs: 60_000 },
    );
    await startHub(ctx.hub);
    for (let i = 0; i < 20; i++) await ctx.record();
    await waitFor(() => started === 10);
    const statements = await sqlDuring(async () => {
      gate.resolve();
      await waitFor(async () => (await ctx.hub.counts()).delivered === 20);
    });
    // Ten finishes wake the dispatcher: a tick each would make 20 claims, and a busy machine adds a few to the 2 it takes.
    expect(claims(statements)).toBeLessThanOrEqual(8);
  });

  it("works off a backlog in the slots that slow deliveries leave", async () => {
    const gate = Promise.withResolvers<void>();
    let quick = 0;
    const ctx = await setup(
      [
        {
          name: "slow",
          on: "item.slow",
          run: () => Effect.promise(() => gate.promise),
        },
        { name: "quick", on: "item.quick", run: () => sync(() => quick++) },
      ],
      { timer: true, intervalMs: 60_000, batchSize: 4 },
    );
    for (let i = 0; i < 3; i++) await ctx.record("item.slow");
    for (let i = 0; i < 30; i++) await ctx.record("item.quick");
    await startHub(ctx.hub);
    try {
      await waitFor(() => quick === 30);
    } finally {
      gate.resolve();
    }
  });

  it("drains nothing, and ends, with a batch size of zero", async () => {
    const ctx = await setup([{ name: "mail", on: "item.create", run: noop }], {
      batchSize: 0,
    });
    await ctx.record();
    expect(await ctx.hub.drain()).toBe(0);
  });

  it("ends a drain while the dispatcher still gets new events", async () => {
    const ctx = await setup(
      [{ name: "slow", on: "item.create", run: () => Effect.sleep(20) }],
      { timer: true, intervalMs: 60_000, batchSize: 50 },
    );
    await startHub(ctx.hub);
    let busy = true;
    const traffic = (async () => {
      while (busy) {
        await ctx.record();
        await Bun.sleep(2);
      }
    })();
    try {
      await waitFor(async () => (await ctx.hub.counts()).delivered > 0);
      const ended = await Promise.race([
        ctx.hub.drain().then(() => true),
        Bun.sleep(1000).then(() => false),
      ]);
      expect(ended).toBe(true);
    } finally {
      busy = false;
      await traffic;
    }
  });

  it("drains all that is due next to a dispatcher that works off the same backlog", async () => {
    const ctx = await setup(
      [{ name: "slow", on: "item.create", run: () => Effect.sleep(3) }],
      { timer: true, intervalMs: 60_000, batchSize: 2 },
    );
    for (let i = 0; i < 40; i++) await ctx.record();
    await startHub(ctx.hub);
    await waitFor(async () => (await ctx.hub.counts()).delivered > 0);
    await ctx.hub.drain();
    expect(await ctx.hub.counts()).toEqual({
      pending: 0,
      claimed: 0,
      delivered: 40,
      dead: 0,
    });
  });

  it.each([
    ["fills the batch", {}, 1],
    ["is at its cap", { concurrency: 1 }, 4],
  ])(
    "takes over an abandoned claim of a listener that %s during a backlog, not after it",
    async (_when, cap, batchSize) => {
      const order: string[] = [];
      const ctx = await setup(
        [
          {
            name: "slow",
            on: "item.*",
            ...cap,
            run: (event) =>
              Effect.andThen(
                Effect.sleep(5),
                sync(() => order.push(event.name)),
              ),
          },
        ],
        { timer: true, intervalMs: 20, batchSize, claimTimeoutMs: 500 },
      );
      for (let i = 0; i < 60; i++) await ctx.record();
      await startHub(ctx.hub);
      await waitFor(() => order.length > 2);
      // Another process claimed it and died: last in line, and its claim has run out.
      await ctx.record("item.abandoned");
      await ctx.run(
        ctx.db
          .update(outbox)
          .set({ status: "claimed", claimedAt: new Date(Date.now() - 1000) })
          .where(eq(outbox.name, "item.abandoned")),
      );
      await waitFor(() => order.length === 61);
      expect(order.indexOf("item.abandoned")).toBeLessThan(40);
    },
  );

  it("starts the next window of a rateLimit on time, not on the next interval", async () => {
    const at: number[] = [];
    const ctx = await setup(
      [
        {
          name: "paced",
          on: "item.create",
          rateLimit: { max: 2, windowMs: 40 },
          run: () => sync(() => at.push(performance.now())),
        },
      ],
      { timer: true, intervalMs: 60_000 },
      ":memory:",
      Layer.succeed(AppStorage)(Brick.Storage({ driver: Brick.memory() })),
    );
    // The first commit starts delivery.
    const began = performance.now();
    for (let i = 0; i < 7; i++) await ctx.record();
    await startHub(ctx.hub);
    await waitFor(() => at.length === 7);
    // Three whole windows lie between the first two and the last. A slow machine only takes longer.
    expect(at[6]! - began).toBeGreaterThan(110);
    await waitFor(async () => (await ctx.hub.counts()).delivered === 7);
  });

  it("does not start with a rateLimit and no storage, unless it leaves delivery to another process", async () => {
    const paced = {
      name: "paced",
      on: "item.create",
      rateLimit: { max: 1, windowMs: 1000 },
      run: noop,
    };
    await expect(setup([paced])).rejects.toThrow(
      "Listener 'paced', which declares rateLimit, needs a key-value storage",
    );
    const recorder = await setup([paced], false);
    await recorder.record();
    // Drained by hand, it starts nothing that it cannot count.
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await recorder.hub.drain()).toBe(0);
      expect(String(errors.mock.calls[0]![2])).toContain(
        "needs a key-value storage",
      );
    } finally {
      errors.mockRestore();
    }
    expect(await recorder.rows()).toMatchObject([
      { status: "pending", attempts: 0 },
    ]);
  });

  it("stops while the storage of a rateLimit does not answer, and uses no attempt", async () => {
    const asked = Promise.withResolvers<void>();
    let ran = 0;
    const ctx = await setup(
      [
        {
          name: "paced",
          on: "item.create",
          rateLimit: { max: 1, windowMs: 1000 },
          run: () => sync(() => ran++),
        },
      ],
      { timer: true, intervalMs: 60_000 },
      ":memory:",
      Layer.succeed(AppStorage)(
        Brick.Storage({
          driver: {
            ...Brick.memory(),
            increment: () => {
              asked.resolve();
              return new Promise(() => {});
            },
          },
        }),
      ),
    );
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await startHub(ctx.hub);
      await ctx.record();
      await asked.promise;
      await ctx.hub.stop();
      expect(String(errors.mock.calls[0]![2])).toContain(
        "did not answer within 2000 ms",
      );
    } finally {
      errors.mockRestore();
    }
    expect(ran).toBe(0);
    expect(await ctx.rows()).toMatchObject([
      { status: "pending", attempts: 0, claimedAt: null },
    ]);
  }, 20_000);

  /** The storage of a rateLimit whose answers a test gives. */
  const answering = (increment: Brick.KeyValueDriver["increment"]) =>
    Layer.succeed(AppStorage)(
      Brick.Storage({ driver: { ...Brick.memory(), increment } }),
    );
  /** Makes every claim an old one, whose process is gone. */
  const abandon = (ctx: Awaited<ReturnType<typeof setup>>) =>
    ctx.run(ctx.db.update(outbox).set({ claimedAt: new Date(0) }));

  it("uses no attempt for a delivery that the database fails to put back", async () => {
    const attempts: number[] = [];
    let count = 2;
    const ctx = await setup(
      [
        {
          name: "paced",
          on: "item.create",
          maxAttempts: 1,
          rateLimit: { max: 1, windowMs: 1 },
          run: ({ attempt }) => sync(() => attempts.push(attempt)),
        },
      ],
      {},
      ":memory:",
      answering(async () => ({ count, expiresInMs: 1 })),
    );
    await ctx.record();
    await ctx.run(
      ctx.db.run(
        sql`create trigger no_put_back before update on brick_outbox when old.status = 'claimed' and new.status = 'pending' begin select raise(abort, 'no'); end`,
      ),
    );
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await ctx.hub.drain()).toBe(0);
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
    await ctx.run(ctx.db.run(sql`drop trigger no_put_back`));
    expect((await ctx.rows())[0].status).toBe("claimed");
    await abandon(ctx);
    count = 1;
    await settle(ctx.hub, () => attempts.length > 0);
    expect(attempts).toEqual([1]);
    expect(await ctx.hub.counts()).toMatchObject({ delivered: 1, dead: 0 });
  });

  it("uses no attempt for a delivery whose process was killed while it counted", async () => {
    const file = join(dir, "count-crash.db");
    const attempts: number[] = [];
    const ctx = await setup(
      [
        {
          name: "paced",
          on: "item.create",
          maxAttempts: 1,
          rateLimit: { max: 5, windowMs: 1000 },
          run: ({ attempt }) => sync(() => attempts.push(attempt)),
        },
      ],
      {},
      file,
      Layer.succeed(AppStorage)(Brick.Storage({ driver: Brick.memory() })),
    );
    for (let i = 0; i < 3; i++) await ctx.record();
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "fixtures", "count-crash.ts"),
        file,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    try {
      const { value } = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(value)).toContain("counting");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    expect((await ctx.hub.counts()).claimed).toBe(3);
    await abandon(ctx);
    await ctx.hub.drain();
    expect(attempts).toEqual([1, 1, 1]);
    expect(await ctx.hub.counts()).toMatchObject({ delivered: 3, dead: 0 });
  }, 20_000);

  it("drains what is due while the timer counts the same listener", async () => {
    const memory = Brick.memory();
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    let ran = 0;
    const ctx = await setup(
      [
        {
          name: "paced",
          on: "item.create",
          rateLimit: { max: 100, windowMs: 3_600_000 },
          run: () => sync(() => ran++),
        },
      ],
      { timer: true, intervalMs: 60_000 },
      ":memory:",
      answering(async (...args) => {
        asked.resolve();
        await answer.promise;
        return memory.increment(...args);
      }),
    );
    await ctx.record();
    await asked.promise;
    for (let i = 0; i < 4; i++) await ctx.record();
    const drained = ctx.hub.drain();
    answer.resolve();
    await drained;
    expect(ran).toBe(5);
    expect(await ctx.hub.counts()).toMatchObject({ pending: 0, delivered: 5 });
  });

  it("ends a drain beside a timer that never stops counting new events", async () => {
    const memory = Brick.memory();
    let busy = true;
    const ctx = await setup(
      [
        {
          name: "paced",
          on: "item.create",
          rateLimit: { max: 1_000_000, windowMs: 3_600_000 },
          run: noop,
        },
      ],
      { timer: true, intervalMs: 5 },
      ":memory:",
      answering(async (...args) => {
        await Bun.sleep(2);
        return memory.increment(...args);
      }),
    );
    const traffic = (async () => {
      // In-memory SQLite never leaves the microtasks, where no timer fires.
      while (busy) {
        await ctx.record();
        await Bun.sleep(0);
      }
    })();
    try {
      for (let i = 0; i < 5; i++) await ctx.hub.drain();
    } finally {
      busy = false;
      await traffic;
    }
  }, 20_000);

  it("counts in memory when the storage is found gone after the count was given up", async () => {
    let ran = 0;
    const ctx = await setup(
      [
        {
          name: "paced",
          on: "item.create",
          rateLimit: { max: 1, windowMs: 1000 },
          run: () => sync(() => ran++),
        },
      ],
      { timer: true, intervalMs: 20 },
      ":memory:",
      Layer.succeed(AppStorage)(
        Brick.Storage({
          driver: {
            ...Brick.memory(),
            increment: async () => {
              // Past the two seconds that the count waits.
              await Bun.sleep(2_400);
              throw new Brick.StorageUnavailableError({ message: "gone" });
            },
          },
        }),
      ),
    );
    await startHub(ctx.hub);
    await ctx.record();
    await waitFor(() => ran === 1);
  }, 20_000);

  it("holds a rateLimit in a process that only records events and drains by hand", async () => {
    let ran = 0;
    const ctx = await setup(
      [
        {
          name: "paced",
          on: "item.create",
          rateLimit: { max: 1, windowMs: 3_600_000 },
          run: () => sync(() => ran++),
        },
      ],
      false,
      ":memory:",
      Layer.succeed(AppStorage)(Brick.Storage({ driver: Brick.memory() })),
    );
    for (let i = 0; i < 3; i++) await ctx.record();
    expect(await ctx.hub.drain()).toBe(1);
    expect(ran).toBe(1);
  });

  it("keeps no delivered rows when retention is zero", async () => {
    const ctx = await setup([{ name: "mail", on: "item.create", run: noop }], {
      retainDeliveredMs: 0,
    });
    await ctx.record();
    await ctx.hub.drain();
    expect(await ctx.rows()).toHaveLength(0);
  });

  it("delivers on its own after a commit once started", async () => {
    const seen: string[] = [];
    const ctx = await setup(
      [
        {
          name: "mail",
          on: "item.create",
          run: (d) => sync(() => seen.push(d.name)),
        },
      ],
      { timer: true, intervalMs: 5_000 },
    );
    await ctx.hub.start();
    await ctx.record();
    await waitFor(() => seen.length > 0);
    expect(seen).toEqual(["item.create"]);
  });

  it("ignores a start while a stop waits for a delivery", async () => {
    const seen: unknown[] = [];
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const ctx = await setup(
      [
        {
          name: "mail",
          on: "item.create",
          run: ({ payload }) => {
            seen.push(payload);
            return seen.length === 1 ? Effect.promise(() => gate) : Effect.void;
          },
        },
      ],
      { timer: true, intervalMs: 5 },
    );
    await ctx.hub.start();
    await ctx.record("item.create", { id: 1 });
    await waitFor(() => seen.length > 0);

    const stopping = ctx.hub.stop();
    // The startup of a process that is being stopped still starts the hub, and a
    // commit does too. Neither may claim what the process will drop on exit.
    await Bun.sleep(5);
    void ctx.hub.start();
    await ctx.record("item.create", { id: 2 });
    // Nothing to wait for: the second event must stay undelivered.
    await Bun.sleep(50);
    release();
    await stopping;

    expect(seen).toEqual([{ id: 1 }]);
    expect((await ctx.rows()).map((row) => row.status)).toEqual([
      "delivered",
      "pending",
    ]);
  });

  it("only records when this process does not dispatch", async () => {
    const seen: string[] = [];
    const ctx = await setup(
      [
        {
          name: "mail",
          on: "item.create",
          run: () => sync(() => seen.push("x")),
        },
      ],
      false,
    );
    await ctx.hub.start();
    await ctx.record("item.create", {});
    // Nothing to wait for: no delivery may happen.
    await Bun.sleep(30);
    expect((await ctx.rows())[0].status).toBe("pending");
    expect(seen).toEqual([]);
  });

  // Shared by name, so the CLI's copy of the package sees the app's hubs.
  const started = (globalThis as Record<symbol, unknown>)[
    Symbol.for("brickkit.events.started")
  ] as Set<unknown>;

  it("keeps the hubs that are started, in a set every copy of the package shares", async () => {
    const before = started.size;
    const ctx = await setup([{ name: "mail", on: "item.create", run: noop }]);
    expect(started.size).toBe(before);
    await ctx.hub.start();
    expect(started.size).toBe(before + 1);
    await ctx.hub.stop();
    expect(started.size).toBe(before);
    await ctx.hub.start();
    expect(started.size).toBe(before + 1);

    const recordOnly = await setup(
      [{ name: "mail", on: "item.create", run: noop }],
      false,
    );
    await recordOnly.hub.start();
    expect(started.size).toBe(before + 1);
  });

  it("stops every started hub once its deliveries finish", async () => {
    const seen: string[] = [];
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const ctx = await setup(
      [
        {
          name: "mail",
          on: "item.create",
          run: () =>
            Effect.gen(function* () {
              seen.push("started");
              yield* Effect.promise(() => gate);
              seen.push("finished");
            }),
        },
      ],
      { timer: true, intervalMs: 5 },
    );
    // The commit starts the hub, as an event emitted while an entry loads does.
    await ctx.record();
    await waitFor(() => seen.length > 0);

    const stopping = Brick.stopAllEvents();
    const finished = stopping.then(() => true);
    // Nothing to wait for: the stop must still be waiting on the delivery.
    await Bun.sleep(30);
    expect(await Promise.race([finished, Promise.resolve(false)])).toBe(false);
    release();
    await stopping;
    expect(seen).toEqual(["started", "finished"]);
    expect((await ctx.rows())[0].status).toBe("delivered");
  });

  it("waits for every hub when one of them fails to stop, then reports the failure", async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let running = false;
    const slow = await setup(
      [
        {
          name: "mail",
          on: "item.create",
          run: () =>
            Effect.gen(function* () {
              running = true;
              yield* Effect.promise(() => gate);
            }),
        },
      ],
      { timer: true, intervalMs: 5 },
    );
    await slow.record();
    await waitFor(() => running);
    const failure = new Error("close failed");
    const broken = { stop: () => Promise.reject(failure) };
    started.add(broken);
    let settled = false;
    const stopping = Brick.stopAllEvents().then(
      () => new Error("stopAllEvents did not fail"),
      (error: unknown) => error,
    );
    void stopping.then(() => (settled = true));
    try {
      // Nothing to wait for: the failing hub is done, the slow one is still delivering.
      await Bun.sleep(30);
      expect(settled).toBe(false);
    } finally {
      release();
      await stopping;
      started.delete(broken);
    }
    expect(await stopping).toBe(failure);
    expect((await slow.rows())[0].status).toBe("delivered");
  });

  it("starts again once its stop is done", async () => {
    const seen: unknown[] = [];
    const ctx = await setup(
      [
        {
          name: "mail",
          on: "item.create",
          run: ({ payload }) => sync(() => seen.push(payload)),
        },
      ],
      { timer: true, intervalMs: 5 },
    );
    await ctx.hub.start();
    await Promise.all([ctx.hub.stop(), ctx.hub.stop()]);

    await ctx.hub.start();
    await ctx.record("item.create", { id: 1 });
    await waitFor(() => seen.length > 0);
    expect(seen).toEqual([{ id: 1 }]);
  });

  it("does not hold the process open while it polls", async () => {
    const proc = Bun.spawn(
      [
        "bun",
        "-e",
        `import { Effect, Layer, ManagedRuntime } from "effect";
         import * as Brick from "./src";
         import { createEvents } from "./src/events/hub";
         import { sqliteTable, integer } from "drizzle-orm/sqlite-core";
         const outbox = Brick.outboxTable("sqlite");
         const items = sqliteTable("items", { id: integer("id").primaryKey() });
         const database = Brick.Database("main", { tables: { items, outbox }, sqlite: ":memory:" });
         const service = Brick.Service("s", { database });
         const events = createEvents({ listeners: [], dispatch: { intervalMs: 10 } }, [service]);
         const runtime = ManagedRuntime.make(events.layer.pipe(Layer.provideMerge(database.layer)));
         await events.bind(runtime).start();
         console.log("started");`,
      ],
      // Held open, it would run until this kills it, which is no exit with 0.
      {
        cwd: join(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    const stdout = await new Response(proc.stdout).text();
    expect({ code: await proc.exited, stdout }).toEqual({
      code: 0,
      stdout: "started\n",
    });
  }, 60_000);
});

describe("Brick.App({ events })", () => {
  it("puts the events on the app and their description in the definition", async () => {
    const database = Brick.Database("main", {
      tables: { items, outbox },
      sqlite: ":memory:",
    });
    const service = Brick.Service(`events_test_${++serial}`, { database });
    service.listener({ name: "a", on: "x.*", run: noop });
    const made = track(
      Brick.App({
        services: [service],
        layer: migrate(database),
        events: {
          dispatch: { timer: false },
        },
        requestLogging: false,
      }),
    );
    expect(made.definition.events).toEqual({
      listeners: [{ name: "a", on: ["x.*"], kind: "handler" }],
      dispatch: true,
      recorders: [service.name],
    });
    // The CLI's worker and inspector ask the hub, as they ask core's.
    expect(made.events!.describe()).toEqual(made.definition.events!);
    expect(await made.events!.drain()).toBe(0);
  });

  it("changes nothing when events are not set", () => {
    const service = Brick.Service(`events_test_${++serial}`, {
      database: Brick.Database("service", {
        tables: { items, outbox },
        sqlite: ":memory:",
      }),
    });
    const app = track(
      Brick.App({ services: [service], requestLogging: false, docs: false }),
    );
    expect(app.events).toBeUndefined();
    expect(app.definition.events).toBeUndefined();
  });

  it("does not open the database to stop an app that never used it", async () => {
    const file = join(dir, "unused.sqlite");
    const database = Brick.Database("main", {
      tables: { items, outbox },
      sqlite: file,
    });
    const service = Brick.Service(`events_test_${++serial}`, { database });
    const app = Brick.App({
      services: [service],
      events: { dispatch: { timer: false } },
      requestLogging: false,
    });
    await app.stop();
    expect(existsSync(file)).toBe(false);
  });
});

describe("emitEvent", () => {
  async function emitting(listener: (delivery: Brick.EventDelivery) => void) {
    const made = await setup([
      {
        name: "heard",
        on: "item.refunded",
        run: (d) => sync(() => listener(d)),
      },
    ]);
    const action = made.service.action({
      name: "refund",
      execute: () =>
        Effect.map(
          Brick.emitEvent("item.refunded", { id: 7 }, { source: "tests" }),
          () => "ok",
        ),
    });
    return { ...made, action };
  }

  it("records an event of your own, delivered with the payload and the trace", async () => {
    const heard: Brick.EventDelivery[] = [];
    const { action, hub, rows, run } = await emitting((d) => heard.push(d));

    await run(action.run(undefined, { traceId: "tr_custom" }));
    expect(await rows()).toHaveLength(1);
    await hub.drain();

    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({
      name: "item.refunded",
      payload: { id: 7 },
      traceId: "tr_custom",
      source: "tests",
      listener: "heard",
    });
  });

  it("delivers without the context of the request that emitted the event", async () => {
    const seen: unknown[] = [];
    const made = await setup(
      [
        {
          name: "heard",
          on: "item.refunded",
          run: () =>
            Effect.gen(function* () {
              seen.push(
                yield* CurrentCall,
                yield* DashboardIdentity,
                (yield* Effect.service(References.CurrentLogAnnotations))
                  .requestId,
              );
              yield* Brick.emitEvent("item.chained", {});
            }),
        },
        { name: "chained", on: "item.chained", run: noop },
      ],
      { timer: true, intervalMs: 60_000 },
    );
    const action = made.service.action({
      name: "refund",
      execute: () => Brick.emitEvent("item.refunded", { id: 7 }),
    });

    await made.run(
      action.run(undefined, {
        traceId: "tr_request",
        requestId: "req_request",
        dashboard: { user: { id: "u_1" } },
      }),
    );
    await waitFor(() => seen.length > 0);

    expect(seen).toEqual([undefined, undefined, undefined]);
    const chained = (await made.rows()).find(
      (row) => row.name === "item.chained",
    );
    expect(chained?.traceId ?? undefined).toBeUndefined();
  });

  it("checks the payload of a declared event against its schema", async () => {
    const orders = makeEvents("orders", {
      shipped: Schema.Struct({ id: Schema.String }),
    });
    const { service, run, rows } = await setup([
      { name: "heard", on: "orders.shipped", run: noop },
    ]);
    await expect(
      run(Brick.emitEvent(orders.shipped, { id: 1 as unknown as string })),
    ).rejects.toThrow(
      'Event "orders.shipped" payload does not match its schema',
    );
    const fine = service.action({
      name: "fine",
      execute: () => Brick.emitEvent(orders.shipped, { id: "o1" }),
    });
    await run(fine.run());
    expect(await rows()).toMatchObject([
      { name: "orders.shipped", payload: { id: "o1" } },
    ]);
  });

  it("checks a declared event against its own service when services share a database", async () => {
    const database = Brick.Database("first", {
      tables: { items, outbox },
      sqlite: ":memory:",
    });
    const first = Brick.Service("first", {
      database,
      events: { done: Schema.Struct({ id: Schema.Number }) },
    });
    const second = Brick.Service("second", {
      database,
      events: { other: Schema.Struct({ id: Schema.Number }) },
    });
    const events = createEvents(
      {
        listeners: [
          makeListener({
            name: "l",
            on: "first.done",
            run: () => Effect.void,
          }),
        ],
        dispatch: false,
      },
      [first, second],
    );
    const runtime = disposeAfter(
      ManagedRuntime.make(
        events.layer.pipe(Layer.provideMerge(database.layer)),
      ),
    );
    const db: any = await runtime.runPromise(database.Database);
    await runtime.runPromise(db.run(OUTBOX_DDL) as Effect.Effect<unknown>);
    const run = (effect: Effect.Effect<any, any, any>) =>
      runtime.runPromise(effect as Effect.Effect<any>);
    await run(Brick.emitEvent(first.events.done, { id: 1 }));
    expect(await run(db.select().from(outbox))).toHaveLength(1);
    // A name its service does not declare is still refused.
    await expect(run(Brick.emitEvent("first.nope", {}))).rejects.toThrow(
      'not in the event catalog of service "first"',
    );
  });

  it("records nothing when no listener wants the event", async () => {
    const { service, rows, run } = await setup([
      { name: "other", on: "x.y", run: noop },
    ]);
    const action = service.action({
      name: "quiet",
      execute: () => Brick.emitEvent("item.refunded", {}),
    });
    await run(action.run());
    expect(await rows()).toHaveLength(0);
  });

  it("commits with a transaction you hold, or not at all", async () => {
    const { db, hub, run, rows } = await setup([
      { name: "heard", on: "item.refunded", run: noop },
    ]);

    await expect(
      run(
        Brick.runInTransaction(db, (tx) =>
          Effect.gen(function* () {
            yield* tx.insert(items).values({ label: "gone" });
            yield* Brick.emitEvent("item.refunded", { id: 1 });
            return yield* Effect.fail(new Error("rolled back"));
          }),
        ),
      ),
    ).rejects.toThrow("rolled back");
    expect(await rows()).toHaveLength(0);
    expect(await run(db.select().from(items))).toHaveLength(0);

    await run(
      Brick.runInTransaction(db, (tx) =>
        Effect.gen(function* () {
          yield* tx.insert(items).values({ label: "kept" });
          yield* Brick.emitEvent("item.refunded", { id: 2 });
        }),
      ),
    );
    expect(await rows()).toHaveLength(1);
    expect(await hub.drain()).toBe(1);
  });

  it("joins a transaction already open on the same handle", async () => {
    const { db, run } = await setup([]);
    const labels = async () =>
      (await run(db.select().from(items))).map((r) => r.label);
    const committed: string[] = [];
    await run(
      Brick.runInTransaction(db, (tx) =>
        Effect.gen(function* () {
          yield* tx.insert(items).values({ label: "outer" });
          yield* Brick.runInTransaction(tx, (inner) =>
            Effect.gen(function* () {
              yield* inner.insert(items).values({ label: "inner" });
              yield* Brick.onTransactionCommit(
                sync(() => committed.push("inner")),
              );
            }),
          );
          const failure = yield* Effect.flip(
            Brick.runInTransaction(tx, (inner) =>
              Effect.gen(function* () {
                yield* inner.insert(items).values({ label: "undone" });
                yield* Brick.onTransactionCommit(
                  sync(() => committed.push("undone")),
                );
                return yield* Effect.fail(new Error("nested failure"));
              }),
            ),
          );
          expect((failure as Error).message).toBe("nested failure");
          expect(committed).toEqual([]);
        }),
      ),
    );
    expect(await labels()).toEqual(["outer", "inner"]);
    expect(committed).toEqual(["inner"]);

    await expect(
      run(
        Brick.runInTransaction(db, (tx) =>
          Effect.gen(function* () {
            yield* Brick.runInTransaction(tx, (inner) =>
              Effect.gen(function* () {
                yield* inner.insert(items).values({ label: "gone" });
                yield* Brick.onTransactionCommit(
                  sync(() => committed.push("gone")),
                );
              }),
            );
            return yield* Effect.fail(new Error("outer failure"));
          }),
        ),
      ),
    ).rejects.toThrow("outer failure");
    expect(await labels()).toEqual(["outer", "inner"]);
    expect(committed).toEqual(["inner"]);
    await run(Brick.onTransactionCommit(sync(() => committed.push("now"))));
    expect(committed).toEqual(["inner", "now"]);
  });

  it("still makes separate callers take turns", async () => {
    const { db, run } = await setup([]);
    const order: string[] = [];
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const first = run(
      Brick.runInTransaction(db, () =>
        Effect.gen(function* () {
          order.push("first");
          yield* Effect.promise(() => held);
          order.push("first done");
        }),
      ),
    );
    const second = run(
      Brick.runInTransaction(db, () => sync(() => order.push("second"))),
    );
    // Nothing to wait for: the second caller must not start yet.
    await Bun.sleep(20);
    expect(order).toEqual(["first"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "first done", "second"]);
  });

  it("explains when no outbox takes the event, or the app has no events", async () => {
    const databases = [0, 1].map(() =>
      Brick.Database("databases", {
        tables: { items, outbox },
        sqlite: ":memory:",
      }),
    );
    const services = databases.map((database, index) =>
      Brick.Service(`multi_${++serial}_${index}`, { database }),
    );
    const events = createEvents(
      {
        listeners: [makeListener({ name: "l", on: "*", run: noop })],
        dispatch: false,
      },
      services,
    );
    const runtime = disposeAfter(
      ManagedRuntime.make(
        events.layer.pipe(
          Layer.provideMerge(
            Layer.merge(databases[0]!.layer, databases[1]!.layer),
          ),
        ),
      ),
    );
    // Two outboxes and a name that belongs to neither service.
    await expect(
      runtime.runPromise(Brick.emitEvent("item.refunded", {})),
    ).rejects.toThrow("no database with an outbox table takes it");
    await expect(
      Effect.runPromise(Brick.emitEvent("item.refunded", {})),
    ).rejects.toThrow("the app has no events");
  });
});

describe("emitting in an app without listeners", () => {
  /** An app whose `emit` action records an event; `outboxed` puts the outbox table in the database's tables. */
  function quiet(emit: () => Effect.Effect<void>, outboxed = true) {
    const name = `quiet${++serial}`;
    const database = Brick.Database(name, {
      tables: { items, ...(outboxed ? { outbox } : {}) },
      sqlite: ":memory:",
    });
    const service = Brick.Service(name, {
      database,
      events: { created: Schema.Struct({ id: Schema.String }) },
    });
    service.action({
      name: "emit",
      public: true,
      output: Schema.Struct({ ok: Schema.Boolean }),
      execute: function* () {
        yield* emit();
        return { ok: true };
      },
    });
    const app = track(
      Brick.App({ services: [service], docs: false, requestLogging: false }),
    );
    const call = () => postJson(app, `/api/${name}/emit`);
    return { app, call, service };
  }

  it("records nothing for a declared event, and never touches the outbox", async () => {
    // The outbox table does not exist in this database, so a poll or an insert would fail.
    const logged = spyOn(console, "error");
    const warned = spyOn(console, "warn");
    try {
      const { app, call, service } = quiet(() =>
        Brick.emitEvent(service.events.created, { id: "1" }),
      );
      const response = await call();
      expect(await response.json()).toEqual({ ok: true });
      expect(response.status).toBe(200);
      await app.start();
      // Nothing to deliver, so the app has no more of an events API than before.
      expect(app.events).toBeUndefined();
      expect(app.definition.events).toBeUndefined();
      expect(logged).not.toHaveBeenCalled();
      expect(warned).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
      warned.mockRestore();
    }
  });

  it("still checks the payload, the name and the outbox", async () => {
    const dies = async (
      emit: () => Effect.Effect<void>,
      message: string,
      outboxed = true,
    ) => {
      const { app, call } = quiet(emit, outboxed);
      expect((await call()).status).toBe(500);
      await expect(app.runPromise(emit())).rejects.toThrow(message);
    };
    const created = () => `quiet${serial}.created`;
    await dies(
      () => Brick.emitEvent(created(), { id: 1 }),
      "payload does not match its schema",
    );
    await dies(
      () => Brick.emitEvent(`quiet${serial}.creatd`, {}),
      "is not in the event catalog",
    );
    await dies(
      () => Brick.emitEvent(created(), { id: "1" }),
      "needs outboxTable()",
      false,
    );
  });
});

describe("typed listener errors", () => {
  class CardDeclined extends Schema.TaggedError<CardDeclined>()(
    "CardDeclined",
    { message: Schema.String, details: Schema.optional(Schema.Unknown) },
    { httpApiStatus: 402 },
  ) {}
  /** A listener's error needs no HTTP status: no caller sees it. */
  class GatewayGone extends Schema.TaggedError<GatewayGone>()("GatewayGone", {
    message: Schema.String,
  }) {}
  const errors = [CardDeclined, GatewayGone];

  async function runWith(
    run: (d: Brick.EventDelivery) => Effect.Effect<void, unknown>,
    retry: (error: any) => "retry" | "dead",
    maxAttempts = 3,
  ) {
    const seen: unknown[] = [];
    const ctx = await setup([]);
    const listener = makeListener({
      name: "charge",
      on: "item.create",
      errors,
      retry: (error) => (seen.push(error), retry(error)),
      run,
      maxAttempts,
    });
    const events = createEvents(
      { listeners: [listener], dispatch: { timer: false, maxBackoffMs: 5 } },
      [ctx.service],
    );
    const runtime = disposeAfter(
      ManagedRuntime.make(
        events.layer.pipe(
          Layer.provideMerge(
            Layer.merge(ctx.database.layer, migrate(ctx.database)),
          ),
        ),
      ),
    );
    const hub = events.bind(runtime);
    const db = await runtime.runPromise(ctx.database.Database);
    await runtime.runPromise(
      Brick.Events.use((events) =>
        events.transaction(db, {}, (_tx, rec) => rec("item.create", { id: 1 })),
      ),
    );
    // One attempt only: a frozen clock keeps the 5 ms backoff from passing
    // while drain loops (see "retries a failing listener later").
    setSystemTime(Date.now());
    try {
      await hub.drain();
    } finally {
      setSystemTime();
    }
    return { hub, seen };
  }

  it("parks at once when retry says dead for a declared code", async () => {
    const { hub, seen } = await runWith(
      () =>
        Effect.fail(
          new CardDeclined({
            message: "Card declined",
            details: { reason: "x" },
          }),
        ),
      (error) => (error._tag === "CardDeclined" ? "dead" : "retry"),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(CardDeclined);
    expect(seen[0]).toMatchObject({
      _tag: "CardDeclined",
      message: "Card declined",
      details: { reason: "x" },
    });
    expect((await hub.counts()).dead).toBe(1);
  });

  it("hands retry a declared error that has no httpApiStatus as itself", async () => {
    const { hub, seen } = await runWith(
      () => Effect.fail(new GatewayGone({ message: "Gateway gone" })),
      (error) => (error._tag === "GatewayGone" ? "dead" : "retry"),
    );
    expect(seen[0]).toBeInstanceOf(GatewayGone);
    expect((await hub.counts()).dead).toBe(1);
  });

  it("hands retry an error that is not declared, failed or thrown, as an UnknownFailure with the error as its cause", async () => {
    for (const run of [Effect.fail, Effect.die]) {
      const { seen } = await runWith(
        () => run(new Error("Card declined")),
        (error) => (error._tag === "CardDeclined" ? "dead" : "retry"),
      );
      expect(seen[0]).toMatchObject({
        _tag: "UnknownFailure",
        message: "Card declined",
      });
      expect((seen[0] as any).cause).toBeInstanceOf(Error);
    }
  });

  it("retries when retry says retry, and for undeclared failures", async () => {
    const { hub, seen } = await runWith(
      () => Effect.fail(new Error("boom")),
      () => "retry",
    );
    expect(seen[0]).toMatchObject({ _tag: "UnknownFailure", message: "boom" });
    expect((await hub.counts()).pending).toBe(1);
  });

  it("retries, and logs, when retry itself throws", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const { hub } = await runWith(
      () => Effect.fail(new Error("boom")),
      () => {
        throw new Error("bad policy");
      },
    );
    expect((await hub.counts()).pending).toBe(1);
    const logged = log.mock.calls.find((call) =>
      String(call).includes("its retry() threw"),
    );
    expect(String(logged)).toContain("bad policy");
  });
});

describe("event edge cases", () => {
  it("refuses a catalog payload that marks a field Sensitive", () => {
    expect(() =>
      makeEvents("orders", {
        paid: Schema.Struct({
          id: Schema.String,
          token: Brick.Sensitive(Schema.String),
        }),
      }),
    ).toThrow("/token");
  });

  it("refuses an event without a payload schema", () => {
    expect(() => makeEvents("orders", { paid: undefined as any })).toThrow(
      "orders.paid",
    );
  });

  it("runs every commit callback when one fails", async () => {
    const database = Brick.Database("main", {
      tables: { items },
      sqlite: ":memory:",
    });
    const ran: string[] = [];
    const runtime = disposeAfter(ManagedRuntime.make(database.layer));
    const db = await runtime.runPromise(database.Database);
    await expect(
      runtime.runPromise(
        Brick.runInTransaction(db, () =>
          Effect.gen(function* () {
            yield* Brick.onTransactionCommit(Effect.die(new Error("first")));
            yield* Brick.onTransactionCommit(sync(() => ran.push("second")));
          }),
        ) as Effect.Effect<void, unknown, never>,
      ),
    ).rejects.toThrow("first");
    expect(ran).toEqual(["second"]);
  });

  it("still notifies after a rolled-back savepoint recorded first", async () => {
    const seen: unknown[] = [];
    const ctx = await setup(
      [
        {
          name: "mail",
          on: "item.create",
          run: (d) => sync(() => seen.push(d.payload)),
        },
      ],
      { timer: true, intervalMs: 60_000 },
    );
    await ctx.hub.start();
    await Bun.sleep(30);
    await ctx.run(
      Brick.Events.use((events) =>
        events.transaction(ctx.db, {}, (tx, rec) =>
          Effect.gen(function* () {
            yield* Effect.ignore(
              Brick.runInTransaction(tx, () =>
                Effect.andThen(
                  rec("item.create", { id: 1 }),
                  Effect.fail("undo"),
                ),
              ),
            );
            yield* rec("item.create", { id: 2 });
          }),
        ),
      ),
    );
    await waitFor(() => seen.length > 0);
    expect(seen).toEqual([{ id: 2 }]);
  });

  it("a failing purge does not hide the deliveries a tick started", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const ctx = await setup([{ name: "mail", on: "item.create", run: noop }], {
      retainDeliveredMs: 1,
    });
    await ctx.run(
      ctx.db.insert(outbox).values({
        id: "old:mail",
        eventId: "old",
        listener: "mail",
        name: "item.create",
        payload: {},
        occurredAt: new Date(0),
        status: "delivered",
        attempts: 1,
        availableAt: new Date(0),
        deliveredAt: new Date(0),
      }),
    );
    await ctx.run(
      ctx.db.run(
        sql`create trigger no_purge before delete on brick_outbox begin select raise(abort, 'no purge'); end`,
      ),
    );
    await ctx.record();
    expect(await ctx.hub.drain()).toBe(1);
    expect(log).toHaveBeenCalled();
  });

  it("runs listeners on the app's clock, not the polling clock", async () => {
    const appClock = Effect.runSync(Clock.clockWith(Effect.succeed));
    const seen: unknown[] = [];
    const ctx = await setup(
      [
        {
          name: "mail",
          on: "item.create",
          run: () =>
            Effect.flatMap(Clock.clockWith(Effect.succeed), (clock) =>
              sync(() => seen.push(clock)),
            ),
        },
      ],
      { timer: true, intervalMs: 5 },
    );
    await ctx.hub.start();
    await ctx.record();
    await waitFor(() => seen.length > 0);
    expect(seen[0]).toBe(appClock);
  });

  it("starts no delivery after stop returns", async () => {
    let ran = 0;
    const ctx = await setup(
      [{ name: "mail", on: "item.create", run: () => sync(() => ran++) }],
      { timer: true, intervalMs: 60_000 },
    );
    await ctx.hub.start();
    await Bun.sleep(30);
    await ctx.record();
    await ctx.hub.stop();
    const after = ran;
    await Bun.sleep(50);
    expect(ran).toBe(after);
    expect((await ctx.rows())[0].status).not.toBe("claimed");
  });

  it("a late failure does not overwrite the claim that took over", async () => {
    const gates: (() => void)[] = [];
    let calls = 0;
    const ctx = await setup(
      [
        {
          name: "mail",
          on: "item.create",
          run: () => {
            const call = ++calls;
            return Effect.promise(
              () => new Promise<void>((resolve) => gates.push(resolve)),
            ).pipe(
              Effect.flatMap(() =>
                call === 1 ? Effect.fail(new Error("late")) : Effect.void,
              ),
            );
          },
        },
      ],
      { claimTimeoutMs: 5_000 },
    );
    // Only the wall clock moves, as for a process that was paused: the first
    // run's own timer has not fired when the second claim takes the row.
    const start = Date.now();
    setSystemTime(start);
    try {
      await ctx.record();
      const first = ctx.hub.drain();
      await waitFor(() => calls === 1);
      setSystemTime(start + 5_040);
      const second = ctx.hub.drain();
      await waitFor(() => calls === 2);
      gates[0]!();
      await Bun.sleep(30);
      expect((await ctx.rows())[0].status).toBe("claimed");
      gates[1]!();
      await Promise.all([first, second]);
      expect((await ctx.rows())[0].status).toBe("delivered");
    } finally {
      setSystemTime();
    }
  });
});
