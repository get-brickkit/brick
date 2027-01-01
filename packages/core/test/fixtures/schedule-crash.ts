// A process that claims a schedule's due time and hangs in its run, for the
// test to kill: `bun schedule-crash.ts <database url> <table name>`.
import { Context, Effect, Scope } from "effect";
import * as Brick from "../../src";
import { makeSchedule } from "../../src/schedules/schedule";
import { makeScheduler } from "../../src/schedules/scheduler";

const [url, name] = process.argv.slice(2) as [string, string];
const table = Brick.scheduleTable("postgres", { name });
const database = Brick.Database("main", {
  postgres: url,
  tables: { table },
  max: 2,
});
const schedule = makeSchedule({
  name: "job",
  every: "1h",
  run: () => Effect.void,
});

await Effect.runPromise(
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const scheduler = makeScheduler({
      db: yield* database.Database,
      table,
      schedules: [schedule],
      runner: () =>
        Effect.sync(() => console.log("running")).pipe(
          Effect.andThen(Effect.never),
        ),
      options: { timer: false, intervalMs: 1000, claimTimeoutMs: 2000 },
      context: Context.empty(),
      scope,
    });
    yield* scheduler.drain;
  }).pipe(Effect.provide(database.layer)),
);
