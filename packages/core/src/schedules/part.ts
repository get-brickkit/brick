// The scheduler, as a part of the app.
import { Effect, type Scope } from "effect";
import type { AnyDatabaseHandle } from "../db";
import { DuplicateNameError } from "../errors";
import type { AppPart } from "../part";
import { traceScheduleRun } from "../telemetry";
import type { Schedule } from "./schedule";
import type { Scheduler } from "../schedule-control";
import { makeScheduler } from "./scheduler";
import { isScheduleTable, type ScheduleTable } from "./table";

/** The one `scheduleTable()` of the app, and the database that holds it. */
function scheduleSourceOf(databases: readonly AnyDatabaseHandle[]) {
  const found = new Map<ScheduleTable, AnyDatabaseHandle>();
  for (const handle of databases) {
    const table = Object.values(handle.tables).find(isScheduleTable);
    if (table && !found.has(table)) found.set(table, handle);
  }
  if (found.size !== 1)
    throw new Error(
      found.size
        ? "Brick: schedules need exactly one scheduleTable(), but several databases hold one."
        : "Brick: schedules keep their state in a scheduleTable(), and no service database holds one. Add scheduleTable() to a database's tables.",
    );
  const [[table, handle]] = [...found];
  return { handle, table };
}

/** Runs the app's schedules: at least one. */
export const schedulerPart = (schedules: readonly Schedule[]): AppPart => ({
  bind: ({ databases }) => {
    const names = new Set<string>();
    for (const schedule of schedules) {
      if (names.has(schedule.name))
        throw new DuplicateNameError(`Duplicate schedule '${schedule.name}'`);
      names.add(schedule.name);
    }
    const source = scheduleSourceOf(databases);
    return {
      durable: schedules,
      definition: {
        schedules: schedules.map((schedule) => ({
          name: schedule.name,
          kind: schedule.workflow
            ? ("workflow" as const)
            : ("handler" as const),
          ...(schedule.cron
            ? { cron: schedule.cron.source, timeZone: schedule.timeZone }
            : { every: schedule.every }),
          enabled: schedule.enabled,
        })),
      },
      make: (context) =>
        Effect.gen(function* () {
          const db = yield* source.handle.Database;
          const shared: Omit<Parameters<typeof makeScheduler>[0], "scope"> = {
            db,
            table: source.table,
            schedules,
            // The run's table row keeps the message; the log keeps the whole cause, inside the run's span.
            runner: (schedule, run) =>
              context.run({
                declared: schedule,
                input: run,
                handle: Effect.suspend(() => schedule.run(run)),
                failed: `[Brick] Schedule '${schedule.name}' failed (attempt ${run.attempt})`,
                where: {
                  place: "schedule",
                  name: schedule.name,
                  attempt: run.attempt,
                },
                ...(typeof BRICK_WITHOUT_TELEMETRY === "undefined"
                  ? {
                      span: (ran: Effect.Effect<void, unknown>) =>
                        traceScheduleRun(run, ran),
                    }
                  : {}),
              }),
            options: context.options,
            unsynced: new Set(names),
            context: context.services,
          };
          const schedulerIn = (scope: Scope.Scope) =>
            makeScheduler({ ...shared, scope });
          const runnerOf = (scheduler: Scheduler) => ({
            start: scheduler.start,
            stop: scheduler.stop,
            drain: scheduler.drainRetries,
            nextAt: scheduler.nextRetryAt,
            fire: (name: string, at: Date) =>
              names.has(name) ? scheduler.fire(name, at) : undefined,
          });
          const made = schedulerIn(context.scope);
          const scheduler: Scheduler = {
            ...made,
            // As after a commit: a host that polls nothing has to be told.
            trigger: (name) =>
              Effect.tap(made.trigger(name), (set) =>
                set ? context.recorded : Effect.void,
              ),
          };
          return {
            scheduler,
            own: runnerOf(scheduler),
            forEvent: (scope) => runnerOf(schedulerIn(scope)),
          };
        }),
    };
  },
});
