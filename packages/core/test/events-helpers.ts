import { sql } from "drizzle-orm";
import { onTestFinished } from "bun:test";
import { Effect, ManagedRuntime } from "effect";

export const OUTBOX_DDL = sql`create table if not exists brick_outbox (
  seq integer primary key autoincrement,
  id text not null unique,
  event_id text not null,
  listener text not null,
  name text not null,
  payload text not null,
  trace_id text,
  source text,
  occurred_at integer not null,
  status text not null,
  attempts integer not null default 0,
  last_error text,
  available_at integer not null,
  claimed_at integer,
  delivered_at integer
)`;

export const SCHEDULES_DDL = sql`create table if not exists brick_schedules (
  name text primary key,
  spec text not null,
  slot integer not null,
  next_at integer not null,
  attempts integer not null default 0,
  "trigger" text not null,
  run_id text,
  started_at integer,
  lease_until integer,
  last_success_at integer,
  runs text not null
)`;

/**
 * Disposes `runtime` after the current test. Not with an `afterEach` in this
 * module: that only reaches the first file that loads it, and the runtimes of
 * the others would keep their connections until the end of the run.
 */
export function disposeAfter<T extends ManagedRuntime.ManagedRuntime<any, any>>(
  runtime: T,
): T {
  onTestFinished(() => runtime.dispose());
  return runtime;
}

export async function waitFor(
  check: () => boolean | Promise<boolean>,
  ms = 20_000,
): Promise<void> {
  // performance.now keeps moving while a test freezes Date with setSystemTime.
  const deadline = performance.now() + ms;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error("waitFor: timed out");
    await Bun.sleep(5);
  }
}

/** An Effect that calls `fn` when it runs. */
export const sync = (fn: () => unknown) => Effect.sync(() => void fn());
