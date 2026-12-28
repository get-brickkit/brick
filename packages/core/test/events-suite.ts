import { expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { Context, type Duration, Effect, Exit, Scope } from "effect";
import type * as Brick from "../src";
import {
  type Deliverable,
  type Dispatcher,
  makeDispatcher,
  makeSlots,
} from "../src/events/dispatcher";
import { sync, waitFor } from "./events-helpers";

export interface ListenerConfig {
  name: string;
  on: string | string[];
  run: (delivery: Brick.EventDelivery) => Effect.Effect<void, unknown, any>;
  maxAttempts?: number;
  concurrency?: number;
  rateLimit?: { max: number; windowMs: number };
  claimTimeout?: Duration.Input;
  errors?: Brick.ErrorClasses;
  retry?: (error: any) => "retry" | "dead";
}

type Setup = (
  listeners: ListenerConfig[],
  dispatch?: object,
) => Promise<{
  db: any;
  hub: Brick.AppEvents;
  run: (effect: Effect.Effect<any, any, any>) => Promise<any>;
  record: () => Promise<unknown>;
  outbox: any;
}>;

type TestContext = Awaited<ReturnType<Setup>>;

const statement = (ctx: Pick<TestContext, "db" | "run">, text: string) =>
  ctx.run((ctx.db.execute ?? ctx.db.run).call(ctx.db, sql.raw(text)));

const tableName = (ctx: Pick<TestContext, "outbox">): string =>
  ctx.outbox[Symbol.for("drizzle:Name")];

/** Makes the index on the waiting rows as an app's migration does, or takes it away as before that migration. */
export async function setWaitingIndex(
  ctx: Pick<TestContext, "db" | "run" | "outbox">,
  present: boolean,
) {
  const name = tableName(ctx);
  await statement(ctx, `drop index if exists "${name}_waiting"`);
  if (present)
    await statement(
      ctx,
      `create index "${name}_waiting" on "${name}" ("listener", "available_at") where status = 'pending'`,
    );
}

/** Puts rows in the outbox, each due `dueIn` milliseconds from now, or before now when negative. */
export const putRows = (
  ctx: Pick<TestContext, "db" | "run" | "outbox">,
  rows: readonly { id: string; listener: string; dueIn: number }[],
  more: object = {},
) =>
  ctx.run(
    ctx.db.insert(ctx.outbox).values(
      rows.map(({ id, listener, dueIn }) => ({
        id: `${id}:${listener}`,
        eventId: id,
        listener,
        name: "item.create",
        payload: {},
        occurredAt: new Date(Date.now() - 3_600_000),
        status: "pending",
        availableAt: new Date(Date.now() + dueIn),
        ...more,
      })),
    ),
  );

/** `count` rows of the listener `full`, due before all others. */
export const backlog = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `full-${index}`,
    listener: "full",
    dueIn: -1_000_000 + index,
  }));

