import type { Effect } from "effect";
import { handler, type AnyHandled } from "../handler";
import {
  checkTimeZone,
  nextCron,
  parseCron,
  parseDuration,
  type CronExpression,
} from "./cron";

/** What a workflow schedule's `run` receives: the run, without `attempt` (a run starts one workflow however often it is tried). */
export type WorkflowScheduleRun = Omit<ScheduleRun, "attempt">;

/** What a schedule's `run` receives: which run this is. */
export interface ScheduleRun {
  /** The schedule's name. */
  schedule: string;
  /**
   * When this run was due, as an ISO timestamp: the cron time, the end of the
   * interval, or the moment someone triggered it. Retries of a failed run keep it.
   */
  slot: string;
  /** `manual` when started with `schedules.trigger(name)`. */
  trigger: "schedule" | "manual";
  /** 1 on the first try, 2 on the first retry, and so on. */
  attempt: number;
  /** `<schedule>:<slot>`: the same on every retry, for idempotency keys. */
  runKey: string;
}

type When =
  | {
      /**
       * A cron expression: `"0 2 * * *"` is 02:00 every day. Five fields, or six
       * with seconds first; `@daily` and the other macros work too.
       */
      cron: string;
      /** The IANA time zone `cron` is read in, such as `"Europe/Berlin"`. Default `"UTC"`. */
      timeZone?: string;
      every?: never;
    }
  | {
      /**
       * Run again this long after the last run finished, once it succeeded or
       * ran out of tries: `"6h"`,
       * `"15m"`, `"1h30m"`, or milliseconds. The first run is due as soon as a
       * process starts the schedules.
       */
      every: string | number;
      cron?: never;
      timeZone?: never;
    };

/** What `defineSchedule` takes. `TExtra` is what `run` receives beside the run, `TRun` what it returns, and the checks what else its type must be. */
export type ScheduleConfig<
  TExtra = unknown,
  TRun = AnyHandled<void>,
  TCheck = unknown,
  TWorkflowCheck = unknown,
> = When & {
  /** Unique among the app's schedules, and the key its state is stored under: renaming it starts it afresh. */
  name: string;
  /**
   * A due time that passed while no process ran the schedules (or one more
   * than a minute late): `"once"` (the default) runs it once, however many
   * were missed; `"skip"` skips it and waits for the next.
   */
  catchUp?: "once" | "skip";
  /** Tries per due time, the first included. Default 3. */
  maxAttempts?: number;
  /** The wait before the first retry, doubling on each retry after it; 0 retries at once. Default `"1m"`. */
  backoff?: string | number;
  /** A random delay of up to this much, added to every due time, so many processes or apps do not all start at once. */
  jitter?: string | number;
  /** `false` keeps the schedule from running on its own; `trigger` still runs it. Default `true`. */
  enabled?: boolean;
} & (
    | {
        /**
         * Runs in the process that claims the due time, with the services of the
         * app's layer. Failing retries it. An Effect, or a generator that yields them.
         */
        run: ((run: ScheduleRun & TExtra) => TRun) & TCheck;
        workflow?: false;
      }
    | {
        /**
         * `run` is a durable workflow on the app's `WorkflowEngine`, started for
         * each due time and named after its run key, so a run that is tried again
         * starts no second workflow. The run counts as done once the workflow
         * started; the workflow retries its own steps, and a failure of `run` is
         * logged and does not retry the due time.
         */
        workflow: true;
        run: ((run: WorkflowScheduleRun & TExtra) => TRun) & TWorkflowCheck;
      }
  );

/** A schedule, made by `defineSchedule`. */
export interface Schedule {
  readonly name: string;
  readonly cron?: CronExpression;
  readonly timeZone?: string;
  /** The interval, in milliseconds. */
  readonly every?: number;
  readonly catchUp: "once" | "skip";
  readonly maxAttempts: number;
  readonly backoffMs: number;
  readonly jitterMs: number;
  readonly enabled: boolean;
  readonly run: (run: ScheduleRun) => Effect.Effect<void, unknown, any>;
  /** `run` is a durable workflow: see `ScheduleConfig`. */
  readonly workflow: boolean;
  /** What decides the due times, as stored with them: a change makes the next one be worked out again. */
  readonly spec: string;
}

