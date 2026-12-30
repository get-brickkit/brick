// What an app sees of its schedules. Core keeps these types: `app.events.schedules` has them.

import type { Effect } from "effect";

/** A parsed cron expression: the allowed values of each field. */
export interface CronExpression {
  readonly source: string;
  readonly seconds: ReadonlySet<number>;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  /** 0 is Sunday. */
  readonly weekdays: ReadonlySet<number>;
  /** Both day fields are restricted: a day matches when either does. */
  readonly eitherDay: boolean;
}

/** What core and a host read of a schedule that a package declared. */
export interface DeclaredSchedule {
  readonly name: string;
  /** The service that declared it. */
  readonly service?: string;
  readonly cron?: CronExpression;
  readonly timeZone?: string;
  /** The interval, in milliseconds. */
  readonly every?: number;
  readonly enabled: boolean;
  /** `run` is a durable workflow. */
  readonly workflow: boolean;
  readonly run: (run: any) => Effect.Effect<void, unknown, any>;
  /** The first due time after `after`, before jitter. `undefined` when there is none. */
  readonly next: (after: Date) => Date | undefined;
}

/** One finished run of a schedule, as the schedule table keeps it. */
export interface ScheduleRunRecord {
  /** The time the run was due, as an ISO timestamp. */
  slot: string;
  trigger: "schedule" | "manual";
  attempt: number;
  startedAt: string;
  finishedAt: string;
  /** `skipped`: a slot missed while no process ran, with `catchUp: "skip"`. */
  outcome: "succeeded" | "failed" | "skipped";
  error?: string;
}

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

/** What `app.events.schedules` offers: see and trigger the app's schedules. */
export interface ScheduleControl {
  /** Every schedule, with when it is next due and its last runs. */
  list(): Promise<ScheduleState[]>;
  /**
   * Run a schedule now, once, in whichever process runs the schedules. It
   * works with `enabled: false` too.
   *
   * @returns `false` when the schedule is running now, so nothing was started.
   * @throws When no schedule has that name.
   */
  trigger(name: string): Promise<boolean>;
  /** Run what is due now, and wait for it. For tests and workers driven by hand. @returns How many runs started. */
  drain(): Promise<number>;
}

/** The schedules inside the app, as Effects: what `app.events.schedules` runs. */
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