/** Runs `use` with a dispatcher whose listener `full` has no free slot, as while a delivery of it runs. */
export async function whileFull<A>(
  ctx: Pick<TestContext, "outbox"> & { db: any },
  listeners: Record<string, Deliverable>,
  batchSize: number,
  use: (dispatcher: Dispatcher) => Promise<A>,
): Promise<A> {
  const slots = makeSlots();
  slots.running.set("full", 1);
  const all: Record<string, Deliverable> = {
    ...listeners,
    full: {
      concurrency: 1,
      run: () => Effect.die("a listener at its limit must not run"),
    },
  };
  const scope = Effect.runSync(Scope.make());
  try {
    return await use(
      makeDispatcher({
        db: ctx.db,
        table: ctx.outbox,
        slots,
        listener: (name) => all[name],
        names: () => Object.keys(all),
        options: { timer: false, batchSize },
        context: Context.empty(),
        scope,
      }),
    );
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
}

/** Claims past the backlog of a listener at its limit: the same with the waiting index and without it. */
export function backlogSuite(setup: Setup) {
  const statuses = async (ctx: TestContext) =>
    Object.fromEntries(
      (await ctx.run(ctx.db.select().from(ctx.outbox))).map((row: any) => [
        row.id,
        row,
      ]),
    );

  for (const present of [true, false]) {
    const how = present ? "with the waiting index" : "without it";

    it(`claims the others in the order they are due, past the backlog of a full listener, ${how}`, async () => {
      const ctx = await setup([]);
      await setWaitingIndex(ctx, present);
      await putRows(ctx, backlog(60));
      // Recorded in another order than they are due, before, in and after the backlog.
      await putRows(ctx, [
        { id: "5", listener: "b", dueIn: -1_000 },
        { id: "3", listener: "a", dueIn: -999_950 },
        { id: "1", listener: "b", dueIn: -2_000_000 },
        { id: "4", listener: "b", dueIn: -5_000 },
        { id: "2", listener: "a", dueIn: -999_990 },
        { id: "6", listener: "a", dueIn: -500 },
        { id: "later", listener: "a", dueIn: 600_000 },
        { id: "gone", listener: "zz-removed", dueIn: -700 },
      ]);
      const seen: string[] = [];
      const free = {
        run: (d: Brick.EventDelivery) => sync(() => seen.push(d.id)),
      };
      await whileFull(ctx, { a: free, b: free }, 1, (dispatcher) =>
        ctx.run(dispatcher.drain),
      );
      expect(seen).toEqual(["1", "2", "3", "4", "5", "6"]);
      const rows = await statuses(ctx);
      // A row of a listener that is no longer registered is found and parked too.
      expect(rows["gone:zz-removed"].status).toBe("dead");
      expect(rows["later:a"]).toMatchObject({ status: "pending", attempts: 0 });
      for (const { id } of backlog(60))
        expect(rows[`${id}:full`]).toMatchObject({
          status: "pending",
          attempts: 0,
        });
    });

    it(`claims a batch of the earliest rows of many listeners, ${how}`, async () => {
      const ctx = await setup([]);
      await setWaitingIndex(ctx, present);
      await putRows(ctx, backlog(60));
      await putRows(
        ctx,
        Array.from({ length: 24 }, (_, index) => ({
          id: String(index),
          listener: `free-${index % 8}`,
          dueIn: -10_000 + index,
        })),
      );
      const batches: number[][] = [];
      let batch: number[] = [];
      const free = {
        run: (d: Brick.EventDelivery) =>
          Effect.gen(function* () {
            batch.push(Number(d.id));
            // The whole batch has started when the first of it ends.
            yield* Effect.sleep(20);
            if (batch.length) batches.push(batch);
            batch = [];
          }),
      };
      await whileFull(
        ctx,
        Object.fromEntries(
          Array.from({ length: 8 }, (_, index) => [`free-${index}`, free]),
        ),
        6,
        (dispatcher) => ctx.run(dispatcher.drain),
      );
      expect(batches.map((ids) => ids.toSorted((a, b) => a - b))).toEqual(
        [0, 6, 12, 18].map((from) =>
          Array.from({ length: 6 }, (_, index) => from + index),
        ),
      );
    });

    it(`takes over an expired claim, and keeps a retry to its time, past a backlog, ${how}`, async () => {
      const ctx = await setup([]);
      await setWaitingIndex(ctx, present);
      await putRows(ctx, backlog(60));
      await putRows(ctx, [{ id: "lost", listener: "a", dueIn: -1_000 }], {
        status: "claimed",
        attempts: 1,
        claimedAt: new Date(Date.now() - 120_000),
      });
      await putRows(ctx, [{ id: "bad", listener: "b", dueIn: -1_000 }]);
      const seen: string[] = [];
      const listeners = {
        a: {
          run: (d: Brick.EventDelivery) =>
            sync(() => seen.push(`${d.id} ${d.attempt}`)),
        },
        b: { run: () => Effect.fail(new Error("no")) },
      };
      await whileFull(ctx, listeners, 2, async (dispatcher) => {
        await ctx.run(dispatcher.drain);
        await ctx.run(dispatcher.drain);
      });
      expect(seen).toEqual(["lost 2"]);
      const retry = (await statuses(ctx))["bad:b"];
      expect(retry).toMatchObject({ status: "pending", attempts: 1 });
      expect(retry.availableAt.getTime()).toBeGreaterThan(Date.now());
    });
  }

  it("goes on when the waiting index is dropped while it runs", async () => {
    const ctx = await setup([]);
    await setWaitingIndex(ctx, true);
    await putRows(ctx, backlog(60));
    const seen: string[] = [];
    const a = { run: (d: Brick.EventDelivery) => sync(() => seen.push(d.id)) };
    await whileFull(ctx, { a }, 2, async (dispatcher) => {
      await putRows(ctx, [{ id: "1", listener: "a", dueIn: -10 }]);
      await ctx.run(dispatcher.drain);
      await setWaitingIndex(ctx, false);
      await putRows(ctx, [{ id: "2", listener: "a", dueIn: -10 }]);
      await waitFor(async () => {
        await ctx.run(dispatcher.drain);
        return seen.length === 2;
      });
    });
    expect(seen).toEqual(["1", "2"]);
  });
}

/** How claims work on both engines, whose claim SQL differs. `startHub` stops the hub after the test. */
export function claimSuite(
  setup: Setup,
  startHub: (hub: Brick.AppEvents) => Promise<void>,
) {
  it("takes over a claim that was never finished", async () => {
    const calls: string[] = [];
    const ctx = await setup(
      [
        {
          name: "mail",
          on: "item.create",
          run: () => sync(() => calls.push("ran")),
        },
      ],
      { claimTimeoutMs: 20 },
    );
    await ctx.record();
    await ctx.run(
      ctx.db
        .update(ctx.outbox)
        .set({ status: "claimed", claimedAt: new Date(Date.now() - 1000) }),
    );
    await ctx.hub.drain();
    expect(calls).toEqual(["ran"]);
    expect(await ctx.hub.counts()).toEqual({
      pending: 0,
      claimed: 0,
      delivered: 1,
      dead: 0,
    });
  });

  it("does not take a claim that is still fresh", async () => {
    let calls = 0;
    const ctx = await setup(
      [{ name: "mail", on: "item.create", run: () => sync(() => calls++) }],
      { claimTimeoutMs: 60_000 },
    );
    await ctx.record();
    await ctx.run(
      ctx.db
        .update(ctx.outbox)
        .set({ status: "claimed", claimedAt: new Date() }),
    );
    await ctx.hub.drain();
    expect(calls).toBe(0);
    expect(await ctx.hub.counts()).toMatchObject({ claimed: 1, delivered: 0 });
  });

  it("holds a listener to its concurrency, and leaves the others alone", async () => {
    let active = 0;
    let peak = 0;
    const done = { capped: 0, free: 0 };
    const ctx = await setup([
      {
        name: "capped",
        on: "item.create",
        concurrency: 2,
        run: () =>
          Effect.gen(function* () {
            peak = Math.max(peak, ++active);
            yield* Effect.sleep(20);
            active--;
            done.capped++;
          }),
      },
      {
        name: "free",
        on: "item.create",
        run: () => sync(() => done.free++),
      },
    ]);
    for (let i = 0; i < 7; i++) await ctx.record();
    // The first claim takes two of the capped and all of the free deliveries.
    expect(await ctx.hub.drain()).toBe(14);
    expect(peak).toBe(2);
    expect(done).toEqual({ capped: 7, free: 7 });
    expect(await ctx.hub.counts()).toMatchObject({ delivered: 14, claimed: 0 });
  });

  it("leaves a waiting row pending, unclaimed, while the timer ticks at the cap", async () => {
    const gate = Promise.withResolvers<void>();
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
              yield* Effect.promise(() => gate.promise);
              active--;
            }),
        },
      ],
      { timer: true, intervalMs: 5 },
    );
    await startHub(ctx.hub);
    await ctx.record();
    await ctx.record();
    await waitFor(async () => (await ctx.hub.counts()).claimed === 1);
    // Many ticks find the listener full: a claim of the second row would show here.
    await Bun.sleep(60);
    expect(await ctx.hub.counts()).toMatchObject({ pending: 1, claimed: 1 });
    expect(peak).toBe(1);
    gate.resolve();
    await waitFor(async () => (await ctx.hub.counts()).delivered === 2);
    expect(peak).toBe(1);
  });

  it("takes over the stale claim of a capped listener, by that listener's own timeout", async () => {
    const calls: string[] = [];
    const ctx = await setup([
      {
        name: "capped",
        on: "item.create",
        concurrency: 1,
        claimTimeout: "10 minutes",
        run: () => sync(() => calls.push("capped")),
      },
    ]);
    await ctx.record();
    const claimedAgo = (minutes: number) =>
      ctx.run(
        ctx.db.update(ctx.outbox).set({
          status: "claimed",
          claimedAt: new Date(Date.now() - minutes * 60_000),
        }),
      );
    // Older than the dispatcher's 60 seconds, newer than the listener's 10 minutes.
    await claimedAgo(5);
    await ctx.hub.drain();
    expect(calls).toEqual([]);
    await claimedAgo(11);
    await ctx.hub.drain();
    expect(calls).toEqual(["capped"]);
    expect(await ctx.hub.counts()).toMatchObject({ delivered: 1, claimed: 0 });
  });
}