/**
 * Define a schedule: an Effect that runs at set times, in one process among all
 * those that run the app. Pass it to `Brick.App({ events: { schedules } })`. A
 * schedule that belongs to a service is declared with `service.schedule`
 * instead, which needs no such list.
 *
 * It runs either on a `cron` expression, at fixed wall-clock times in a time
 * zone, or `every` so long, counted from the end of the last run (a run that
 * used up its tries counts too).
 * State lives in the app's `scheduleTable()`, so a due time runs once however
 * many processes there are, and a restart or deploy carries on where it
 * stopped. A due time counts as done only once its run succeeds: a run that
 * fails is retried with a growing delay, and one whose process died is taken
 * over by another process. A run is never started while the last one is still
 * running; due times that pass in the meantime are skipped.
 *
 * @param config - `name`, `cron` (and `timeZone`) or `every`, `run`, and
 * optionally `catchUp`, `maxAttempts`, `backoff`, `jitter` and `enabled`.
 * @returns The schedule.
 * @throws When the name is empty or contains `:`, the cron expression or time
 * zone is invalid, or the schedule has both or neither of `cron` and `every`.
 * @example
 * const backup = defineSchedule({
 *   name: "db-backup",
 *   cron: "0 *\/6 * * *",
 *   timeZone: "Europe/Berlin",
 *   run: () => Backups.use((backups) => backups.run()),
 * });
 *
 * export default Brick.App({ services, layer, events: { schedules: [backup] } });
 */
export function defineSchedule(config: ScheduleConfig): Schedule {
  const { name } = config;
  if (typeof name !== "string" || !name)
    throw new Error("A schedule needs a name");
  if (name.includes(":"))
    throw new Error(`Schedule name '${name}' must not contain ':'`);
  const fail = (message: string): never => {
    throw new Error(`Schedule '${name}': ${message}`);
  };
  const attempt = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (error) {
      return fail((error as Error).message);
    }
  };
  /** A duration that may also be 0: none. */
  const optionalDuration = (
    value: string | number | undefined,
    fallback: number,
  ) =>
    value === undefined
      ? fallback
      : attempt(() => parseDuration(value, { allowZero: true }));
  if ((config.cron === undefined) === (config.every === undefined))
    fail("give it a cron expression or an interval (every), not both");
  if (typeof config.run !== "function") fail("run must be a function");
  if (config.workflow !== undefined && typeof config.workflow !== "boolean")
    fail("workflow must be true or false");
  const maxAttempts = config.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1)
    fail("maxAttempts must be a positive integer");
  if (
    config.catchUp !== undefined &&
    !["once", "skip"].includes(config.catchUp)
  )
    fail('catchUp must be "once" or "skip"');
  let when: Pick<Schedule, "cron" | "timeZone" | "every" | "spec">;
  if (config.cron !== undefined) {
    const timeZone = config.timeZone ?? "UTC";
    const cron = attempt(() => parseCron(config.cron!));
    attempt(() => checkTimeZone(timeZone));
    if (!nextCron(cron, new Date(), timeZone))
      fail(`cron expression '${config.cron}' never fires`);
    when = { cron, timeZone, spec: `cron ${cron.source} ${timeZone}` };
  } else {
    const every = attempt(() => parseDuration(config.every!));
    when = { every, spec: `every ${every}` };
  }
  return Object.freeze({
    name,
    ...when,
    catchUp: config.catchUp ?? "once",
    maxAttempts,
    backoffMs: optionalDuration(config.backoff, 60_000),
    jitterMs: optionalDuration(config.jitter, 0),
    enabled: config.enabled ?? true,
    run: handler(`schedule ${name}.run`, config.run) as Schedule["run"],
    workflow: config.workflow === true,
  });
}

/**
 * The first due time of `schedule` after `after`, before jitter: the next
 * cron time, or `after` plus the interval. `undefined` when the cron
 * expression fires no more.
 */
export function nextDue(schedule: Schedule, after: Date): Date | undefined {
  return schedule.cron
    ? nextCron(schedule.cron, after, schedule.timeZone)
    : new Date(after.getTime() + schedule.every!);
}
