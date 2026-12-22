import {
  afterEach,
  describe,
  expect,
  it,
  setSystemTime,
  spyOn,
} from "bun:test";
import { Context, Clock, Effect, Layer, ManagedRuntime, Scope } from "effect";
import * as Brick from "../src";
import { makeSchedule } from "../src/schedules/schedule";
import { CurrentCall } from "../src/context";
import { createEvents } from "../src/events/hub";
import { makeScheduler, type Scheduler } from "../src/schedules/scheduler";
import type { Schedule } from "../src/schedules/schedule";
import { disposeAfter, SCHEDULES_DDL, sync, waitFor } from "./events-helpers";

afterEach(() => {
  setSystemTime();
});

let serial = 0;

const at = (iso: string) => {
  const date = new Date(iso);
  setSystemTime(date);
  return date;
};

const table = Brick.scheduleTable("sqlite");

/** The schedules of an app over a database of their own, built the way `Brick.App` builds them. */
async function setup(configs: Brick.ScheduleConfig[], telemetry = false) {
  const database = Brick.Database("main", {
    tables: { schedules: table },
    sqlite: ":memory:",
  });
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db) => db.run(SCHEDULES_DDL)),
  ).pipe(Layer.provide(database.layer));
  const service = Brick.Service(`schedules_test_${++serial}`, { database });
  const events = createEvents(
    {
      schedules: configs.map(makeSchedule),
      dispatch: { timer: false },
    },
    [service],
    telemetry,
  );
  const runtime = disposeAfter(
    ManagedRuntime.make(
      events.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            database.layer,
            migrate,
            ...(telemetry ? [Brick.telemetryLayer] : []),
          ),
        ),
      ),
    ),
  );
  const db = await runtime.runPromise(database.Database);
  const schedules = events.bind(runtime).schedules!;
  const row = async (name: string) =>
    ((await runtime.runPromise(db.select().from(table) as any)) as any[]).find(
      (r) => r.name === name,
    );
  const setRow = (values: object) =>
    runtime.runPromise(db.update(table).set(values) as any);
  /** Another process: a scheduler of its own over the same table. */
  const process = (
    list: Schedule[],
    runner: (
      schedule: Schedule,
      run: Brick.ScheduleRun,
    ) => Effect.Effect<void, unknown>,
    options: { timer: boolean; intervalMs?: number } = { timer: false },
    over: any = db,
  ): Scheduler =>
    makeScheduler({
      db: over,
      table,
      schedules: list,
      runner,
      options: { intervalMs: 1000, claimTimeoutMs: 60_000, ...options },
      context: Context.empty(),
      scope: Effect.runSync(Scope.make()),
    });
  return { runtime, db, schedules, row, setRow, process };
}

/**
 * `db`, but the first claim (an `update` ending in `returning`) waits for
 * `before` to finish: another process acting between this one's read and its
 * claim.
 */
function beforeFirstClaim(db: any, before: Effect.Effect<unknown>): any {
  let armed = true;
  const chain = (builder: any): any =>
    new Proxy(builder, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const result = value.apply(target, args);
          if (prop === "returning" && armed) {
            armed = false;
            return Effect.andThen(before, result);
          }
          return chain(result);
        };
      },
    });
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== "update") return Reflect.get(target, prop);
      return (t: unknown) => chain(target.update(t));
    },
  });
}

/** A run handler that records what it was given. */
function recorder() {
  const calls: Brick.ScheduleRun[] = [];
  return {
    calls,
    run: (run: Brick.ScheduleRun) => sync(() => calls.push(run)),
  };
}

const noop = () => Effect.void;

