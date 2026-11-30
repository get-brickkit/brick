import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Effect, Fiber, Scope } from "effect";
import { defineDatabase, defineSchedule, scheduleTable } from "../src";
import { makeScheduler } from "../src/schedules/scheduler";
import { waitFor } from "./events-helpers";

// CI runs SQLite only: set TEST_DATABASE_URL to run these against a Postgres.
const url = process.env.TEST_DATABASE_URL;

afterEach(() => {
  setSystemTime();
});

describe.skipIf(!url)("schedules on Postgres", () => {
  it("reports a run by the database's clock, not the host's", async () => {
    const name = `schedules_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const table = scheduleTable("postgres", { name });
    const database = defineDatabase({
      postgres: url!,
      tables: { schedules: table },
    });
    const scope = Effect.runSync(Scope.make());
    const program = Effect.gen(function* () {
      const db: any = yield* database.Database;
      yield* db.execute(
        sql.raw(`create table "${name}" (
          name text primary key, spec text not null, slot timestamptz not null,
          next_at timestamptz not null, attempts integer not null default 0,
          "trigger" text not null, run_id text, started_at timestamptz,
          lease_until timestamptz, last_success_at timestamptz, runs jsonb not null
        )`),
      );
      let release!: () => void;
      let running = false;
      const scheduler = makeScheduler({
        db,
        table,
        schedules: [
          defineSchedule({ name: "job", every: "1h", run: () => Effect.void }),
        ],
        runner: () => {
          running = true;
          return Effect.promise(
            () => new Promise<void>((resolve) => (release = resolve)),
          );
        },
        options: { timer: false, intervalMs: 1000, claimTimeoutMs: 60_000 },
        scope,
      });
      const drained = yield* Effect.forkChild(scheduler.drain);
      yield* Effect.promise(() => waitFor(() => running));
      // A generator's finally does not run when an Effect in it fails; ensuring does.
      return yield* Effect.suspend(() => {
        // This host's clock runs two hours ahead of the database's.
        setSystemTime(new Date(Date.now() + 2 * 3_600_000));
        return scheduler.list;
      }).pipe(
        Effect.map(([state]) => state),
        Effect.ensuring(
          Effect.gen(function* () {
            setSystemTime();
            release();
            yield* Fiber.await(drained);
            yield* db.execute(sql.raw(`drop table "${name}"`));
          }).pipe(Effect.orDie),
        ),
      );
    }).pipe(Effect.provide(database.layer));
    const state = await Effect.runPromise(program as Effect.Effect<any>);
    expect(state.running).toBe(true);
  });
});
