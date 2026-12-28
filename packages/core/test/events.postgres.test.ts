import { afterEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { pgTable, serial, text } from "drizzle-orm/pg-core";
import { Context, Effect, Exit, Layer, ManagedRuntime, Scope } from "effect";
import * as Brick from "../src";
import { makeListener } from "../src/events/listener";
import { makeDispatcher } from "../src/events/dispatcher";
import { createEvents } from "../src/events/hub";
import { disposeAfter, sync, waitFor } from "./events-helpers";
import {
  backlog,
  backlogSuite,
  claimSuite,
  type ListenerConfig,
  putRows,
  setWaitingIndex,
  whileFull,
} from "./events-suite";
import {
  cleanupAfterAll,
  requireDatabase,
  unique,
  useDatabase,
} from "./postgres";

const url = requireDatabase("events.postgres");
const suite = url ? describe : describe.skip;
useDatabase();

/** An app's events over a Postgres database of their own, built the way `Brick.App` builds them. */
async function setup(listeners: ListenerConfig[], dispatch: object = {}) {
  const suffix = unique();
  const items = pgTable(`items_${suffix}`, {
    id: serial("id").primaryKey(),
    label: text("label").notNull(),
  });
  const outbox = Brick.outboxTable("postgres", { name: `outbox_${suffix}` });
  cleanupAfterAll(`drop table if exists "items_${suffix}", "outbox_${suffix}"`);
  const database = Brick.Database("main", {
    postgres: url!,
    tables: { items, outbox },
    max: 5,
  });
  const service = Brick.Service(`events_pg_${suffix}`, { database });
  const options: Parameters<typeof createEvents>[0] = {
    listeners: listeners.map((config) => makeListener(config)),
    dispatch: { timer: false, maxBackoffMs: 5, ...dispatch },
  };
  const events = createEvents(options, [service]);
  const migrate = Layer.effectDiscard(Brick.syncSchema(database)).pipe(
    Layer.provide(database.layer),
  );
  const runtime = disposeAfter(
    ManagedRuntime.make(
      events.layer.pipe(
        Layer.provideMerge(Layer.merge(database.layer, migrate)),
      ),
    ),
  );
  const db: any = await runtime.runPromise(database.Database);
  const hub = events.bind(runtime);
  const run = (effect: Effect.Effect<any, any, any>): Promise<any> =>
    runtime.runPromise(effect);
  const rows = (): Promise<any[]> => run(db.select().from(outbox));
  const record = (name = "item.create", payload: unknown = { id: 1 }) =>
    run(
      Brick.Events.use((events) =>
        events.transaction(db, {}, (_tx, rec) => rec(name, payload)),
      ),
    );
  return { db, hub, run, rows, record, items, outbox };
}

/** Hubs a test started with a short timer: stopped after it, so none ticks on past its tables. */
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

suite("events on Postgres", () => {
  claimSuite(setup, startHub);
  backlogSuite(setup);

  it("commits the events with the write, and undoes both together", async () => {
    const { db, run, items, rows } = await setup([
      { name: "mail", on: "item.create", run: () => Effect.void },
    ]);
    await run(
      Brick.Events.use((events) =>
        events.transaction(db, { traceId: "tr_1" }, (tx, record) =>
          Effect.gen(function* () {
            yield* tx.insert(items).values({ label: "kept" });
            yield* record("item.create", { id: 1 });
          }),
        ),
      ),
    );
    await expect(
      run(
        Brick.Events.use((events) =>
          events.transaction(db, {}, (tx, record) =>
            Effect.gen(function* () {
              yield* tx.insert(items).values({ label: "undone" });
              yield* record("item.create", { id: 2 });
              return yield* Effect.fail(new Error("boom"));
            }),
          ),
        ),
      ),
    ).rejects.toThrow("boom");

    expect(
      (await run(db.select().from(items))).map((row: any) => row.label),
    ).toEqual(["kept"]);
    const recorded = await rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      payload: { id: 1 },
      traceId: "tr_1",
      status: "pending",
    });
    expect(recorded[0].occurredAt).toBeInstanceOf(Date);
  });

  it("delivers a null payload", async () => {
    const seen: unknown[] = [];
    const run = ({ payload }: Brick.EventDelivery) =>
      sync(() => seen.push(payload));
    const { hub, record } = await setup([
      { name: "one", on: "item.*", run },
      { name: "two", on: "item.*", run },
    ]);
    await record("item.cleared", null);
    await hub.drain();
    expect(seen).toEqual([null, null]);
  });

  it("round-trips a nested payload as jsonb", async () => {
    const seen: Brick.EventDelivery[] = [];
    const { hub, record } = await setup([
      {
        name: "mail",
        on: "item.*",
        run: (delivery) => sync(() => seen.push(delivery)),
      },
    ]);
    const payload = {
      id: 7,
      row: {
        tags: ["a", "b"],
        nested: { deep: [1, { x: null }] },
        at: "2026-10-17T00:00:00.000Z",
      },
    };
    await record("item.update", payload);
    await hub.drain();
    expect(seen[0]!.payload).toEqual(payload);
  });

  it("keeps events out of rolled-back writes under concurrency", async () => {
    const { db, run, items, rows } = await setup([
      { name: "mail", on: "item.create", run: () => Effect.void },
    ]);
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, index) =>
        run(
          Brick.Events.use((events) =>
            events.transaction(db, {}, (tx, record) =>
              Effect.gen(function* () {
                yield* tx.insert(items).values({ label: `item ${index}` });
                yield* record("item.create", { index });
                if (index % 2 === 1)
                  return yield* Effect.fail(new Error(`rollback ${index}`));
              }),
            ),
          ),
        ),
      ),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(20);
    expect(await run(db.select().from(items))).toHaveLength(20);
    expect(await rows()).toHaveLength(20);
  });

  it("lets two dispatchers share a table without delivering anything twice", async () => {
    const deliveries = new Map<string, number>();
    const listener = {
      run: (delivery: Brick.EventDelivery) =>
        Effect.promise(async () => {
          await new Promise((resolve) => setTimeout(resolve, 2));
          deliveries.set(
            delivery.deliveryId,
            (deliveries.get(delivery.deliveryId) ?? 0) + 1,
          );
        }),
    };
    const ctx = await setup([
      { name: "mail", on: "item.create", run: () => Effect.void },
    ]);
    await ctx.run(
      Brick.Events.use((events) =>
        events.transaction(ctx.db, {}, (_tx, record) =>
          Effect.forEach(
            Array.from({ length: 200 }, (_, index) => index),
            (index) => record("item.create", { index }),
          ),
        ),
      ),
    );

    const other = Brick.Database("other", {
      postgres: url!,
      tables: {},
      max: 5,
    });
    const otherRuntime = disposeAfter(ManagedRuntime.make(other.layer));
    const otherDb = await otherRuntime.runPromise(other.Database);
    const scope = Effect.runSync(Scope.make());
    const dispatcher = (db: any) =>
      makeDispatcher({
        db,
        table: ctx.outbox,
        listener: () => listener,
        names: () => ["mail"],
        options: { timer: false, batchSize: 20 },
        context: Context.empty(),
        scope,
      });
    const first = dispatcher(ctx.db);
    const second = dispatcher(otherDb);
    const [a, b] = await Promise.all([
      ctx.run(first.drain),
      otherRuntime.runPromise(second.drain),
    ]);

    expect(a + b).toBe(200);
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(0);
    expect(deliveries.size).toBe(200);
    expect([...deliveries.values()].every((count) => count === 1)).toBe(true);
    expect(await ctx.run(first.counts)).toEqual({
      pending: 0,
      claimed: 0,
      delivered: 200,
      dead: 0,
    });
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  for (const present of [true, false]) {
    const how = present ? "with the waiting index" : "without it";

    it(`delivers the free rows behind those another worker holds, past a backlog, ${how}`, async () => {
      const ctx = await setup([]);
      await setWaitingIndex(ctx, present);
      await putRows(ctx, backlog(60));
      const free = Array.from({ length: 12 }, (_, index) => ({
        id: String(index),
        listener: "a",
        dueIn: -10_000 + index,
      }));
      await putRows(ctx, free);
      const seen: string[] = [];
      const a = {
        run: (d: Brick.EventDelivery) => sync(() => seen.push(d.id)),
      };
      const other = Brick.Database("other", { postgres: url!, tables: {} });
      const otherRuntime = disposeAfter(ManagedRuntime.make(other.layer));
      const otherDb: any = await otherRuntime.runPromise(other.Database);
      // Another worker is in the middle of its claim of the first five.
      const held = Promise.withResolvers<void>();
      const locked = Promise.withResolvers<void>();
      const claim = otherRuntime.runPromise(
        otherDb.transaction((tx: any) =>
          Effect.gen(function* () {
            yield* tx
              .select()
              .from(ctx.outbox)
              .where(eq(ctx.outbox.listener, "a"))
              .orderBy(ctx.outbox.availableAt)
              .limit(5)
              .for("update");
            locked.resolve();
            yield* Effect.promise(() => held.promise);
          }),
        ),
      );
      await locked.promise;
      await whileFull(ctx, { a }, 4, async (dispatcher) => {
        await ctx.run(dispatcher.drain);
        expect(seen.toSorted()).toEqual(
          ["5", "6", "7", "8", "9", "10", "11"].toSorted(),
        );
        held.resolve();
        await claim;
        await ctx.run(dispatcher.drain);
      });
      expect(seen).toHaveLength(12);
      expect(new Set(seen).size).toBe(12);
    });

    it(`delivers each row once when several workers claim past a backlog, ${how}`, async () => {
      const ctx = await setup([]);
      await setWaitingIndex(ctx, present);
      await putRows(ctx, backlog(200));
      await putRows(
        ctx,
        Array.from({ length: 200 }, (_, index) => ({
          id: String(index),
          listener: `free-${index % 5}`,
          dueIn: -10_000 + index,
        })),
      );
      const seen: string[] = [];
      const listeners = Object.fromEntries(
        Array.from({ length: 5 }, (_, index) => [
          `free-${index}`,
          { run: (d: Brick.EventDelivery) => sync(() => seen.push(d.id)) },
        ]),
      );
      await Promise.all(
        Array.from({ length: 4 }, async (_, index) => {
          const worker = Brick.Database(`worker-${index}`, {
            postgres: url!,
            tables: {},
            max: 2,
          });
          const runtime = disposeAfter(ManagedRuntime.make(worker.layer));
          const db = await runtime.runPromise(worker.Database);
          await whileFull(
            { db, outbox: ctx.outbox },
            listeners,
            7,
            (dispatcher) => runtime.runPromise(dispatcher.drain),
          );
        }),
      );
      expect(seen).toHaveLength(200);
      expect(new Set(seen).size).toBe(200);
      expect(await ctx.hub.counts()).toEqual({
        pending: 200,
        claimed: 0,
        delivered: 200,
        dead: 0,
      });
    });
  }

  it("takes a slow delivery over by the dispatcher's claim timeout, unless its listener asks for longer", async () => {
    const calls = { short: 0, long: 0 };
    // Only the first run is slow: a takeover finishes at once.
    const slow = (name: "short" | "long") => ({
      ...(name === "long" ? { claimTimeoutMs: 10_000 } : {}),
      run: () =>
        Effect.gen(function* () {
          if (++calls[name] === 1) yield* Effect.sleep(300);
        }),
    });
    const deliverables = { short: slow("short"), long: slow("long") };
    const ctx = await setup([
      { name: "short", on: "item.create", run: () => Effect.void },
      { name: "long", on: "item.create", run: () => Effect.void },
    ]);
    await ctx.record();
    const other = Brick.Database("other", {
      postgres: url!,
      tables: {},
      max: 5,
    });
    const otherRuntime = disposeAfter(ManagedRuntime.make(other.layer));
    const otherDb = await otherRuntime.runPromise(other.Database);
    const scope = Effect.runSync(Scope.make());
    const dispatcher = (db: any) =>
      makeDispatcher({
        db,
        table: ctx.outbox,
        listener: (name) => deliverables[name as "short" | "long"],
        names: () => ["short", "long"],
        options: { timer: false, claimTimeoutMs: 50 },
        context: Context.empty(),
        scope,
      });
    const running = ctx.run(dispatcher(ctx.db).drain);
    await waitFor(() => calls.short === 1 && calls.long === 1);
    await Bun.sleep(80);
    await otherRuntime.runPromise(dispatcher(otherDb).drain);
    await running;
    expect(calls).toEqual({ short: 2, long: 1 });
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  it("interrupts a capped delivery that never returns, and delivers the other rows", async () => {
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
      { timer: true, intervalMs: 10, claimTimeoutMs: 100 },
    );
    await startHub(ctx.hub);
    for (let i = 0; i < 3; i++) await ctx.record();
    await waitFor(async () => (await ctx.hub.counts()).delivered === 3);
    expect(interrupted).toBe(1);
    expect(calls).toBe(4);
  });

  it("retries a failing listener, then parks the delivery", async () => {
    let calls = 0;
    const ctx = await setup(
      [
        {
          name: "flaky",
          on: "item.create",
          maxAttempts: 2,
          run: () =>
            sync(() => calls++).pipe(
              Effect.andThen(Effect.fail(new Error("no"))),
            ),
        },
      ],
      { maxBackoffMs: 1 },
    );
    await ctx.record();
    await waitFor(
      async () => (await ctx.hub.drain(), (await ctx.hub.counts()).dead === 1),
    );
    expect(calls).toBe(2);
    expect(await ctx.hub.counts()).toEqual({
      pending: 0,
      claimed: 0,
      delivered: 0,
      dead: 1,
    });
    expect((await ctx.rows())[0]).toMatchObject({
      status: "dead",
      attempts: 2,
      lastError: "no",
    });
    expect(await ctx.hub.listDead()).toMatchObject([
      { deliveryId: (await ctx.rows())[0].id, attempts: 2, lastError: "no" },
    ]);
    // A parked delivery goes back in line on request, with its attempts reset.
    expect(await ctx.hub.retryDead()).toBe(1);
    expect((await ctx.rows())[0]).toMatchObject({
      status: "pending",
      attempts: 0,
    });
  });
});
