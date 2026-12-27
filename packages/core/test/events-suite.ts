import { expect, it } from "bun:test";
import { type Duration, Effect } from "effect";
import type * as Brick from "../src";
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
