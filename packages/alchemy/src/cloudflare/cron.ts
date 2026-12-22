import type { Schedule } from "@brickkit/core";
import { nextCron } from "@brickkit/core/host";

/** A Cron Trigger, which Cloudflare fires in UTC, and the schedules it fires for. */
export interface CronTrigger {
  readonly expression: string;
  readonly schedules: readonly Schedule[];
}

const MINUTE = 60_000;
const DAY_MINUTES = 1440;
const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

const refuse = (schedule: Schedule, why: string): never => {
  throw new Error(
    `Brick: the schedule '${schedule.name}' cannot be a Cloudflare Cron Trigger: ${why}`,
  );
};

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

/** `values` as a cron field: `*`, `*` with a step, or a list. */
function field(
  values: Iterable<number>,
  from: number,
  to: number,
  name: (value: number) => string = String,
): string {
  const all = range(from, to);
  const sorted = [...new Set(values)].sort((a, b) => a - b);
  if (sorted.length === all.length) return "*";
  if (from === 0 && sorted.length > 1 && sorted[0] === 0) {
    const step = sorted[1]!;
    const stepped = all.filter((value) => value % step === 0);
    if (stepped.length === sorted.length && all.length % step === 0)
      if (stepped.every((value, index) => value === sorted[index]))
        return `*/${step}`;
  }
  return sorted.map(name).join(",");
}

