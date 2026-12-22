import {
  and,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import {
  Cause,
  type Context,
  Effect,
  Fiber,
  Result,
  Schedule as Every,
  Semaphore,
  type Scope,
} from "effect";
import { nowDate } from "../clock";
import { earliest } from "../events/dispatcher";
import { executionContext } from "../events/execution";
import { query } from "../events/query";
import { pollUnref, unref } from "../events/unref";
import {
  nextDue,
  timetableOf,
  type Schedule,
  type ScheduleRun,
} from "./schedule";
import {
  scheduleEngine,
  type ScheduleRow,
  type ScheduleRunRecord,
  type ScheduleTable,
} from "./table";

/** A due time this late, on its first try, counts as missed for `catchUp: "skip"`, and one that another version of the app set is this version's to take. */
const MISSED_AFTER_MS = 60_000;
/** Runs kept per schedule. */
const KEEP_RUNS = 20;
const ABANDONED = "The process running it stopped before it finished";

/** A schedule as `schedules.list()` reports it. */
export interface ScheduleState {
  name: string;
  kind: "handler" | "workflow";
  cron?: string;
  timeZone?: string;
  /** The interval, in milliseconds. */
  every?: number;
  enabled: boolean;
  /** When it is next due (a retry included), as an ISO timestamp; `null` before a process first started the schedules. */
  nextRunAt: string | null;
  /** Whether a process is running it now. */
  running: boolean;
  /** Tries of the current due time so far. */
  attempts: number;
  lastSuccessAt: string | null;
  /** The last runs, newest first. */
  runs: ScheduleRunRecord[];
}

export interface SchedulerOptions {
  /** Look for due schedules on a timer. */
  timer: boolean;
  intervalMs: number;
  /** How long a run may go without a heartbeat before another process takes it over. */
  claimTimeoutMs: number;
}

/** What `app.events.schedules` offers: see and trigger the app's schedules. */
export interface Scheduler {
  readonly start: Effect.Effect<void>;
  /** Stop the timer and wait for the runs in progress. */
  readonly stop: Effect.Effect<void>;
  /** Every schedule, with when it is next due and its last runs. */
  readonly list: Effect.Effect<ScheduleState[]>;
  /**
   * Make a schedule due now, as a manual run. Whichever process runs the
   * schedules picks it up; this one at once if it does. Works with
   * `enabled: false` too.
   *
   * @returns `false` when the schedule is running now, so nothing was started.
   * @throws (as a defect) When no schedule has that name.
   */
  readonly trigger: (name: string) => Effect.Effect<boolean>;
  /**
   * Run what is due now and wait for it. Retries that are not due yet are not
   * waited for. For tests and for workers driven by hand.
   *
   * @returns How many runs it started.
   */
  readonly drain: Effect.Effect<number>;
  /**
   * `drain` without the due times that are new: only retries, runs whose process
   * died, and manual runs. For a host whose own cron starts each due time with `fire`.
   */
  readonly drainRetries: Effect.Effect<number>;
  /**
   * Run a schedule for the due time `at`, and wait for the run. A host calls it
   * when its cron fires, as many times as the cron does: one due time runs once.
   * A run that fails waits in the row for `drainRetries`.
   *
   * @returns `false` when nothing ran: that due time or a later one ran already or
   * waits for a retry, another run is live, or the schedule is not enabled.
   * @throws (as a defect) When no schedule has that name, or the database fails before the run starts.
   */
  readonly fire: (name: string, at: Date) => Effect.Effect<boolean>;
  /** When `drainRetries` next has something to run. In the past when that is now. */
  readonly nextRetryAt: Effect.Effect<Date | undefined>;
}

/** What the schedulers of one app in a process share. */
export interface SchedulerState {
  /** The schedules whose row may still hold a definition from before this process started. */
  readonly unsynced: Set<string>;
}

const logError = (error: unknown) =>
  Effect.sync(() => console.error("[Brick schedules]", error));

/**
 * Runs an app's schedules from one schedule table, shared by every process
 * that runs the app.
 *
 * Each schedule has one row. A process claims a due row with a conditional
 * update (due, and not held by a live claim), so one process wins each due
 * time, on Postgres and SQLite alike. While it runs, the process renews its
 * claim; a process that dies stops renewing, and after `claimTimeoutMs`
 * another process takes the due time over. On Postgres claims are timed by
 * the database's clock, so hosts whose clocks disagree still agree on them. Only success (or giving up after
 * `maxAttempts`) moves the row to the next due time.
 *
 * The timer and the runs are fibers of `scope`, so closing it stops them.
 */
export function makeScheduler(config: {
  db: any;
  table: ScheduleTable;
  schedules: readonly Schedule[];
  runner: (
    schedule: Schedule,
    run: ScheduleRun,
  ) => Effect.Effect<void, unknown>;
  options: SchedulerOptions;
  state?: SchedulerState;
  /** The app's context, which the timer and the runs fork on, never a request's. */
  context: Context.Context<never>;
  scope: Scope.Scope;
}): Scheduler {
  const { db, runner, options, scope } = config;
  const fork = <A>(effect: Effect.Effect<A>) =>
    Effect.forkIn(Effect.setContext(effect, config.context), scope);
  /** `fork` for a run, which also sees the services of the platform event that drains. */
  const forkRun = <A>(effect: Effect.Effect<A>) =>
    Effect.flatMap(executionContext(config.context), (context) =>
      Effect.forkIn(Effect.setContext(effect, context), scope),
    );
  const table = config.table as any;
  const postgres = scheduleEngine(config.table) === "postgres";
  const byName = new Map(config.schedules.map((s) => [s.name, s]));
  const inFlight = new Map<string, Fiber.Fiber<void>>();
  const gate = Semaphore.makeUnsafe(1);
  let worker: Fiber.Fiber<unknown> | undefined;
  const { unsynced } = config.state ?? { unsynced: new Set(byName.keys()) };

  /** Not held by a live claim. */
  const free = (now: Date) =>
    or(isNull(table.runId), lt(table.leaseUntil, clock(now)));
  /** Still held by the claim `runId`, or by none when it is null. */
  const unchanged = (runId: string | null) =>
    runId ? eq(table.runId, runId) : isNull(table.runId);
  /** Now, for claims: the database's clock on Postgres, this host's on SQLite (one host). */
  const clock = (now: Date) => (postgres ? sql`now()` : now);
  /** When a claim made or renewed now runs out. */
  const leaseFrom = (now: Date) =>
    postgres
      ? sql`now() + make_interval(secs => ${options.claimTimeoutMs / 1000})`
      : new Date(now.getTime() + options.claimTimeoutMs);

  const jittered = (schedule: Schedule, slot: Date): Date =>
    schedule.jitterMs
      ? new Date(slot.getTime() + Math.floor(Math.random() * schedule.jitterMs))
      : slot;

  /** A row due at the schedule's first time from now: an interval at once, a cron schedule at its next time. */
  const fresh = (schedule: Schedule, now: Date) => {
    const slot = schedule.cron ? nextDue(schedule, now) : now;
    return (
      slot && {
        spec: schedule.spec,
        slot,
        nextAt: jittered(schedule, slot),
        attempts: 0,
        trigger: "schedule" as const,
      }
    );
  };

  const record = (
    row: ScheduleRow,
    startedAt: Date,
    finishedAt: Date,
    outcome: ScheduleRunRecord["outcome"],
    error?: string,
  ): ScheduleRunRecord => ({
    slot: row.slot.toISOString(),
    trigger: row.trigger,
    attempt: row.attempts,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    outcome,
    ...(error !== undefined ? { error } : {}),
  });

  /**
   * Set a schedule's row afresh, unless a live claim holds it, or a manual run
   * waits in it and `values` is not one. A claim whose process died is recorded
   * first, as a failed run of its own due time.
   *
   * @returns Whether the row was set.
   */
  const reset = (name: string, now: Date, values: Partial<ScheduleRow>) =>
    Effect.gen(function* () {
      const [row] = yield* query<ScheduleRow[]>(
        db.select().from(table).where(eq(table.name, name)),
      );
      if (!row) return false;
      const updated = yield* query<unknown[]>(
        db
          .update(table)
          .set({
            ...values,
            runId: null,
            startedAt: null,
            leaseUntil: null,
            // Only the holder of a claim writes the runs, and this one is dead.
            ...(row.runId
              ? {
                  runs: [
                    record(row, row.startedAt!, now, "failed", ABANDONED),
                    ...row.runs,
                  ].slice(0, KEEP_RUNS),
                }
              : {}),
          })
          // Unless its claim is live, or another process claimed it meanwhile.
          .where(
            and(
              eq(table.name, name),
              unchanged(row.runId),
              free(now),
              values.trigger === "manual"
                ? undefined
                : ne(table.trigger, "manual"),
            ),
          )
          .returning({ name: table.name }),
      );
      return updated.length > 0;
    });

  /**
   * Give each schedule its row, and work its next due time out again when what decides it changed (an edited cron expression).
   * Once per app, as soon as no run holds the row. Two at once do the same work twice, as two processes do, and need no
   * lock: a lock would resume one platform event's fiber in another's.
   */
  const sync = Effect.suspend(() => {
    if (!unsynced.size) return Effect.void;
    return Effect.gen(function* () {
      const now = yield* nowDate;
      for (const name of unsynced) {
        const schedule = byName.get(name)!;
        const row = fresh(schedule, now);
        if (!row) {
          unsynced.delete(name);
          continue;
        }
        yield* query(
          db
            .insert(table)
            .values({ name: schedule.name, runs: [], ...row })
            .onConflictDoNothing(),
        );
        const [found] = yield* query<Pick<ScheduleRow, "spec">[]>(
          db
            .select({ spec: table.spec })
            .from(table)
            .where(eq(table.name, schedule.name)),
        );
        if (
          found?.spec === schedule.spec ||
          (yield* reset(schedule.name, now, row))
        )
          unsynced.delete(name);
      }
    });
  });

  const release = (row: ScheduleRow, values: Partial<ScheduleRow>) =>
    Effect.gen(function* () {
      const updated = yield* query<unknown[]>(
        db
          .update(table)
          .set({
            ...values,
            runs: values.runs?.slice(0, KEEP_RUNS),
            runId: null,
            leaseUntil: null,
          })
          .where(and(eq(table.name, row.name), eq(table.runId, row.runId)))
          .returning({ name: table.name }),
      );
      if (!updated.length)
        console.warn(
          `[Brick schedules] Schedule '${row.name}': another process took the run over, so this outcome is not recorded.`,
        );
    });

  /**
   * Done with this due time: on to the next one. The row's `spec` decides it, not
   * `schedule`: a manual run may be in another version of the app than the one that sets the due times.
   */
  const advance = (
    schedule: Schedule,
    row: ScheduleRow,
    runs: ScheduleRunRecord[],
    now: Date,
    succeeded: boolean,
  ) => {
    // Due times that passed during the run are skipped: runs never overlap.
    const slot = nextDue(timetableOf(row.spec), now);
    return release(row, {
      ...(slot
        ? { slot, nextAt: jittered(schedule, slot) }
        : // A cron expression that fires no more: park it far ahead.
          { nextAt: new Date(8.64e15) }),
      attempts: 0,
      trigger: "schedule",
      runs,
      ...(succeeded ? { lastSuccessAt: now } : {}),
    });
  };

  /** After a failure: try the same due time again later, unless the tries ran out or the next due time comes first. */
  const retry = (
    schedule: Schedule,
    row: ScheduleRow,
    runs: ScheduleRunRecord[],
    now: Date,
  ) => {
    const retryAt = new Date(
      now.getTime() + schedule.backoffMs * 2 ** (row.attempts - 1),
    );
    const timetable = timetableOf(row.spec);
    const next = timetable.cron ? nextDue(timetable, now) : undefined;
    if (row.attempts >= schedule.maxAttempts || (next && next <= retryAt))
      return advance(schedule, row, runs, now, false);
    return release(row, { nextAt: retryAt, runs });
  };

  const renew = (row: ScheduleRow) =>
    Effect.gen(function* () {
      const now = yield* nowDate;
      const updated = yield* query<unknown[]>(
        db
          .update(table)
          .set({ leaseUntil: leaseFrom(now) })
          .where(and(eq(table.name, row.name), eq(table.runId, row.runId)))
          .returning({ name: table.name }),
      );
      if (!updated.length)
        console.warn(
          `[Brick schedules] Schedule '${row.name}' lost its claim while running; another process may run it too.`,
        );
    });

  const execute = (
    schedule: Schedule,
    row: ScheduleRow,
    /** When the last try started, when its process stopped before it finished. */
    abandonedAt: Date | undefined,
  ) =>
    Effect.gen(function* () {
      const runs = [...row.runs];
      const startedAt = row.startedAt!;
      const attemptNo = row.attempts;
      const began = yield* nowDate;
      if (abandonedAt)
        runs.unshift(
          record(
            { ...row, attempts: attemptNo - 1 },
            abandonedAt,
            began,
            "failed",
            ABANDONED,
          ),
        );
      if (
        attemptNo === 1 &&
        row.trigger === "schedule" &&
        // An overdue interval has no later time to wait for.
        schedule.cron &&
        schedule.catchUp === "skip" &&
        startedAt.getTime() - row.nextAt.getTime() > MISSED_AFTER_MS
      ) {
        runs.unshift(record(row, startedAt, began, "skipped"));
        return yield* advance(schedule, row, runs, began, false);
      }
      if (attemptNo > schedule.maxAttempts)
        return yield* advance(schedule, row, runs, began, false);
      const slot = row.slot.toISOString();
      const run = Effect.suspend(() =>
        runner(schedule, {
          schedule: schedule.name,
          slot,
          trigger: row.trigger,
          attempt: attemptNo,
          runKey: `${schedule.name}:${slot}`,
        }),
      );
      // Renews the claim while the run goes on; raceFirst stops it with the run.
      const heartbeat = renew(row).pipe(
        Effect.catch(logError),
        Effect.catchDefect(logError),
        Effect.schedule(
          Every.spaced(Math.max(10, Math.floor(options.claimTimeoutMs / 3))),
        ),
        unref,
      );
      yield* run.pipe(
        Effect.raceFirst(heartbeat),
        Effect.matchCauseEffect({
          onFailure: (cause) => {
            if (Cause.hasInterruptsOnly(cause))
              return Effect.failCause(cause as Cause.Cause<never>);
            const found = Cause.findError(cause);
            const error = Result.isSuccess(found)
              ? found.success
              : Cause.squash(cause);
            return Effect.flatMap(nowDate, (now) => {
              runs.unshift(
                record(
                  row,
                  startedAt,
                  now,
                  "failed",
                  error instanceof Error ? error.message : String(error),
                ),
              );
              return retry(schedule, row, runs, now);
            });
          },
          onSuccess: () =>
            Effect.flatMap(nowDate, (now) => {
              runs.unshift(record(row, startedAt, now, "succeeded"));
              return advance(schedule, row, runs, now, true);
            }),
        }),
      );
    });

  /** Runs a claimed row in a fiber of its own. */
  const launch = (
    schedule: Schedule,
    row: ScheduleRow,
    abandonedAt: Date | undefined,
  ) =>
    Effect.gen(function* () {
      const fiber = yield* forkRun(
        Effect.interruptible(
          execute(schedule, row, abandonedAt).pipe(
            Effect.catch(logError),
            Effect.catchDefect(logError),
            Effect.ensuring(Effect.sync(() => inFlight.delete(schedule.name))),
          ),
        ),
      );
      inFlight.set(schedule.name, fiber);
      return fiber;
    });

  /** What is not a due time that is new: a try again, a run whose process died, or a manual run. */
  const isRetry = () => or(gt(table.attempts, 0), eq(table.trigger, "manual"));

  const claimAndRun = (retriesOnly: boolean) =>
    Effect.gen(function* () {
      yield* sync;
      const now = yield* nowDate;
      const due = yield* query<
        Pick<
          ScheduleRow,
          "name" | "spec" | "nextAt" | "trigger" | "runId" | "startedAt"
        >[]
      >(
        db
          .select({
            name: table.name,
            spec: table.spec,
            nextAt: table.nextAt,
            trigger: table.trigger,
            runId: table.runId,
            startedAt: table.startedAt,
          })
          .from(table)
          .where(
            and(
              inArray(table.name, [...byName.keys()]),
              lte(table.nextAt, now),
              free(now),
              retriesOnly ? isRetry() : undefined,
            ),
          ),
      );
      let started = 0;
      for (const candidate of due) {
        const schedule = byName.get(candidate.name)!;
        if (inFlight.has(schedule.name)) continue;
        if (!schedule.enabled && candidate.trigger !== "manual") continue;
        // Another version of the app set this due time (a rolling deploy) and
        // runs it. Both resetting it would undo each other, and nobody would run
        // it. Once it is overdue that version is gone, and this one decides. A
        // manual run is for any version.
        if (
          candidate.spec !== schedule.spec &&
          candidate.trigger !== "manual"
        ) {
          const row = fresh(schedule, now);
          if (
            row &&
            now.getTime() - candidate.nextAt.getTime() >= MISSED_AFTER_MS
          )
            yield* reset(schedule.name, now, row);
          continue;
        }
        const runId = crypto.randomUUID();
        const [row] = yield* query<ScheduleRow[]>(
          db
            .update(table)
            .set({
              runId,
              startedAt: now,
              leaseUntil: leaseFrom(now),
              // Counted at the claim, so a try whose process dies still counts.
              attempts: sql`${table.attempts} + 1`,
            })
            .where(
              and(
                eq(table.name, schedule.name),
                lte(table.nextAt, now),
                free(now),
                // As read: the abandoned try recorded below is that claim's.
                unchanged(candidate.runId),
              ),
            )
            .returning(),
        );
        if (!row) continue; // Another process won it, or changed it.
        started++;
        yield* launch(
          schedule,
          row,
          candidate.runId === null ? undefined : candidate.startedAt!,
        );
      }
      return started;
    }).pipe(
      Effect.catch((error) => Effect.as(logError(error), 0)),
      Effect.catchDefect((error) => Effect.as(logError(error), 0)),
    );

  // Not interruptible: a claim made must reach `inFlight`, or its run is lost until the claim times out.
  const tickOf = (retriesOnly: boolean): Effect.Effect<number> =>
    gate.withPermits(1)(Effect.uninterruptible(claimAndRun(retriesOnly)));
  const tick = tickOf(false);
  const settled = Effect.suspend(() => Fiber.awaitAll([...inFlight.values()]));
  const drainWith = (tick: Effect.Effect<number>) =>
    Effect.gen(function* () {
      let total = 0;
      for (;;) {
        const started = yield* tick;
        yield* settled;
        if (started === 0) return total;
        total += started;
      }
    });

  const claimAt = (schedule: Schedule, at: Date) =>
    Effect.gen(function* () {
      yield* sync;
      const now = yield* nowDate;
      const slot = at.toISOString();
      const [row] = yield* query<ScheduleRow[]>(
        db.select().from(table).where(eq(table.name, schedule.name)),
      );
      if (!row) return undefined;
      // Later ones count too: a fire that comes after a newer one is late, not due.
      const taken =
        (row.trigger === "schedule" && row.attempts > 0 && row.slot >= at) ||
        row.runs.some((run) => run.trigger === "schedule" && run.slot >= slot);
      if (taken) return undefined;
      const [claimed] = yield* query<ScheduleRow[]>(
        db
          .update(table)
          .set({
            spec: schedule.spec,
            slot: at,
            nextAt: at,
            trigger: "schedule",
            attempts: 1,
            runId: crypto.randomUUID(),
            startedAt: now,
            leaseUntil: leaseFrom(now),
            ...(row.runId
              ? {
                  runs: [
                    record(row, row.startedAt!, now, "failed", ABANDONED),
                    ...row.runs,
                  ].slice(0, KEEP_RUNS),
                }
              : {}),
          })
          .where(
            and(
              eq(table.name, schedule.name),
              free(now),
              unchanged(row.runId),
              // The same fire delivered twice may have run whole since the row was read.
              row.startedAt
                ? eq(table.startedAt, row.startedAt)
                : isNull(table.startedAt),
            ),
          )
          .returning(),
      );
      return claimed;
    });

  return {
    start: Effect.suspend(() => {
      if (worker || !options.timer) return Effect.void;
      return fork(pollUnref(tick, Every.spaced(options.intervalMs))).pipe(
        Effect.map((fiber) => {
          worker = fiber;
        }),
      );
    }),
    stop: Effect.gen(function* () {
      const stopped = worker;
      worker = undefined;
      if (stopped) yield* Fiber.interrupt(stopped);
      yield* gate.withPermits(1)(Effect.void);
      yield* settled;
    }),
    list: Effect.gen(function* () {
      const now = yield* nowDate;
      // A lease is timed by the database's clock on Postgres, so judge it there.
      const rows = yield* query<(ScheduleRow & { live?: boolean })[]>(
        postgres
          ? db
              .select({
                ...getTableColumns(table),
                live: sql<boolean>`coalesce(${table.leaseUntil} > now(), false)`,
              })
              .from(table)
          : db.select().from(table),
      );
      const stored = new Map(rows.map((row) => [row.name, row]));
      return [...byName.values()].map((schedule): ScheduleState => {
        const row = stored.get(schedule.name);
        return {
          name: schedule.name,
          kind: schedule.workflow ? "workflow" : "handler",
          ...(schedule.cron
            ? { cron: schedule.cron.source, timeZone: schedule.timeZone }
            : { every: schedule.every }),
          enabled: schedule.enabled,
          nextRunAt: row ? row.nextAt.toISOString() : null,
          running: Boolean(
            row?.runId &&
            (postgres ? row.live : row.leaseUntil && row.leaseUntil > now),
          ),
          attempts: row?.attempts ?? 0,
          lastSuccessAt: row?.lastSuccessAt?.toISOString() ?? null,
          runs: row?.runs ?? [],
        };
      });
    }).pipe(Effect.orDie),
    trigger: (name) =>
      Effect.gen(function* () {
        if (!byName.has(name))
          return yield* Effect.die(new Error(`No schedule named '${name}'`));
        yield* sync;
        const now = yield* nowDate;
        const set = yield* reset(name, now, {
          slot: now,
          nextAt: now,
          attempts: 0,
          trigger: "manual",
        });
        if (!set) return false;
        if (worker) yield* fork(tick);
        return true;
      }).pipe(Effect.catch((error) => Effect.die(error))),
    drain: drainWith(tick),
    drainRetries: drainWith(tickOf(true)),
    fire: (name, at) =>
      Effect.gen(function* () {
        const schedule = byName.get(name);
        if (!schedule)
          return yield* Effect.die(new Error(`No schedule named '${name}'`));
        if (!schedule.enabled) return false;
        // As in `tick`: a claim made must reach `inFlight`.
        const fiber = yield* gate.withPermits(1)(
          Effect.uninterruptible(
            Effect.flatMap(claimAt(schedule, at), (row) =>
              row ? launch(schedule, row, undefined) : Effect.undefined,
            ),
          ),
        );
        if (!fiber) return false;
        yield* Fiber.await(fiber);
        return true;
      }).pipe(Effect.catch((error) => Effect.die(error))),
    nextRetryAt: Effect.map(
      query<
        Pick<
          ScheduleRow,
          "name" | "trigger" | "runId" | "nextAt" | "leaseUntil"
        >[]
      >(
        db
          .select({
            name: table.name,
            trigger: table.trigger,
            runId: table.runId,
            nextAt: table.nextAt,
            leaseUntil: table.leaseUntil,
          })
          .from(table)
          .where(and(inArray(table.name, [...byName.keys()]), isRetry())),
      ),
      (rows) =>
        earliest(
          rows
            .filter(
              ({ name, trigger }) =>
                byName.get(name)!.enabled || trigger === "manual",
            )
            .map((row) => (row.runId ? row.leaseUntil : row.nextAt)),
        ),
    ).pipe(Effect.orDie),
  };
}
