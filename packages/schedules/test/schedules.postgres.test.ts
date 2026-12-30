import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { join } from "node:path";
import { Context, Effect, ManagedRuntime, Scope } from "effect";
import * as Brick from "../../core/src";
import { makeSchedule } from "../src/schedule";
import { makeScheduler } from "../src/scheduler";
import { waitFor } from "../../core/test/events-helpers";
import {
  cleanupAfterAll,
  requireDatabase,
  unique,
  useDatabase,
} from "../../core/test/postgres";
import { scheduleTable } from "../src";

const url = requireDatabase("schedules.postgres");
useDatabase();

afterEach(() => {
  setSystemTime();
});

describe.skipIf(!url)("schedules on Postgres", () => {
  /** A schedule table of its own, and a database connection per "process". */
  async function setup(processes: number) {
    const name = `schedules_${unique()}`;
    const table = scheduleTable("postgres", { name });
    cleanupAfterAll(`drop table if exists "${name}"`);
    const dbs = [];
    for (let index = 0; index < processes; index++) {
      const database = Brick.Database("main", {
        postgres: url!,
        tables: { table },
        max: 4,
      });
      const runtime = ManagedRuntime.make(database.layer);
      cleanup.push(() => runtime.dispose());
      dbs.push(await runtime.runPromise(database.Database));
    }
    const first = dbs[0];
    await Effect.runPromise(
      Brick.syncSchema([table], first) as Effect.Effect<void>,
    );
    return { name, table, dbs: dbs as any[] };
  }
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const dispose of cleanup.splice(0)) await dispose();
  });

  const options = { timer: false, intervalMs: 1000, claimTimeoutMs: 300 };
  const every = makeSchedule({
    name: "job",
    every: "1h",
    run: () => Effect.void,
  });

  it("reports a run by the database's clock, not the host's", async () => {
    const { table, dbs } = await setup(1);
    let release!: () => void;
    const scheduler = makeScheduler({
      db: dbs[0],
      table,
      schedules: [every],
      runner: () =>
        Effect.promise(
          () => new Promise<void>((resolve) => (release = resolve)),
        ),
      options: { ...options, claimTimeoutMs: 60_000 },
      context: Context.empty(),
      scope: Effect.runSync(Scope.make()),
    });
    const drained = Effect.runPromise(scheduler.drain);
    await waitFor(() => release !== undefined);
    // This host's clock runs two hours ahead of the database's.
    setSystemTime(new Date(Date.now() + 2 * 3_600_000));
    try {
      const [state] = await Effect.runPromise(scheduler.list);
      expect(state!.running).toBe(true);
    } finally {
      setSystemTime();
      release();
      await drained;
    }
  });

  it("runs each due time in one of many processes", async () => {
    const { table, dbs } = await setup(5);
    const scope = Effect.runSync(Scope.make());
    const runs: { process: number; slot: string }[] = [];
    const schedulers = dbs.map((db, process) =>
      makeScheduler({
        db,
        table,
        schedules: [every],
        runner: (_schedule, run) =>
          Effect.sync(() => void runs.push({ process, slot: run.slot })).pipe(
            Effect.andThen(Effect.sleep(5)),
          ),
        options,
        context: Context.empty(),
        scope,
      }),
    );
    const drainAll = () =>
      Effect.runPromise(
        Effect.all(
          schedulers.map((scheduler) => scheduler.drain),
          { concurrency: "unbounded" },
        ),
      );
    await drainAll();
    for (let round = 0; round < 10; round++) {
      await Effect.runPromise(schedulers[round % 5]!.trigger("job"));
      await drainAll();
    }
    expect(runs).toHaveLength(11);
    expect(new Set(runs.map((run) => run.slot)).size).toBe(11);
  });

  it("judges a claim by the database's clock, not a host whose clock runs ahead", async () => {
    const { table, dbs } = await setup(2);
    const scope = Effect.runSync(Scope.make());
    const lease = { ...options, claimTimeoutMs: 60_000 };
    let release!: () => void;
    const holder = makeScheduler({
      db: dbs[0],
      table,
      schedules: [every],
      runner: () =>
        Effect.promise(
          () => new Promise<void>((resolve) => (release = resolve)),
        ),
      options: lease,
      context: Context.empty(),
      scope,
    });
    const running = Effect.runPromise(holder.drain);
    await waitFor(
      async () => (await Effect.runPromise(holder.list))[0]!.running,
    );
    // A second host whose clock is two minutes ahead.
    setSystemTime(new Date(Date.now() + 120_000));
    try {
      const ahead = makeScheduler({
        db: dbs[1],
        table,
        schedules: [every],
        runner: () => Effect.void,
        options: lease,
        context: Context.empty(),
        scope,
      });
      expect(await Effect.runPromise(ahead.drain)).toBe(0);
    } finally {
      setSystemTime();
      release();
      await running;
    }
  });

  it("takes over the run of a process that was killed mid-run", async () => {
    const { name, table, dbs } = await setup(1);
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "fixtures", "schedule-crash.ts"),
        url!,
        name,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    try {
      const reader = child.stdout.getReader();
      const { value } = await reader.read();
      expect(new TextDecoder().decode(value)).toContain("running");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }

    const attempts: number[] = [];
    const scope = Effect.runSync(Scope.make());
    const scheduler = makeScheduler({
      db: dbs[0],
      table,
      schedules: [every],
      runner: (_schedule, run) =>
        Effect.sync(() => void attempts.push(run.attempt)),
      options,
      context: Context.empty(),
      scope,
    });
    // Held by the dead process until its claim runs out.
    expect(await Effect.runPromise(scheduler.drain)).toBe(0);
    await waitFor(
      async () => (await Effect.runPromise(scheduler.drain)) === 1,
      6000,
    );
    expect(attempts).toEqual([2]);
    const [state] = await Effect.runPromise(scheduler.list);
    expect(state!.runs.map((run) => [run.outcome, run.attempt])).toEqual([
      ["succeeded", 2],
      ["failed", 1],
    ]);
    expect(state!.lastSuccessAt).not.toBeNull();
  });
});
