import { and, asc, desc, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
import {
  Cause,
  type Context,
  Effect,
  Fiber,
  Result,
  Schedule,
  Semaphore,
  type Scope,
} from "effect";
import { nowDate } from "../clock";
import { asFailure } from "../errors";
import {
  deliveryOf,
  OUTBOX_STATUSES,
  outboxEngine,
  type OutboxRow,
  type OutboxStatus,
  type OutboxTable,
} from "./outbox";
import { runInTransaction } from "./transaction";
import { query } from "./query";
import { pollUnref } from "./unref";
import type { DispatchOptions, EventDelivery, EventListener } from "./types";

/** How many outbox rows are in each state. */
export type OutboxCounts = Record<OutboxStatus, number>;

/** A delivery parked as dead, as plain data. Pass `deliveryId` to `retryDead`. */
export interface DeadDelivery {
  deliveryId: string;
  eventId: string;
  name: string;
  listener: string;
  attempts: number;
  lastError: string | null;
  occurredAt: string;
  traceId: string | null;
}

/** What the dispatcher runs for a delivery: the listener, with the app's services already provided. */
export interface Deliverable {
  readonly maxAttempts?: number;
  readonly errors?: EventListener["errors"];
  readonly retry?: EventListener["retry"];
  readonly run: (delivery: EventDelivery) => Effect.Effect<void, unknown>;
}

export interface Dispatcher {
  /** Start looking for due deliveries on a timer. Does nothing if it already is, or `timer` is off. */
  readonly start: Effect.Effect<void>;
  /** Stop the timer and wait for the deliveries that are running to finish. */
  readonly stop: Effect.Effect<void>;
  /** Look for work soon, without waiting for the timer. Safe to call often. */
  readonly notify: Effect.Effect<void>;
  /** Deliver everything that is due now and wait for it. Deliveries that fail and are rescheduled are not waited for again. */
  readonly drain: Effect.Effect<number>;
  readonly counts: Effect.Effect<OutboxCounts>;
  /** Put parked deliveries back in line, with their attempts reset. */
  readonly retryDead: (deliveryId?: string) => Effect.Effect<number>;
  /** The newest `limit` dead deliveries, newest first. */
  readonly listDead: (limit: number) => Effect.Effect<DeadDelivery[]>;
}

const PURGE_INTERVAL_MS = 60_000;

export function resolveDispatchOptions(
  options: DispatchOptions,
): Required<DispatchOptions> {
  return {
    timer: options.timer ?? true,
    intervalMs: options.intervalMs ?? 1_000,
    batchSize: options.batchSize ?? 50,
    maxAttempts: options.maxAttempts ?? 8,
    claimTimeoutMs: options.claimTimeoutMs ?? 60_000,
    maxBackoffMs: options.maxBackoffMs ?? 300_000,
    retainDeliveredMs: options.retainDeliveredMs ?? 86_400_000,
  };
}

export function backoffMs(attempt: number, maxBackoffMs: number): number {
  return Math.min(1_000 * 2 ** Math.max(0, attempt - 1), maxBackoffMs);
}

/** Listeners whose `retry` threw, logged once each. */
const brokenRetry = new WeakSet<Deliverable>();

/** Asks the listener's `retry` what to do with a failure. A `retry` that throws counts as "retry", and is logged once. */
function decideRetry(
  name: string,
  listener: Deliverable,
  error: unknown,
): "retry" | "dead" {
  if (!listener.retry) return "retry";
  const declared = asFailure(error);
  try {
    return listener.retry(
      declared && listener.errors?.some((cls) => declared instanceof cls)
        ? declared
        : {
            _tag: "UnknownFailure",
            message: error instanceof Error ? error.message : String(error),
            cause: error,
          },
    );
  } catch (thrown) {
    if (!brokenRetry.has(listener)) {
      brokenRetry.add(listener);
      console.error(
        `[Brick events] Listener '${name}': its retry() threw, so the failure is retried. Later throws are not logged.`,
        thrown,
      );
    }
    return "retry";
  }
}

const logError = (error: unknown) =>
  Effect.sync(() => console.error("[Brick events]", error));

/** A write whose failure is logged, not raised. */
const logged = (write: Effect.Effect<unknown, unknown>) =>
  write.pipe(
    Effect.asVoid,
    Effect.catch(logError),
    Effect.catchDefect(logError),
  );

/**
 * Delivers the events recorded in one outbox table to the app's listeners.
 *
 * It claims a batch of due rows, runs each listener, and marks the row delivered.
 * A listener that fails is retried later with a growing delay, and parked as
 * dead after its attempts run out. Several dispatchers can share a table: on
 * Postgres they claim with `FOR UPDATE SKIP LOCKED`, and a claim that is not
 * finished within `claimTimeoutMs` (the process died) is taken by another.
 * Delivery is at least once, so a listener should tolerate running twice for the
 * same `deliveryId`.
 *
 * The timer and the deliveries are fibers of `scope`, so closing it stops them.
 * They run on `context`, the app's, never on that of the request whose commit
 * woke the dispatcher: a listener gets no `CurrentCall` or dashboard identity.
 */
export function makeDispatcher(config: {
  db: any;
  table: OutboxTable;
  listener: (name: string) => Deliverable | undefined;
  options: DispatchOptions;
  context: Context.Context<never>;
  scope: Scope.Scope;
}): Dispatcher {
  const { db, listener: listenerOf, scope } = config;
  const fork = <A>(effect: Effect.Effect<A>) =>
    Effect.forkIn(Effect.setContext(effect, config.context), scope);
  const table = config.table as any;
  const postgres = outboxEngine(config.table) === "postgres";
  const options = resolveDispatchOptions(config.options);
  const inFlight = new Set<Fiber.Fiber<void>>();
  const turn = Semaphore.makeUnsafe(1);
  let worker: Fiber.Fiber<number> | undefined;
  let lastPurge = 0;

  const claim = (limit: number) =>
    Effect.flatMap(nowDate, (now) => claimAt(limit, now));

  const claimAt = (limit: number, now: Date) => {
    const stale = new Date(now.getTime() - options.claimTimeoutMs);
    const due = or(
      and(eq(table.status, "pending"), lte(table.availableAt, now)),
      and(eq(table.status, "claimed"), lt(table.claimedAt, stale)),
    );
    return runInTransaction(db, (tx) =>
      Effect.gen(function* () {
        let select = tx
          .select()
          .from(table)
          .where(due)
          .orderBy(asc(table.seq))
          .limit(limit);
        if (postgres) select = select.for("update", { skipLocked: true });
        const picked = yield* query<OutboxRow[]>(select);
        if (!picked.length) return [] as OutboxRow[];
        yield* query(
          tx
            .update(table)
            .set({
              status: "claimed",
              claimedAt: now,
              attempts: sql`${table.attempts} + 1`,
            })
            .where(
              inArray(
                table.seq,
                picked.map((row) => row.seq),
              ),
            ),
        );
        return picked.map((row) => ({
          ...row,
          status: "claimed" as const,
          claimedAt: now,
          attempts: row.attempts + 1,
        }));
      }),
    ) as Effect.Effect<OutboxRow[]>;
  };

  const purgeDelivered = Effect.flatMap(nowDate, (date) => {
    const now = date.getTime();
    if (options.retainDeliveredMs === 0 || now - lastPurge < PURGE_INTERVAL_MS)
      return Effect.void;
    lastPurge = now;
    return db
      .delete(table)
      .where(
        and(
          eq(table.status, "delivered"),
          lt(table.deliveredAt, new Date(now - options.retainDeliveredMs)),
        ),
      ) as Effect.Effect<unknown>;
  });

  /** Still the claim this delivery made: a late outcome must not overwrite the claim that took the row over. */
  const held = (row: OutboxRow) =>
    and(
      eq(table.seq, row.seq),
      eq(table.status, "claimed"),
      eq(table.claimedAt, row.claimedAt),
    );

  const park = (row: OutboxRow, message: string) =>
    logged(
      db
        .update(table)
        .set({ status: "dead", lastError: message, claimedAt: null })
        .where(held(row)),
    );

  const markDelivered = (row: OutboxRow) =>
    Effect.flatMap(nowDate, (now) =>
      logged(
        options.retainDeliveredMs === 0
          ? db.delete(table).where(held(row))
          : db
              .update(table)
              .set({
                status: "delivered",
                deliveredAt: now,
                lastError: null,
              })
              .where(held(row)),
      ),
    );

  const fail = (
    row: OutboxRow,
    error: unknown,
    maxAttempts: number,
    decision: "retry" | "dead",
  ) => {
    const message = error instanceof Error ? error.message : String(error);
    if (decision === "dead" || row.attempts >= maxAttempts)
      return park(row, message);
    return Effect.flatMap(nowDate, (now) =>
      logged(
        db
          .update(table)
          .set({
            status: "pending",
            lastError: message,
            claimedAt: null,
            availableAt: new Date(
              now.getTime() + backoffMs(row.attempts, options.maxBackoffMs),
            ),
          })
          .where(held(row)),
      ),
    );
  };

  const deliver = (row: OutboxRow): Effect.Effect<void> => {
    const listener = listenerOf(row.listener);
    if (!listener)
      return park(row, `No listener named '${row.listener}' is registered`);
    return Effect.suspend(() => listener.run(deliveryOf(row))).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) => {
          if (Cause.hasInterruptsOnly(cause))
            return Effect.failCause(cause as Cause.Cause<never>);
          const found = Cause.findError(cause);
          const error = Result.isSuccess(found)
            ? found.success
            : Cause.squash(cause);
          return fail(
            row,
            error,
            listener.maxAttempts ?? options.maxAttempts,
            decideRetry(row.listener, listener, error),
          );
        },
        onSuccess: () => markDelivered(row),
      }),
    );
  };

  const claimAndRun = Effect.gen(function* () {
    const room = options.batchSize - inFlight.size;
    if (room <= 0) return 0;
    const rows = yield* claim(room);
    for (const row of rows) {
      const fiber = yield* fork(Effect.interruptible(deliver(row)));
      inFlight.add(fiber);
      fiber.addObserver(() => inFlight.delete(fiber));
    }
    // The deliveries are started: a failed purge must not hide them from `drain`.
    yield* logged(purgeDelivered);
    return rows.length;
  }).pipe(
    Effect.catch((error) => Effect.as(logError(error), 0)),
    Effect.catchDefect((error) => Effect.as(logError(error), 0)),
  );

  // Uninterruptible: stopping must not abandon rows that are claimed but not yet started.
  const tickWhen = (allowed: () => boolean): Effect.Effect<number> =>
    turn.withPermits(1)(
      Effect.uninterruptible(
        Effect.suspend(() => (allowed() ? claimAndRun : Effect.succeed(0))),
      ),
    );
  const tick = tickWhen(() => true);
  // For the ticks that `notify` and `retryDead` fork: one that waited for its
  // turn behind a `stop` finds the dispatcher stopped, and claims nothing.
  const backgroundTick = tickWhen(() => worker !== undefined);
  const settled = Effect.suspend(() => Fiber.awaitAll([...inFlight]));

  return {
    start: Effect.suspend(() => {
      if (worker || !options.timer) return Effect.void;
      return fork(pollUnref(tick, Schedule.fixed(options.intervalMs))).pipe(
        Effect.map((fiber) => {
          worker = fiber;
        }),
      );
    }),
    stop: Effect.gen(function* () {
      const stopped = worker;
      worker = undefined;
      if (stopped) yield* Fiber.interrupt(stopped);
      yield* turn.withPermits(1)(Effect.void);
      yield* settled;
    }),
    notify: Effect.suspend(() =>
      worker ? Effect.asVoid(fork(backgroundTick)) : Effect.void,
    ),
    drain: Effect.gen(function* () {
      let total = 0;
      for (;;) {
        const started = yield* tick;
        yield* settled;
        if (started === 0) return total;
        total += started;
      }
    }),
    counts: Effect.gen(function* () {
      const rows = yield* query<{ status: OutboxStatus; count: number }[]>(
        db
          .select({ status: table.status, count: sql<number>`count(*)` })
          .from(table)
          .groupBy(table.status),
      );
      const counts = Object.fromEntries(
        OUTBOX_STATUSES.map((status) => [status, 0]),
      ) as OutboxCounts;
      for (const row of rows) counts[row.status] = Number(row.count);
      return counts;
    }).pipe(Effect.orDie),
    listDead: (limit) =>
      Effect.map(
        query<OutboxRow[]>(
          db
            .select()
            .from(table)
            .where(eq(table.status, "dead"))
            .orderBy(desc(table.seq))
            .limit(limit),
        ),
        (rows) =>
          rows.map((row) => ({
            deliveryId: row.id,
            eventId: row.eventId,
            name: row.name,
            listener: row.listener,
            attempts: row.attempts,
            lastError: row.lastError,
            occurredAt: row.occurredAt.toISOString(),
            traceId: row.traceId,
          })),
      ).pipe(Effect.orDie),
    retryDead: (deliveryId) =>
      Effect.gen(function* () {
        const rows = yield* query<{ id: string }[]>(
          db
            .update(table)
            .set({ status: "pending", attempts: 0, availableAt: new Date() })
            .where(
              deliveryId
                ? and(eq(table.status, "dead"), eq(table.id, deliveryId))
                : eq(table.status, "dead"),
            )
            .returning({ id: table.id }),
        );
        if (rows.length && worker) yield* fork(backgroundTick);
        return rows.length;
      }).pipe(Effect.orDie),
  };
}