describe("makeSchedule", () => {
  const run = noop;
  it("refuses bad declarations", () => {
    const bad: [Partial<Brick.ScheduleConfig>, string][] = [
      [{ name: "", every: "1h", run }, "needs a name"],
      [{ name: "a:b", every: "1h", run }, "must not contain ':'"],
      [{ name: "a", run }, "cron expression or an interval"],
      [{ name: "a", cron: "* * * * *", every: "1h", run } as any, "not both"],
      [{ name: "a", every: "1h" }, "run must be a function"],
      [{ name: "a", cron: "61 * * * *", run }, "outside 0-59"],
      [{ name: "a", cron: "0 0 30 2 *", run }, "never fires"],
      [{ name: "a", cron: "@daily", timeZone: "Mars/Base", run }, "time zone"],
      [{ name: "a", every: "soon", run }, "not a duration"],
      [{ name: "a", every: "1h", maxAttempts: 0, run }, "maxAttempts"],
      [{ name: "a", every: "1h", catchUp: "all" as any, run }, "catchUp"],
    ];
    for (const [config, message] of bad)
      expect(() => makeSchedule(config as Brick.ScheduleConfig)).toThrow(
        message,
      );
  });

  it("takes zero jitter and zero backoff", () => {
    const schedule = makeSchedule({
      name: "a",
      every: "1h",
      jitter: 0,
      backoff: 0,
      run,
    });
    expect([schedule.jitterMs, schedule.backoffMs]).toEqual([0, 0]);
    const text = makeSchedule({
      name: "b",
      every: "1h",
      jitter: "0m",
      backoff: "0s",
      run,
    });
    expect([text.jitterMs, text.backoffMs]).toEqual([0, 0]);
    expect(() =>
      makeSchedule({ name: "c", every: "100000000000d", run }),
    ).toThrow("not a duration");
  });

  it("needs one schedule table and unique names", () => {
    const schedule = { name: "a", every: "1h", run } as const;
    const service = Brick.Service(`schedules_none_${++serial}`, {
      database: Brick.Database("service", { tables: {}, sqlite: ":memory:" }),
    });
    service.schedule(schedule);
    expect(() => Brick.App({ services: [service] })).toThrow(
      "no service database holds one",
    );
    const again = Brick.Service(`schedules_again_${++serial}`);
    again.schedule(schedule);
    expect(() => Brick.App({ services: [service, again] })).toThrow(
      Brick.DuplicateNameError,
    );
    const other = Brick.Service(`schedules_two_${++serial}`, {
      database: Brick.Database("other", {
        tables: {
          s: Brick.scheduleTable("sqlite", { name: "other_schedules" }),
        },
        sqlite: ":memory:",
      }),
    });
    const first = Brick.Service(`schedules_one_${++serial}`, {
      database: Brick.Database("first", {
        tables: { s: table },
        sqlite: ":memory:",
      }),
    });
    first.schedule(schedule);
    expect(() => Brick.App({ services: [first, other] })).toThrow(
      "several databases hold one",
    );
  });
});

