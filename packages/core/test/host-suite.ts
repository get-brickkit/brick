// What a platform adapter relies on, on either engine: drains that share no fiber, schedules fired by a cron, and the next due time.
import { expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { TestClock } from "effect/testing";
import * as Brick from "../src";
import { drainDue, fireSchedule, nextDueAt, RecordingHooks } from "../src/host";
import { waitFor } from "./events-helpers";
import { unique } from "./postgres";
import { schedule, scheduleTable } from "../../schedules/src";
import type { ScheduleRun } from "../../schedules/src";

class Platform extends Context.Service<Platform, { readonly id: number }>()(
  "test/host/Platform",
) {}

const MINUTE = 60_000;

export function hostSuite(
  engine: "sqlite" | "postgres",
  open: (tables: Record<string, unknown>) => ReturnType<typeof Brick.Database>,
) {
  /** An app in a host that polls nothing, on a `TestClock` at a whole minute. */
  const setup = async (
    define: (service: Brick.Service<string, any, any>) => void,
    dispatch: Brick.DispatchOptions = {},
    storage?: Brick.KeyValueStorage,
  ) => {
    const id = unique();
    const outbox = Brick.outboxTable(engine as "sqlite", {
      name: `host_outbox_${id}`,
    });
    const schedules = scheduleTable(engine as "sqlite", {
      name: `host_schedules_${id}`,
    });
    const database = open({ outbox, schedules });
    const service = Brick.Service(`host_${id}`, { database, uses: [Platform] });
    define(service as never);
    const seen = { recorded: 0 };
    const app = Brick.App({
      services: [service],
      requestLogging: false,
      ...(storage && { storage }),
      events: { dispatch: { ...dispatch, timer: false } },
    });
    const scope = Effect.runSync(Scope.make());
    const start = Date.UTC(2027, 0, 4, 9);
    const context = await Effect.runPromise(
      Effect.gen(function* () {
        const clock = yield* Layer.build(TestClock.layer());
        yield* Effect.provideContext(TestClock.setTime(start), clock);
        return yield* Layer.build(
          Brick.layer(app).pipe(
            Layer.provideMerge(HttpRouter.layer),
            Layer.provide(HttpServer.layerServices),
            Layer.provide(Layer.succeed(Platform)({ id: 0 })),
            Layer.provide(
              Layer.succeed(RecordingHooks)({
                onRecorded: Effect.sync(() => void seen.recorded++),
              }),
            ),
            Layer.provideMerge(Layer.succeedContext(clock)),
          ),
        );
      }).pipe(Scope.provide(scope)) as Effect.Effect<Context.Context<any>>,
    );
    const running = Context.get(context, Brick.RunningApp);
    let events = 0;
    /** Runs `effect` as a platform event: in a fiber and a scope of its own. */
    const event = <A>(effect: Effect.Effect<A, unknown, any>) =>
      Effect.runPromise(
        Effect.scoped(running.run(effect)).pipe(
          Effect.provideService(Platform, { id: ++events }),
          Effect.provideContext(context),
        ) as Effect.Effect<A>,
      );
    await event(Brick.syncSchema(database));
    const db: any = await event(database.Database);
    return {
      db,
      event,
      outbox,
      schedules,
      seen,
      start: new Date(start),
      /** Emits `count` events in one transaction. */
      emit: (count = 1) =>
        event(
          Brick.runInTransaction(
            db,
            () =>
              Effect.forEach(
                Array.from({ length: count }, (_, n) => n),
                (n) => Brick.emitEvent("thing.happened", { n }),
                { discard: true },
              ) as Effect.Effect<void, unknown, any>,
          ),
        ),
      pass: (ms: number) => event(TestClock.adjust(ms)),
      at: (ms: number) => new Date(start + ms),
      runs: async (name: string) =>
        (
          (await event(
            db.select().from(schedules).where(eq(schedules.name, name)),
          )) as any[]
        )[0],
      close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    };
  };

  it("drains many platform events at once, each with its own services", async () => {
    const ran: { n: number; platform: number }[] = [];
    const host = await setup(
      (service) =>
        service.listener({
          name: "note",
          on: "thing.happened",
          run: function* ({ payload }: any) {
            const { id } = yield* Platform;
            yield* Effect.promise(() => Bun.sleep(2));
            ran.push({ n: payload.n, platform: id });
          } as any,
        }),
      { batchSize: 5 },
    );
    await host.emit(60);
    const counts = await Promise.all(
      Array.from({ length: 8 }, () => host.event(drainDue)),
    );
    expect(counts.reduce((a, b) => a + b)).toBe(60);
    expect(new Set(ran.map(({ n }) => n)).size).toBe(60);
    expect(ran).toHaveLength(60);
    // Never the services the app was built with: each delivery saw the event that claimed it.
    expect(ran.every(({ platform }) => platform > 0)).toBe(true);
    if (engine === "postgres")
      expect(new Set(ran.map(({ platform }) => platform)).size).toBeGreaterThan(
        1,
      );
    expect(await host.event(nextDueAt)).toBeUndefined();
    await host.close();
  });

  it("counts a listener's concurrency over the platform events, and says what is left is due now", async () => {
    let live = 0;
    let most = 0;
    let ran = 0;
    const running = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const host = await setup((service) =>
      service.listener({
        name: "one-by-one",
        on: "thing.happened",
        concurrency: 1,
        run: () =>
          Effect.promise(async () => {
            most = Math.max(most, ++live);
            running.resolve();
            await release.promise;
            await Bun.sleep(5);
            live--;
            ran++;
          }),
      }),
    );
    await host.emit(6);
    const drains = Promise.all(
      Array.from({ length: 3 }, () => host.event(drainDue)),
    );
    // One delivery runs until it is released, and the rest are due.
    await running.promise;
    expect(await host.event(nextDueAt)).toEqual(host.start);
    release.resolve();
    await drains;
    await host.event(drainDue);
    expect({ most, ran }).toEqual({ most: 1, ran: 6 });
    // The slot is free again: nothing was left behind by the events that ended.
    await host.emit(1);
    expect(await host.event(drainDue)).toBe(1);
    await host.close();
  });

  it("tells the next due time: a retry that waits, a claim that runs out, and what is due now", async () => {
    let fails = 1;
    const host = await setup((service) =>
      service.listener({
        name: "flaky",
        on: "thing.happened",
        claimTimeout: "5 minutes",
        run: () => (fails-- > 0 ? Effect.die(new Error("down")) : Effect.void),
      }),
    );
    expect(await host.event(nextDueAt)).toBeUndefined();
    await host.emit();
    expect(await host.event(nextDueAt)).toEqual(host.start);
    await host.event(drainDue);
    // The first delay is a second, and up to half of it comes on top.
    const retryAt = (await host.event(nextDueAt))!.getTime();
    expect(retryAt).toBeGreaterThanOrEqual(host.at(1000).getTime());
    expect(retryAt).toBeLessThanOrEqual(host.at(1500).getTime());
    // Another process claims it, and dies.
    await host.event(
      host.db
        .update(host.outbox)
        .set({ status: "claimed", claimedAt: host.start }),
    );
    expect(await host.event(nextDueAt)).toEqual(host.at(5 * MINUTE));
    expect(await host.event(drainDue)).toBe(0);
    await host.pass(5 * MINUTE + 1);
    expect(await host.event(drainDue)).toBe(1);
    expect(await host.event(nextDueAt)).toBeUndefined();
    await host.close();
  });

  it("spreads the retries of deliveries that failed together", async () => {
    const host = await setup((service) =>
      service.listener({
        name: "down",
        on: "thing.happened",
        run: () => Effect.die(new Error("down")),
      }),
    );
    await host.emit(30);
    expect(await host.event(drainDue)).toBe(30);
    const rows: any[] = await host.event(host.db.select().from(host.outbox));
    const waits = rows.map(
      (row) => row.availableAt.getTime() - host.start.getTime(),
    );
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(1000);
    expect(Math.max(...waits)).toBeLessThanOrEqual(1500);
    expect(new Set(waits).size).toBeGreaterThan(1);
    await host.close();
  });

  it("gives up no sooner than its delays add up to, also at the longest one", async () => {
    const host = await setup(
      (service) =>
        service.listener({
          name: "down",
          on: "thing.happened",
          run: () => Effect.die(new Error("down")),
        }),
      { maxBackoffMs: 4000 },
    );
    await host.emit(5);
    // 1 + 2 + 4 + 4 + 4 + 4 + 4 seconds lie between the first try and the eighth.
    for (let second = 0; second < 23; second++) {
      await host.event(drainDue);
      await host.pass(1000);
    }
    const statuses = async () =>
      (await host.event<any[]>(host.db.select().from(host.outbox))).map(
        ({ status }) => status,
      );
    expect(await statuses()).toEqual(Array(5).fill("pending"));
    for (let second = 0; second < 20; second++) {
      await host.event(drainDue);
      await host.pass(1000);
    }
    expect(await statuses()).toEqual(Array(5).fill("dead"));
    await host.close();
  });

  it("delivers to the other listeners while the storage of a rateLimit does not answer", async () => {
    const ran = { paced: 0, free: 0 };
    const memory = Brick.memory();
    let hangs = true;
    const host = await setup(
      (service) => {
        service.listener({
          name: "paced",
          on: "thing.happened",
          rateLimit: { max: 5, windowMs: MINUTE },
          run: () => Effect.sync(() => void ran.paced++),
        });
        service.listener({
          name: "free",
          on: "*",
          run: () => Effect.sync(() => void ran.free++),
        });
      },
      {},
      Brick.Storage({
        driver: {
          ...memory,
          increment: (...args) =>
            hangs ? new Promise(() => {}) : memory.increment(...args),
        },
      }),
    );
    await host.emit(3);
    const drained = host.event(drainDue);
    // The clock stands still, so the count has not timed out.
    await waitFor(() => ran.free === 3);
    const counted = (
      await host.event<any[]>(host.db.select().from(host.outbox))
    ).filter(({ listener }) => listener === "paced");
    expect(counted.map((row) => [row.status, row.attempts])).toEqual(
      Array(3).fill(["claimed", 0]),
    );
    await host.event(Brick.emitEvent("other", {}) as any);
    expect(await host.event(drainDue)).toBe(1);
    expect(ran).toEqual({ paced: 0, free: 4 });
    await host.pass(2000);
    expect(await drained).toBe(3);
    const waiting = (
      await host.event<any[]>(host.db.select().from(host.outbox))
    ).filter(({ listener }) => listener === "paced");
    for (const row of waiting)
      expect(row).toMatchObject({ status: "pending", attempts: 0 });
    hangs = false;
    await host.pass(1000);
    expect(await host.event(drainDue)).toBe(3);
    expect(ran.paced).toBe(3);
    await host.close();
  });

  /** A storage whose counters a test can move, as another process that shares it does. */
  const sharedStorage = () => {
    const driver = Brick.memory();
    let last: [key: string, ttlMs: number, now?: number] | undefined;
    const state = { broken: false };
    const storage = Brick.Storage({
      driver: {
        ...driver,
        increment: async (...args) => {
          if (state.broken) throw new Brick.StorageError({ message: "broken" });
          return driver.increment(...(last = args));
        },
      },
    });
    return {
      storage,
      state,
      /** Another process starts `count` deliveries in the window that runs. */
      usedElsewhere: async (count: number) => {
        for (let i = 0; i < count; i++) await driver.increment(...last!);
      },
    };
  };

  it("starts at most rateLimit.max deliveries in a window, and leaves the rest in line", async () => {
    const paced: string[] = [];
    let free = 0;
    const host = await setup(
      (service) => {
        service.listener({
          name: "paced",
          on: "thing.happened",
          rateLimit: { max: 2, windowMs: MINUTE },
          run: ({ deliveryId, attempt }) =>
            Effect.suspend(() => {
              paced.push(deliveryId);
              // A retry takes a place in a window, as a first try does.
              return paced.length === 1 && attempt === 1
                ? Effect.die(new Error("once"))
                : Effect.void;
            }),
        });
        service.listener({
          name: "free",
          on: "thing.happened",
          run: () => Effect.sync(() => void free++),
        });
      },
      { claimTimeoutMs: MINUTE / 2 },
      Brick.Storage({ driver: Brick.memory() }),
    );
    await host.emit(5);
    expect(await host.event(drainDue)).toBe(7);
    expect({ paced: paced.length, free }).toEqual({ paced: 2, free: 5 });
    const waiting: any[] = (
      await host.event<any[]>(host.db.select().from(host.outbox))
    ).filter((row: any) => row.listener === "paced" && !paced.includes(row.id));
    expect(waiting).toHaveLength(3);
    for (const row of waiting)
      expect(row).toMatchObject({
        status: "pending",
        attempts: 0,
        claimedAt: null,
      });
    // Not due now, or the host would drain in a circle until then.
    expect(await host.event(nextDueAt)).toEqual(host.at(MINUTE));
    // Past the claim timeout: nothing is claimed, so nothing can be taken over.
    await host.pass(MINUTE - 1);
    expect(await host.event(drainDue)).toBe(0);
    for (const total of [4, 6]) {
      await host.pass(total === 4 ? 1 : MINUTE);
      expect(await host.event(drainDue)).toBe(2);
      expect(paced).toHaveLength(total);
    }
    expect(new Set(paced).size).toBe(5);
    expect(await host.event(nextDueAt)).toBeUndefined();
    await host.close();
  });

  it("puts back what another process left no room for, with its attempts", async () => {
    const ran: string[] = [];
    const { storage, usedElsewhere } = sharedStorage();
    const host = await setup(
      (service) => {
        service.listener({
          name: "paced",
          on: "thing.happened",
          maxAttempts: 3,
          rateLimit: { max: 3, windowMs: MINUTE },
          run: ({ attempt }) =>
            Effect.sync(() => void ran.push(`paced ${attempt}`)),
        });
        service.listener({
          name: "free",
          on: "other",
          run: () => Effect.sync(() => void ran.push("free")),
        });
      },
      { batchSize: 2 },
      storage,
    );
    await host.emit();
    expect(await host.event(drainDue)).toBe(1);
    await usedElsewhere(2);
    ran.length = 0;

    // One waits, and one was abandoned by a process that died in its last attempt.
    await host.emit(2);
    const open: any[] = (
      await host.event<any[]>(host.db.select().from(host.outbox))
    ).filter((row: any) => row.status === "pending");
    await host.event(
      host.db
        .update(host.outbox)
        .set({
          status: "claimed",
          attempts: 2,
          claimedAt: host.at(-2 * MINUTE),
        })
        .where(eq(host.outbox.id, open[0].id)),
    );
    // Behind both, in a batch of two.
    await host.pass(1);
    await host.event(Brick.emitEvent("other", {}) as any);

    expect(await host.event(drainDue)).toBe(1);
    expect(ran).toEqual(["free"]);
    const rows: any[] = await host.event(host.db.select().from(host.outbox));
    expect(rows.find((row) => row.id === open[0].id)).toMatchObject({
      status: "pending",
      attempts: 2,
    });
    expect(rows.find((row) => row.id === open[1].id)).toEqual(open[1]);
    expect(await host.event(nextDueAt)).toEqual(host.at(MINUTE));

    await host.pass(MINUTE);
    expect(await host.event(drainDue)).toBe(2);
    expect(ran.sort()).toEqual(["free", "paced 1", "paced 3"]);
    await host.close();
  });

  /** A storage that holds back its answers until the test lets them go. */
  const heldStorage = () => {
    const memory = Brick.memory();
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    return {
      asked: asked.promise,
      answer: answer.resolve,
      storage: Brick.Storage({
        driver: {
          ...memory,
          increment: async (...args) => {
            asked.resolve();
            await answer.promise;
            return memory.increment(...args);
          },
        },
      }),
    };
  };

  it("gives a delivery its whole claimTimeout, however long the count took", async () => {
    const { asked, answer, storage } = heldStorage();
    const seen: string[] = [];
    const host = await setup(
      (service) =>
        service.listener({
          name: "paced",
          on: "thing.happened",
          maxAttempts: 1,
          claimTimeout: 500,
          rateLimit: { max: 5, windowMs: MINUTE },
          run: () =>
            Effect.sync(() => void seen.push("began")).pipe(
              Effect.andThen(Effect.sleep(400)),
              Effect.andThen(Effect.sync(() => void seen.push("ended"))),
            ),
        }),
      {},
      storage,
    );
    await host.emit();
    const drained = host.event(drainDue);
    await asked;
    // Longer than the claimTimeout, and no other process takes it meanwhile.
    await host.pass(1500);
    expect((await host.event(nextDueAt))!.getTime()).toBeGreaterThan(
      host.at(1500).getTime(),
    );
    answer();
    await waitFor(() => seen.length === 1);
    await host.pass(400);
    expect(await drained).toBe(1);
    expect(seen).toEqual(["began", "ended"]);
    expect(await host.event(nextDueAt)).toBeUndefined();
    await host.close();
  });

  it("does not run a delivery whose claim was gone when the count came back", async () => {
    const { asked, answer, storage } = heldStorage();
    let ran = 0;
    const host = await setup(
      (service) =>
        service.listener({
          name: "paced",
          on: "thing.happened",
          rateLimit: { max: 5, windowMs: MINUTE },
          run: () => Effect.sync(() => void ran++),
        }),
      {},
      storage,
    );
    await host.emit();
    const drained = host.event(drainDue);
    await asked;
    // Another process took it over, and runs it.
    const theirs = { attempts: 1, claimedAt: host.at(1) };
    await host.event(host.db.update(host.outbox).set(theirs));
    answer();
    expect(await drained).toBe(0);
    expect(ran).toBe(0);
    expect(
      await host.event<any[]>(host.db.select().from(host.outbox)),
    ).toMatchObject([{ status: "claimed", ...theirs }]);
    await host.close();
  });

  it("parks a rate-limited delivery that ends its process each time it runs", async () => {
    let ran = 0;
    const host = await setup(
      (service) =>
        service.listener({
          name: "paced",
          on: "thing.happened",
          maxAttempts: 2,
          rateLimit: { max: 5, windowMs: 1000 },
          // As far as the outbox can tell: it is claimed, and nothing follows.
          run: () =>
            Effect.andThen(
              Effect.sync(() => void ran++),
              Effect.interrupt,
            ),
        }),
      {},
      Brick.Storage({ driver: Brick.memory() }),
    );
    await host.emit();
    for (let i = 0; i < 4; i++) {
      await host.event(drainDue);
      await host.pass(2 * MINUTE);
    }
    expect(ran).toBe(2);
    expect(
      await host.event<any[]>(host.db.select().from(host.outbox)),
    ).toMatchObject([
      {
        status: "dead",
        attempts: 2,
        lastError: expect.stringContaining("Its last attempt never finished"),
      },
    ]);
    await host.close();
  });

  it("takes no place in a window for a delivery that is only parked as dead", async () => {
    let ran = 0;
    const host = await setup(
      (service) =>
        service.listener({
          name: "paced",
          on: "thing.happened",
          maxAttempts: 1,
          rateLimit: { max: 1, windowMs: MINUTE },
          run: () => Effect.sync(() => void ran++),
        }),
      {},
      Brick.Storage({ driver: Brick.memory() }),
    );
    // Its process died in the only attempt.
    await host.emit();
    await host.event(
      host.db.update(host.outbox).set({
        status: "claimed",
        attempts: 1,
        claimedAt: host.at(-2 * MINUTE),
      }),
    );
    await host.emit();
    await host.event(drainDue);
    const rows = await host.event<any[]>(
      host.db.select().from(host.outbox).orderBy(host.outbox.seq),
    );
    expect(rows.map(({ status }) => status)).toEqual(["dead", "delivered"]);
    expect(ran).toBe(1);
    await host.close();
  });

  it("starts nothing that it could not count, and uses no attempt for it", async () => {
    const attempts: number[] = [];
    const { storage, state } = sharedStorage();
    state.broken = true;
    const host = await setup(
      (service) =>
        service.listener({
          name: "paced",
          on: "thing.happened",
          rateLimit: { max: 5, windowMs: MINUTE },
          run: ({ attempt }) => Effect.sync(() => void attempts.push(attempt)),
        }),
      {},
      storage,
    );
    await host.emit(2);
    expect(await host.event(drainDue)).toBe(0);
    state.broken = false;
    await host.pass(1000);
    expect(await host.event(drainDue)).toBe(2);
    expect(attempts).toEqual([1, 1]);
    await host.close();
  });

  it("fires a due time once, however often and however at once it is delivered", async () => {
    const ran: ScheduleRun[] = [];
    const host = await setup((service) => {
      schedule(service, {
        name: "every",
        every: "15m",
        run: (run) =>
          Effect.promise(async () => {
            ran.push(run);
            await Bun.sleep(2);
          }),
      });
      schedule(service, {
        name: "daily",
        cron: "0 9 * * *",
        run: (run) => Effect.sync(() => void ran.push(run)),
      });
      schedule(service, {
        name: "off",
        every: "15m",
        enabled: false,
        run: (run) => Effect.sync(() => void ran.push(run)),
      });
    });
    const fire = (name: string, at: Date) => host.event(fireSchedule(name, at));
    expect(
      (
        await Promise.all(
          Array.from({ length: 6 }, () => fire("every", host.start)),
        )
      ).filter(Boolean),
    ).toHaveLength(1);
    expect(await fire("every", host.start)).toBe(false);
    expect(ran).toMatchObject([
      {
        slot: host.start.toISOString(),
        trigger: "schedule",
        attempt: 1,
        runKey: `every:${host.start.toISOString()}`,
      },
    ]);
    // The row counts the interval from the end of the last run, so it is not due yet when the next cron comes.
    await host.pass(15 * MINUTE - 5);
    expect(await fire("every", host.at(15 * MINUTE))).toBe(true);
    // One that comes late, after a newer one, is not run.
    expect(await fire("every", host.at(5 * MINUTE))).toBe(false);
    // Its first due time, on a day the row says the next is tomorrow.
    expect(await fire("daily", host.start)).toBe(true);
    expect(await fire("daily", host.start)).toBe(false);
    expect(await fire("off", host.start)).toBe(false);
    expect(ran).toHaveLength(3);
    await expect(fire("nope", host.start)).rejects.toThrow("nope");
    await host.close();
  });

  it("does not overlap a live run, and skips a missed time when told to", async () => {
    let release!: () => void;
    let ran = 0;
    const host = await setup((service) => {
      schedule(service, {
        name: "slow",
        every: "1m",
        run: () =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                ran++;
                release = resolve;
              }),
          ),
      });
      schedule(service, {
        name: "strict",
        cron: "0 * * * *",
        catchUp: "skip",
        run: () => Effect.sync(() => void ran++),
      });
    });
    const first = host.event(fireSchedule("slow", host.start));
    while (!release) await Bun.sleep(1);
    expect(await host.event(fireSchedule("slow", host.at(MINUTE)))).toBe(false);
    release();
    expect(await first).toBe(true);
    await host.pass(2 * MINUTE);
    await host.event(fireSchedule("strict", host.start));
    expect((await host.runs("strict")).runs).toMatchObject([
      { outcome: "skipped" },
    ]);
    expect(ran).toBe(1);
    await host.close();
  });

  it("leaves a failed run to the drain, at its retry time, and never drains a new due time", async () => {
    const attempts: number[] = [];
    const host = await setup((service) => {
      schedule(service, {
        name: "flaky",
        every: "1h",
        backoff: "30s",
        run: ({ attempt }: any) =>
          Effect.suspend(() => {
            attempts.push(attempt);
            return attempt === 1 ? Effect.die(new Error("no")) : Effect.void;
          }),
      });
    });
    // The row of an interval is due from the start, and that is for the cron.
    expect(await host.event(drainDue)).toBe(0);
    expect(await host.event(nextDueAt)).toBeUndefined();
    await host.event(fireSchedule("flaky", host.start));
    expect(await host.event(fireSchedule("flaky", host.start))).toBe(false);
    expect(await host.event(nextDueAt)).toEqual(host.at(30_000));
    expect(await host.event(drainDue)).toBe(0);
    await host.pass(30_000);
    expect(await host.event(drainDue)).toBe(1);
    expect(attempts).toEqual([1, 2]);
    expect(await host.event(nextDueAt)).toBeUndefined();
    await host.pass(3 * 60 * MINUTE);
    expect(await host.event(drainDue)).toBe(0);
    await host.close();
  });

  it("takes over a run whose process died, in the drain or at the next fire", async () => {
    const ran: string[] = [];
    const host = await setup((service) => {
      schedule(service, {
        name: "job",
        every: "1h",
        run: ({ slot, attempt }: any) =>
          Effect.sync(() => void ran.push(`${slot} ${attempt}`)),
      });
    });
    const die = (slot: Date) =>
      host.event(
        host.db.update(host.schedules).set({
          slot,
          nextAt: slot,
          attempts: 1,
          trigger: "schedule",
          runId: "dead",
          startedAt: slot,
          leaseUntil: new Date(slot.getTime() + MINUTE),
        }),
      );
    await host.event(fireSchedule("job", host.start));
    ran.length = 0;
    // On Postgres a lease is timed by the database's clock, which is long past or long before these.
    const past = new Date(Date.UTC(2020, 0, 1));
    if (engine === "postgres") {
      await die(past);
      expect(await host.event(nextDueAt)).toEqual(
        new Date(past.getTime() + MINUTE),
      );
      expect(await host.event(drainDue)).toBe(1);
      expect(ran).toEqual([`${past.toISOString()} 2`]);
      await die(past);
    } else {
      await die(host.at(60 * MINUTE));
      await host.pass(60 * MINUTE);
      expect(await host.event(fireSchedule("job", host.at(60 * MINUTE)))).toBe(
        false,
      );
      await host.pass(MINUTE + 1);
      expect(await host.event(drainDue)).toBe(1);
      expect(ran).toEqual([`${host.at(60 * MINUTE).toISOString()} 2`]);
      await die(host.at(61 * MINUTE));
      await host.pass(MINUTE * 2);
    }
    // The next due time does not wait for the drain, and the dead run is kept as a failure.
    expect(await host.event(fireSchedule("job", host.at(120 * MINUTE)))).toBe(
      true,
    );
    const { runs } = await host.runs("job");
    expect(runs.slice(0, 2)).toMatchObject([
      { outcome: "succeeded", slot: host.at(120 * MINUTE).toISOString() },
      { outcome: "failed" },
    ]);
    await host.close();
  });

  it("tells the host about a run asked for by hand, and drains it", async () => {
    let ran = 0;
    const host = await setup((service) => {
      schedule(service, {
        name: "job",
        cron: "0 0 1 1 *",
        enabled: false,
        run: () => Effect.sync(() => void ran++),
      });
    });
    const trigger = Brick.Events.use((hub) => hub.scheduler!.trigger("job"));
    expect(await host.event(trigger)).toBe(true);
    expect(host.seen.recorded).toBe(1);
    expect(await host.event(nextDueAt)).toEqual(host.start);
    expect(await host.event(drainDue)).toBe(1);
    expect(ran).toBe(1);
    await host.close();
  });
}