const offsetFormats = new Map<string, Intl.DateTimeFormat>();
/** The offset of `timeZone` from UTC at `at`, in minutes. */
function offsetAt(timeZone: string, at: number): number {
  let format = offsetFormats.get(timeZone);
  if (!format)
    offsetFormats.set(
      timeZone,
      (format = new Intl.DateTimeFormat("en-US", {
        timeZone,
        timeZoneName: "longOffset",
      })),
    );
  const name = format
    .formatToParts(at)
    .find(({ type }) => type === "timeZoneName")!.value;
  const [, sign, hours, minutes] = /GMT(?:([+-])(\d\d):(\d\d))?/.exec(name)!;
  if (!sign) return 0;
  return (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
}

/**
 * Every offset that `timeZone` has in these years, a week apart. The years are
 * fixed, so the deploy and the Worker come to the same expressions.
 * shortcut: a zone whose offset changes by a law made since the deploy needs a new one.
 */
function offsetsOf(timeZone: string): Set<number> {
  const offsets = new Set<number>();
  const until = Date.UTC(2037, 0, 1);
  for (
    let at = Date.UTC(2026, 0, 1);
    at < until;
    at += 7 * DAY_MINUTES * MINUTE
  )
    offsets.add(offsetAt(timeZone, at));
  return offsets;
}

/** An interval as cron fields. It counts from the clock's whole hours and days, not from the last run. */
function ofInterval(schedule: Schedule): string {
  const minutes = schedule.every! / MINUTE;
  if (minutes < 1)
    return refuse(
      schedule,
      "it runs more than once a minute, and Cloudflare fires at most once a minute. Give it an interval of a minute or more.",
    );
  if (Number.isInteger(minutes)) {
    const every = (count: number, step: number) =>
      field(
        range(0, count - 1).filter((value) => value % step === 0),
        0,
        count - 1,
      );
    if (60 % minutes === 0) return `${every(60, minutes)} * * * *`;
    if (DAY_MINUTES % minutes === 0 && minutes % 60 === 0)
      return `0 ${every(24, minutes / 60)} * * *`;
  }
  return refuse(
    schedule,
    `its interval of ${minutes} minutes does not divide an hour or a day evenly. Use one that does, such as 5m, 15m, 1h or 6h, or a cron expression.`,
  );
}

/**
 * A cron schedule as one expression in UTC that covers all of its due times. It
 * may fire at others too: in a time zone with daylight saving both offsets are
 * in it, and a day field that moves over midnight, or that Cloudflare combines
 * in another way, is written wider. `isDue` tells them apart at each fire.
 */
function ofCron(schedule: Schedule): string {
  const cron = schedule.cron!;
  if (cron.seconds.size !== 1 || !cron.seconds.has(0))
    return refuse(
      schedule,
      `'${cron.source}' has a seconds field, and Cloudflare fires on whole minutes. Remove it, or make it 0.`,
    );
  const minutes = new Set<number>();
  const hours = new Set<number>();
  /** By how many days the date in UTC differs from the local one: -1, 0 or 1. */
  const shifts = new Set<number>();
  for (const offset of offsetsOf(schedule.timeZone ?? "UTC"))
    for (const hour of cron.hours)
      for (const minute of cron.minutes) {
        const local = hour * 60 + minute - offset;
        const utc = (local + DAY_MINUTES) % DAY_MINUTES;
        minutes.add(utc % 60);
        hours.add(Math.floor(utc / 60));
        shifts.add(Math.floor(local / DAY_MINUTES));
      }
  const anyDay = cron.days.size === 31;
  const anyWeekday = cron.weekdays.size === 7;
  const days = new Set<number>();
  const months = new Set<number>();
  const weekdays = new Set<number>();
  for (const shift of shifts) {
    for (const weekday of cron.weekdays)
      weekdays.add((weekday + shift + 7) % 7);
    for (const day of cron.days) {
      if (day + shift >= 1 && day + shift <= 31) days.add(day + shift);
      // The day before the 1st is the last of a month, and the day after the last is the 1st.
      if (day + shift < 1) for (const last of [28, 29, 30, 31]) days.add(last);
      if (shift === 1 && day >= 28) days.add(1);
    }
    for (const month of cron.months) {
      months.add(month);
      months.add(((month - 1 + shift + 12) % 12) + 1);
    }
  }
  // Only one day field is ever written: whether two mean "either" or "both" differs between crons.
  const byWeekday = !anyWeekday && !cron.eitherDay;
  const byDay = !anyDay && !cron.eitherDay && !byWeekday;
  return [
    field(minutes, 0, 59),
    field(hours, 0, 23),
    byDay ? field(days, 1, 31) : "*",
    field(months, 1, 12),
    byWeekday ? field(weekdays, 0, 6, (day) => WEEKDAYS[day]!) : "*",
  ].join(" ");
}

/** The due time a Cron Trigger stands for: it fires on whole minutes. */
export const slotOf = (scheduledTime: number) =>
  new Date(Math.floor(scheduledTime / MINUTE) * MINUTE);

/** Longer than any clock change skips. */
const CLOCK_CHANGE = 3 * 60 * MINUTE;

/** Whether `at`, a time its trigger fired for, is a due time of the schedule. Brick's own cron decides. */
export function isDue(schedule: Schedule, at: Date): boolean {
  const { cron, timeZone = "UTC" } = schedule;
  if (!cron) return true;
  const time = at.getTime();
  const nextAfter = (from: number) =>
    nextCron(cron, new Date(from), timeZone)?.getTime() ?? Infinity;
  if (nextAfter(time - 1000) === time) return true;
  // A local time that the clocks skip runs after the change, and is only found from before it.
  let from = time - CLOCK_CHANGE;
  if (offsetAt(timeZone, from) === offsetAt(timeZone, time)) return false;
  while (from < time) from = nextAfter(from);
  return from === time;
}

/**
 * The Cron Triggers of an app: one expression per enabled schedule, and one
 * trigger for the schedules that share an expression.
 *
 * @throws When a schedule cannot be written as one. The error names it.
 */
export function cronTriggers(schedules: readonly Schedule[]): CronTrigger[] {
  const byExpression = new Map<string, Schedule[]>();
  for (const schedule of schedules) {
    if (!schedule.enabled) continue;
    const expression = schedule.cron ? ofCron(schedule) : ofInterval(schedule);
    byExpression.set(expression, [
      ...(byExpression.get(expression) ?? []),
      schedule,
    ]);
  }
  return [...byExpression].map(([expression, schedules]) => ({
    expression,
    schedules,
  }));
}