describe("schedules", () => {
  it("runs nothing until the app's events start", async () => {
    const { calls, run } = recorder();
    const { row } = await setup([{ name: "tick", every: "1h", run }]);
    // Brick.App() and the declarations wrote nothing and ran nothing.
    expect(await row("tick")).toBeUndefined();
    expect(calls).toHaveLength(0);
    const database = Brick.Database("main", {
      tables: { schedules: table },
      sqlite: ":memory:",
    });
    const service = Brick.Service(`schedules_test_${++serial}`, { database });
    service.schedule({ name: "tick", every: "1h", run });
    const app = Brick.App({
      services: [service],
      events: {
        dispatch: { timer: false },
      },
      requestLogging: false,
      docs: false,
    });
    expect(app.definition.events?.schedules).toEqual([
      { name: "tick", kind: "handler", every: 3_600_000, enabled: true },
    ]);
    await app.stop();
  });

  it("runs an interval at once, then that long after each success", async () => {
    const start = at("2026-01-01T00:00:00Z");
    const { calls, run } = recorder();
    const { schedules, row } = await setup([
      { name: "tick", every: "6h", run },
    ]);
    expect(await schedules.drain()).toBe(1);
    expect(calls[0]).toMatchObject({
      schedule: "tick",
      slot: start.toISOString(),
      trigger: "schedule",
      attempt: 1,
      runKey: `tick:${start.toISOString()}`,
    });
    expect((await row("tick")).nextAt.toISOString()).toBe(
      "2026-01-01T06:00:00.000Z",
    );
    at("2026-01-01T05:59:00Z");
    expect(await schedules.drain()).toBe(0);
    at("2026-01-01T06:00:00Z");
    expect(await schedules.drain()).toBe(1);
    expect(calls).toHaveLength(2);
  });

  it("runs at the due time in the pattern the docs' Testing section shows", async () => {
    const { calls, run } = recorder();
    const { schedules } = await setup([
      { name: "backup", cron: "0 3 * * *", timeZone: "Europe/Berlin", run },
    ]);
    // Drained first at the due time itself, the row is made due the next day.
    const late = await setup([
      { name: "backup", cron: "0 3 * * *", timeZone: "Europe/Berlin", run },
    ]);
    at("2026-01-01T03:00:00+01:00");
    expect(await late.schedules.drain()).toBe(0);
    // So drain once before the due time, then at it.
    at("2026-01-01T02:59:00+01:00");
    await schedules.drain();
    at("2026-01-01T03:00:00+01:00");
    expect(await schedules.drain()).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it("retries at once with zero backoff", async () => {
    at("2026-01-01T00:00:00Z");
    let tries = 0;
    const { schedules } = await setup([
      {
        name: "flaky",
        every: "1h",
        backoff: 0,
        run: () =>
          ++tries < 3 ? Effect.fail(new Error("not yet")) : Effect.void,
      },
    ]);
    await schedules.drain();
    expect(tries).toBe(3);
  });

  it("runs a cron schedule at its times only", async () => {
    at("2026-01-01T00:10:00Z");
    const { calls, run } = recorder();
    const { schedules } = await setup([
      { name: "hourly", cron: "0 * * * *", run },
      {
        name: "berlin",
        cron: "0 9 * * *",
        timeZone: "Europe/Berlin",
        run,
      },
    ]);
    expect(await schedules.drain()).toBe(0);
    const [hourly, berlin] = await schedules.list();
    expect(hourly!.nextRunAt).toBe("2026-01-01T01:00:00.000Z");
    expect(berlin!.nextRunAt).toBe("2026-01-01T08:00:00.000Z");
    at("2026-01-01T01:00:00Z");
    expect(await schedules.drain()).toBe(1);
    expect(calls[0]!.slot).toBe("2026-01-01T01:00:00.000Z");
  });

  it("retries a failed run of the same slot with backoff, then moves on", async () => {
    at("2026-01-01T00:00:00Z");
    const attempts: number[] = [];
    const { schedules, row } = await setup([
      {
        name: "flaky",
        cron: "0 0 * * *",
        backoff: "1m",
        maxAttempts: 3,
        run: ({ attempt }) => {
          attempts.push(attempt);
          return Effect.fail(new Error(`boom ${attempt}`));
        },
      },
    ]);
    await schedules.drain();
    at("2026-01-02T00:00:00Z");
    await schedules.drain();
    let state = await row("flaky");
    expect(state.slot.toISOString()).toBe("2026-01-02T00:00:00.000Z");
    expect(state.nextAt.toISOString()).toBe("2026-01-02T00:01:00.000Z");
    at("2026-01-02T00:01:00Z");
    await schedules.drain();
    // The second retry waits twice as long.
    expect((await row("flaky")).nextAt.toISOString()).toBe(
      "2026-01-02T00:03:00.000Z",
    );
    at("2026-01-02T00:03:00Z");
    await schedules.drain();
    expect(attempts).toEqual([1, 2, 3]);
    state = await row("flaky");
    expect(state.nextAt.toISOString()).toBe("2026-01-03T00:00:00.000Z");
    expect(state.attempts).toBe(0);
    expect(state.lastSuccessAt).toBeNull();
    const [listed] = await schedules.list();
    expect(listed!.runs.map((r) => [r.outcome, r.attempt, r.error])).toEqual([
      ["failed", 3, "boom 3"],
      ["failed", 2, "boom 2"],
      ["failed", 1, "boom 1"],
    ]);
  });

  it("counts a run that dies as a failed try", async () => {
    at("2026-01-01T00:00:00Z");
    const { schedules } = await setup([
      {
        name: "crash",
        every: "1h",
        maxAttempts: 1,
        run: () =>
          Effect.sync(() => {
            throw new Error("thrown");
          }),
      },
    ]);
    await schedules.drain();
    const [listed] = await schedules.list();
    expect(listed!.runs.map((r) => [r.outcome, r.error])).toEqual([
      ["failed", "thrown"],
    ]);
  });

  it("logs a failed run as the full cause, not only the message", async () => {
    at("2026-01-01T00:00:00Z");
    const logged: unknown[][] = [];
    const log = spyOn(console, "log").mockImplementation((...args) => {
      logged.push(args);
    });
    const error = spyOn(console, "error").mockImplementation((...args) => {
      logged.push(args);
    });
    try {
      const { schedules } = await setup([
        {
          name: "crash",
          every: "1h",
          maxAttempts: 1,
          run: () =>
            Effect.sync(() => {
              throw new Error("thrown by the run");
            }),
        },
      ]);
      await schedules.drain();
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    const text = logged.flat().map(String).join("\n");
    expect(text).toContain("Schedule 'crash' failed (attempt 1)");
    expect(text).toContain("thrown by the run");
    // The stack of the defect is in it: the whole cause, not `error.message`.
    expect(text).toContain("schedules.test.ts");
  });

  it("counts a slot done only after success", async () => {
    at("2026-01-01T00:00:00Z");
    let fail = true;
    const slots: string[] = [];
    const { schedules, row } = await setup([
      {
        name: "backup",
        every: "1h",
        backoff: "10s",
        run: ({ slot }) => {
          slots.push(slot);
          return fail ? Effect.fail(new Error("disk full")) : Effect.void;
        },
      },
    ]);
    await schedules.drain();
    fail = false;
    at("2026-01-01T00:00:10Z");
    await schedules.drain();
    expect(slots).toEqual([
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    ]);
    const state = await row("backup");
    expect(state.lastSuccessAt.toISOString()).toBe("2026-01-01T00:00:10.000Z");
    // An interval counts from the end of the last success.
    expect(state.nextAt.toISOString()).toBe("2026-01-01T01:00:10.000Z");
  });

  it("takes over a run whose process died, and runs the slot again", async () => {
    at("2026-01-01T00:00:00Z");
    const { calls, run } = recorder();
    const { setRow, schedules, row } = await setup([
      { name: "report", cron: "0 0 * * *", run },
    ]);
    await schedules.drain();
    // Another process claimed the midnight run, then died without finishing.
    at("2026-01-02T00:00:00Z");
    await setRow({
      runId: "dead-process",
      startedAt: new Date(),
      leaseUntil: new Date(Date.now() + 60_000),
      attempts: 1,
    });
    expect(await schedules.drain()).toBe(0);
    at("2026-01-02T00:01:01Z");
    expect(await schedules.drain()).toBe(1);
    expect(calls).toMatchObject([
      { slot: "2026-01-02T00:00:00.000Z", attempt: 2 },
    ]);
    const [listed] = await schedules.list();
    expect(listed!.runs.map((r) => [r.outcome, r.attempt])).toEqual([
      ["succeeded", 2],
      ["failed", 1],
    ]);
    expect(listed!.runs[1]!.error).toContain("stopped before it finished");
    expect((await row("report")).nextAt.toISOString()).toBe(
      "2026-01-03T00:00:00.000Z",
    );
  });

  it("runs without the context of the request that drained it", async () => {
    let seen: unknown = "unset";
    const { runtime } = await setup([
      {
        name: "report",
        every: "1h",
        run: () =>
          Effect.gen(function* () {
            seen = yield* CurrentCall;
          }),
      },
    ]);
    await runtime.runPromise(
      Brick.Events.use((hub) => hub.scheduler!.drain).pipe(
        Effect.provideService(CurrentCall, {
          traceId: "tr_request",
          requestId: "req_request",
        }),
      ),
    );
    expect(seen).toBeUndefined();
  });

  it("records a crashed run with its own slot when a manual trigger replaces it", async () => {
    at("2026-01-01T00:00:00Z");
    const { calls, run } = recorder();
    const { setRow, schedules } = await setup([
      { name: "report", cron: "0 0 * * *", run },
    ]);
    await schedules.drain();
    at("2026-01-02T00:00:00Z");
    await setRow({
      runId: "dead-process",
      startedAt: new Date(),
      leaseUntil: new Date(Date.now() + 60_000),
      attempts: 1,
    });
    at("2026-01-02T00:05:00Z");
    expect(await schedules.trigger("report")).toBe(true);
    expect(await schedules.drain()).toBe(1);
    expect(calls).toMatchObject([{ trigger: "manual", attempt: 1 }]);
    const [listed] = await schedules.list();
    expect(
      listed!.runs.map((r) => [r.outcome, r.trigger, r.slot, r.attempt]),
    ).toEqual([
      ["succeeded", "manual", "2026-01-02T00:05:00.000Z", 1],
      ["failed", "schedule", "2026-01-02T00:00:00.000Z", 1],
    ]);
  });

  it("traces a run as a root span when telemetry is on", async () => {
    Brick.spanStore.clear();
    const traced = await setup(
      [{ name: "report", every: "1h", run: () => Effect.void }],
      true,
    );
    await traced.schedules.drain();
    const span = Brick.spanStore
      .spans()
      .find((s) => s.name === "schedule report");
    expect(span?.parentSpanId).toBeUndefined();
    expect(span?.attributes).toMatchObject({
      "brick.schedule": "report",
      "brick.schedule.trigger": "schedule",
      "brick.schedule.outcome": "succeeded",
    });
  });

  it("moves to a changed cron time even when the old code finished the last run", async () => {
    // A rolling deploy changes 03:00 to 04:00 while the old process runs 03:00.
    at("2026-01-01T02:00:00Z");
    const { process } = await setup([]);
    const old = makeSchedule({
      name: "job",
      cron: "0 3 * * *",
      run: noop,
    });
    const changed = makeSchedule({
      name: "job",
      cron: "0 4 * * *",
      run: noop,
    });
    let release!: () => void;
    const ran: string[] = [];
    const oldProcess = process([old], () => {
      ran.push(`old ${new Date().toISOString()}`);
      return Effect.promise(() => new Promise<void>((r) => (release = r)));
    });
    const newProcess = process([changed], () =>
      sync(() => ran.push(`new ${new Date().toISOString()}`)),
    );
    await Effect.runPromise(oldProcess.drain);
    at("2026-01-01T03:00:00Z");
    const running = Effect.runPromise(oldProcess.drain);
    await waitFor(() => ran.length === 1);
    expect(await Effect.runPromise(newProcess.drain)).toBe(0);
    release();
    await running;
    // The old process exits; the new one carries on alone.
    at("2026-01-02T03:00:00Z");
    expect(await Effect.runPromise(newProcess.drain)).toBe(0);
    at("2026-01-02T04:00:00Z");
    expect(await Effect.runPromise(newProcess.drain)).toBe(1);
    expect(ran).toEqual([
      "old 2026-01-01T03:00:00.000Z",
      "new 2026-01-02T04:00:00.000Z",
    ]);
  });

  it("runs an overdue interval at once with catchUp skip: there is no later time to wait for", async () => {
    at("2026-01-01T00:00:00Z");
    const { calls, run } = recorder();
    const { schedules } = await setup([
      { name: "sweep", every: "1h", catchUp: "skip", run },
    ]);
    await schedules.drain();
    // Down from 00:00 to 04:30.
    at("2026-01-01T04:30:00Z");
    expect(await schedules.drain()).toBe(1);
    expect(calls).toHaveLength(2);
    expect((await schedules.list())[0]!.nextRunAt).toBe(
      "2026-01-01T05:30:00.000Z",
    );
  });

  it("does not claim a row that changed between reading it and claiming it", async () => {
    at("2026-01-01T00:00:00Z");
    const { calls, run } = recorder();
    const { db, process, setRow, row } = await setup([]);
    const schedule = makeSchedule({ name: "report", cron: "0 0 * * *", run });
    const runner = (_s: Schedule, r: Brick.ScheduleRun) => run(r);
    const other = process([schedule], runner);
    await Effect.runPromise(other.drain);
    // A process claimed today's run and died.
    at("2026-01-02T00:00:00Z");
    await setRow({
      runId: "dead-process",
      startedAt: new Date(),
      leaseUntil: new Date(Date.now() + 60_000),
      attempts: 1,
    });
    at("2026-01-02T00:05:00Z");
    // This process reads the dead claim; before it claims, the other process
    // triggers a manual run, which records the dead try and clears the claim.
    const raced = process(
      [schedule],
      runner,
      { timer: false },
      beforeFirstClaim(db, Effect.asVoid(other.trigger("report"))),
    );
    // The row changed under it, so it backs off; the next poll claims it.
    expect(await Effect.runPromise(raced.drain)).toBe(0);
    expect(await Effect.runPromise(raced.drain)).toBe(1);
    expect(calls.map((c) => c.trigger)).toEqual(["manual"]);
    const stopped = (await row("report")).runs.filter((r: { error?: string }) =>
      r.error?.includes("stopped"),
    );
    expect(stopped).toEqual([
      expect.objectContaining({ slot: "2026-01-02T00:00:00.000Z", attempt: 1 }),
    ]);
  });

  it("runs slots missed while down once, or skips them", async () => {
    at("2026-01-01T00:30:00Z");
    const once = recorder();
    const skip = recorder();
    const { schedules } = await setup([
      { name: "once", cron: "0 * * * *", run: once.run },
      { name: "skip", cron: "0 * * * *", catchUp: "skip", run: skip.run },
    ]);
    await schedules.drain();
    // Down from 00:30 to 05:30: five slots missed.
    at("2026-01-01T05:30:00Z");
    await schedules.drain();
    expect(once.calls).toMatchObject([{ slot: "2026-01-01T01:00:00.000Z" }]);
    expect(skip.calls).toHaveLength(0);
    const [onceState, skipState] = await schedules.list();
    expect(onceState!.nextRunAt).toBe("2026-01-01T06:00:00.000Z");
    expect(skipState!.nextRunAt).toBe("2026-01-01T06:00:00.000Z");
    expect(skipState!.runs.map((r) => r.outcome)).toEqual(["skipped"]);
    // On time, both run.
    at("2026-01-01T06:00:20Z");
    await schedules.drain();
    expect(once.calls).toHaveLength(2);
    expect(skip.calls).toHaveLength(1);
  });

  it("never overlaps a run with the next one", async () => {
    at("2026-01-01T00:00:00Z");
    let release!: () => void;
    let entered = 0;
    const { schedules, row } = await setup([
      {
        name: "slow",
        cron: "*/5 * * * *",
        run: () => {
          entered++;
          return Effect.promise(() => new Promise<void>((r) => (release = r)));
        },
      },
    ]);
    await schedules.drain();
    at("2026-01-01T00:05:00Z");
    const first = schedules.drain();
    await waitFor(() => entered === 1);
    expect(await schedules.trigger("slow")).toBe(false);
    expect((await schedules.list())[0]!.running).toBe(true);
    // Two more slots pass while it runs.
    at("2026-01-01T00:12:00Z");
    release();
    await first;
    expect(entered).toBe(1);
    expect((await row("slow")).nextAt.toISOString()).toBe(
      "2026-01-01T00:15:00.000Z",
    );
  });

  it("runs on a manual trigger, even when disabled", async () => {
    at("2026-01-01T00:00:00Z");
    const { calls, run } = recorder();
    const { schedules } = await setup([
      { name: "off", every: "1m", enabled: false, run },
    ]);
    expect(await schedules.drain()).toBe(0);
    expect(await schedules.trigger("off")).toBe(true);
    expect(await schedules.drain()).toBe(1);
    expect(calls).toMatchObject([{ trigger: "manual" }]);
    await expect(schedules.trigger("nope")).rejects.toThrow("No schedule");
  });

  it("works out the next time again when the cron expression changes", async () => {
    at("2026-01-01T00:30:00Z");
    const first = await setup([{ name: "job", cron: "0 0 * * *", run: noop }]);
    await first.schedules.drain();
    expect((await first.schedules.list())[0]!.nextRunAt).toBe(
      "2026-01-02T00:00:00.000Z",
    );
    const changed = makeSchedule({
      name: "job",
      cron: "0 * * * *",
      run: noop,
    });
    const scheduler = first.process([changed], () => Effect.void);
    await Effect.runPromise(scheduler.drain);
    expect((await Effect.runPromise(scheduler.list))[0]!.nextRunAt).toBe(
      "2026-01-01T01:00:00.000Z",
    );
  });

  describe("while two versions of the app run", () => {
    const versions = async (
      before: Omit<Brick.ScheduleConfig, "name" | "run">,
      after: Omit<Brick.ScheduleConfig, "name" | "run">,
      fails: (id: string, run: Brick.ScheduleRun) => boolean = () => false,
    ) => {
      const { process } = await setup([]);
      const ran: string[] = [];
      const start = (id: string, when: object) =>
        process(
          [
            makeSchedule({
              name: "job",
              run: noop,
              ...when,
            } as any),
          ],
          (_schedule, run) =>
            Effect.suspend(() => {
              ran.push(`${id} ${run.trigger}`);
              return fails(id, run)
                ? Effect.fail(new Error("no"))
                : Effect.void;
            }),
        );
      const drain = (scheduler: Scheduler) =>
        Effect.runPromise(scheduler.drain);
      const old = start("old", before);
      await drain(old);
      const changed = start("new", after);
      await drain(changed);
      ran.length = 0;
      return { old, changed, ran, drain };
    };

    it("runs an interval that only one of them defines so, whichever looks first", async () => {
      at("2026-01-01T00:00:00Z");
      const { old, changed, ran, drain } = await versions(
        { every: "10m" },
        { every: "5m" },
      );
      at("2026-01-01T00:05:00Z");
      expect(await drain(old)).toBe(0);
      expect(await drain(changed)).toBe(1);
      expect(ran).toEqual(["new schedule"]);
    });

    it("does not lose today's run to the version that is on its way out", async () => {
      at("2026-01-01T02:00:00Z");
      const { old, changed, ran, drain } = await versions(
        { cron: "0 3 * * *" },
        { cron: "0 4 * * *" },
      );
      at("2026-01-01T04:00:00Z");
      expect(await drain(old)).toBe(0);
      expect(await drain(changed)).toBe(1);
      expect(ran).toEqual(["new schedule"]);
    });

    it("runs a manual trigger in either of them", async () => {
      at("2026-01-01T02:00:00Z");
      const { old, changed, ran, drain } = await versions(
        { cron: "0 3 * * *" },
        { cron: "0 4 * * *" },
      );
      expect(await Effect.runPromise(old.trigger("job"))).toBe(true);
      expect(await drain(old)).toBe(1);
      expect(await Effect.runPromise(old.trigger("job"))).toBe(true);
      expect(await drain(changed)).toBe(1);
      expect(ran).toEqual(["old manual", "new manual"]);
    });

    it("leaves the due times to the version that set them after a manual run in the other", async () => {
      at("2026-01-01T02:00:00Z");
      const { old, changed, ran, drain } = await versions(
        { cron: "0 3 * * *" },
        { cron: "0 5 * * *", timeZone: "Europe/Berlin" },
      );
      expect(await Effect.runPromise(changed.trigger("job"))).toBe(true);
      expect(await drain(old)).toBe(1);
      const nextRunAt = async () =>
        (await Effect.runPromise(changed.list))[0]!.nextRunAt;
      expect(await nextRunAt()).toBe("2026-01-01T04:00:00.000Z");
      at("2026-01-01T03:00:00Z");
      expect(await drain(old)).toBe(0);
      at("2026-01-01T04:00:00Z");
      expect(await drain(changed)).toBe(1);
      expect(await drain(old)).toBe(0);
      expect(await drain(changed)).toBe(0);
      expect(ran).toEqual(["old manual", "new schedule"]);
      expect(await nextRunAt()).toBe("2026-01-02T04:00:00.000Z");
    });

    it("counts an interval as the version that set it does after a manual run in the other", async () => {
      at("2026-01-01T00:00:00Z");
      const { old, changed, ran, drain } = await versions(
        { cron: "0 3 * * *" },
        { every: "5m" },
      );
      at("2026-01-01T00:01:00Z");
      expect(await Effect.runPromise(old.trigger("job"))).toBe(true);
      expect(await drain(old)).toBe(1);
      at("2026-01-01T00:06:00Z");
      expect(await drain(old)).toBe(0);
      expect(await drain(changed)).toBe(1);
      expect(ran).toEqual(["old manual", "new schedule"]);
    });

    it("gives a failed manual run up for the next due time of the version that set it", async () => {
      at("2026-01-01T02:59:30Z");
      const { old, changed, ran, drain } = await versions(
        { cron: "0 5 * * *" },
        { cron: "0 3 * * *" },
        (id, { trigger }) => id === "old" && trigger === "manual",
      );
      expect(await Effect.runPromise(old.trigger("job"))).toBe(true);
      // Its retry would come a minute later, after 03:00.
      expect(await drain(old)).toBe(1);
      at("2026-01-01T03:00:00Z");
      expect(await drain(changed)).toBe(1);
      expect(ran).toEqual(["old manual", "new schedule"]);
    });

    it("takes a due time over once the version that set it is gone", async () => {
      at("2026-01-01T00:00:00Z");
      const { old, ran, drain } = await versions(
        { every: "10m" },
        { every: "5m" },
      );
      // The new version is rolled back; this process stays.
      at("2026-01-01T00:05:59Z");
      expect(await drain(old)).toBe(0);
      at("2026-01-01T00:06:00Z");
      await drain(old);
      await drain(old);
      expect(ran).toEqual(["old schedule"]);
    });
  });

  it("keeps a manual trigger that a new version of the app finds as it starts", async () => {
    at("2026-01-01T02:00:00Z");
    const { process } = await setup([]);
    const { calls, run } = recorder();
    const version = (cron: string) =>
      process([makeSchedule({ name: "job", cron, run: noop })], (_s, r) =>
        run(r),
      );
    expect(await Effect.runPromise(version("0 3 * * *").trigger("job"))).toBe(
      true,
    );
    const changed = version("0 4 * * *");
    expect(await Effect.runPromise(changed.drain)).toBe(1);
    expect(calls).toMatchObject([{ trigger: "manual" }]);
    expect((await Effect.runPromise(changed.list))[0]!.nextRunAt).toBe(
      "2026-01-01T04:00:00.000Z",
    );
  });

  it("gives one of two schedulers each slot", async () => {
    at("2026-01-01T00:00:00Z");
    const ran: string[] = [];
    const { process } = await setup([]);
    const schedule = makeSchedule({ name: "once", every: "1h", run: noop });
    const make = (id: string) =>
      process([schedule], () => sync(() => ran.push(id)));
    const [a, b] = [make("a"), make("b")];
    await Promise.all([Effect.runPromise(a.drain), Effect.runPromise(b.drain)]);
    expect(ran).toHaveLength(1);
  });

  it("keeps polling after a tick fails", async () => {
    const ran: number[] = [];
    const { db, process } = await setup([]);
    const schedule = makeSchedule({ name: "tick", every: "1h", run: noop });
    // The first write of a tick dies, as a bug in a driver would.
    let broken = false;
    const flaky = new Proxy(db, {
      get(target, prop) {
        if (prop === "insert" && !broken)
          return () => {
            broken = true;
            throw new Error("boom");
          };
        return Reflect.get(target, prop);
      },
    });
    const scheduler = process(
      [schedule],
      () => sync(() => ran.push(1)),
      { timer: true, intervalMs: 10 },
      flaky,
    );
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      await Effect.runPromise(scheduler.start);
      await waitFor(() => ran.length === 1);
    } finally {
      await Effect.runPromise(scheduler.stop);
      spy.mockRestore();
    }
    expect(broken).toBe(true);
  });

  it("starts and stops with the app's events", async () => {
    const { calls, run } = recorder();
    const database = Brick.Database("main", {
      tables: { schedules: table },
      sqlite: ":memory:",
    });
    const migrate = Layer.effectDiscard(
      Effect.flatMap(database.Database, (db) => db.run(SCHEDULES_DDL)),
    ).pipe(Layer.provide(database.layer));
    const service = Brick.Service(`schedules_test_${++serial}`, { database });
    service.schedule({ name: "tick", every: "1h", run });
    const app = Brick.App({
      services: [service],
      layer: migrate,
      events: {
        dispatch: { intervalMs: 10 },
      },
      requestLogging: false,
      docs: false,
    });
    await app.events!.start();
    await waitFor(() => calls.length === 1);
    await app.stop();
    expect(calls).toHaveLength(1);
  });

  it("counts an interval from the end of the last run, when its tries ran out too", async () => {
    at("2026-01-01T00:00:00Z");
    const { schedules, row } = await setup([
      {
        name: "flaky",
        every: "1h",
        maxAttempts: 1,
        run: () => Effect.fail(new Error("boom")),
      },
    ]);
    await schedules.drain();
    const state = await row("flaky");
    expect(state.lastSuccessAt).toBeNull();
    expect(state.nextAt.toISOString()).toBe("2026-01-01T01:00:00.000Z");
  });

  it("runs a schedule on the app's clock, not the polling clock", async () => {
    const appClock = Effect.runSync(Clock.clockWith(Effect.succeed));
    const seen: unknown[] = [];
    const { process } = await setup([]);
    const scheduler = process(
      [makeSchedule({ name: "tick", every: "1h", run: noop })],
      () =>
        Effect.flatMap(Clock.clockWith(Effect.succeed), (clock) =>
          sync(() => seen.push(clock)),
        ),
      { timer: true, intervalMs: 10 },
    );
    try {
      await Effect.runPromise(scheduler.start);
      await waitFor(() => seen.length === 1);
    } finally {
      await Effect.runPromise(scheduler.stop);
    }
    expect(seen[0]).toBe(appClock);
  });
});
