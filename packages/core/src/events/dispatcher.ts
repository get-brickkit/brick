import { and, asc, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
import { Effect, Fiber, Schedule, Semaphore } from "effect";
import { unref } from "../effect";
import {
  deliveryOf,
  OUTBOX_STATUSES,
  outboxEngine,
  type OutboxRow,
  type OutboxStatus,
  type OutboxTable,
} from "./outbox";
import { runInTransaction } from "./transaction";
import type { Deliverable } from "./hub";
import { ActionExecutionError } from "../types";
import type { DispatchOptions } from "./types";

function resolveDispatchOptions(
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

/** How many outbox rows are in each state. */
export type OutboxCounts = Record<OutboxStatus, number>;

const PURGE_INTERVAL_MS = 60_000;

/** Runs a Promise, or thunk that may throw, keeping the thrown value as the Effect's error. */
const tryRun = <A>(run: () => PromiseLike<A> | A) =>
  Effect.tryPromise({ try: async () => run(), catch: (error) => error });

/** Listeners whose `retry` threw, logged once each. */
const brokenRetry = new WeakSet<Deliverable>();

/** Asks the listener's `retry` what to do with a failure. A `retry` that throws counts as "retry", and is logged once. */
function decideRetry(
  name: string,
  listener: Deliverable,
  error: unknown,
): "retry" | "dead" {
  if (!listener.retry) return "retry";
  try {
    return listener.retry(
      error instanceof ActionExecutionError && listener.errors?.[error.code]
        ? { code: error.code, message: error.message, details: error.details }
        : {
            code: "UNKNOWN",
            message: error instanceof Error ? error.message : String(error),
            cause: error,
          },
    );
  } catch (thrown) {
    if (!brokenRetry.has(listener)) {
      brokenRetry.add(listener);
      console.error(
        `[Brick-TS events] Listener '${name}': its retry() threw, so the failure is retried. Later throws are not logged.`,
        thrown,
      );
    }
    return "retry";
  }
}

export function backoffMs(attempt: number, maxBackoffMs: number): number {
  return Math.min(1_000 * 2 ** Math.max(0, attempt - 1), maxBackoffMs);
}

/**
 * Delivers the events recorded in one outbox table to the app's listeners.
 *
 * It claims a batch of due rows, runs each listener, and marks the row delivered.
 * A listener that throws is retried later with a growing delay, and parked as
 * dead after its attempts run out. Several dispatchers can share a table: on
 * Postgres they claim with `FOR UPDATE SKIP LOCKED`, and a claim that is not
 * finished within `claimTimeoutMs` (the process died) is taken by another.
 * Delivery is at least once, so a listener should tolerate running twice for the
 * same `deliveryId`.
 */
export class Dispatcher {
  private readonly engine: "sqlite" | "postgres";
  private readonly options: Required<DispatchOptions>;
  private readonly inFlight = new Set<Fiber.Fiber<void>>();
  private readonly turn = Semaphore.makeUnsafe(1);
  private worker?: Fiber.Fiber<number>;
  private lastPurge = 0;

  constructor(
    private readonly db: any,
    private readonly table: OutboxTable,
    private readonly listeners: (name: string) => Deliverable | undefined,
    options: DispatchOptions = {},
  ) {
    this.engine = outboxEngine(table);
    this.options = resolveDispatchOptions(options);
  }

  /** Start looking for due deliveries on a timer. Does nothing if it already is. */
  start(): void {
    if (this.worker || !this.options.timer) return;
    this.worker = Effect.runFork(
      this.tick().pipe(
        Effect.repeat(Schedule.fixed(this.options.intervalMs)),
        unref,
      ),
    );
  }

  /** Stop the timer and wait for the deliveries that are running to finish. */
  async stop(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    await Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        if (worker) yield* Fiber.interrupt(worker);
        yield* this.turn.withPermits(1)(Effect.void);
        yield* this.settled();
      }),
    );
  }

  /** Look for work soon, without waiting for the timer. Safe to call often. */
  notify(): void {
    if (!this.worker) return;
    setTimeout(
      () => void Effect.runPromise(this.backgroundTick()),
      0,
    ).unref?.();
  }

  /** Claim what is due and run it, once, after the ticks before it. @returns How many deliveries it started. */
  private tick(allowed: () => boolean = () => true): Effect.Effect<number> {
    // Uninterruptible: stopping must not abandon rows that are claimed but not yet started.
    return this.turn.withPermits(1)(
      Effect.uninterruptible(
        Effect.suspend(() =>
          allowed() ? this.claimAndRun() : Effect.succeed(0),
        ),
      ),
    );
  }

  /** For the ticks `notify` and `retryDead` fork: one that waited behind a `stop` finds the dispatcher stopped, and claims nothing. */
  private backgroundTick(): Effect.Effect<number> {
    return this.tick(() => this.worker !== undefined);
  }

  private settled(): Effect.Effect<unknown> {
    return Fiber.awaitAll([...this.inFlight]);
  }

  /**
   * Deliver everything that is due now and wait until those deliveries are done.
   * Deliveries that fail and are rescheduled are not waited for again.
   *
   * @returns How many deliveries it ran.
   */
  drain(): Promise<number> {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        let total = 0;
        for (;;) {
          const started = yield* this.tick();
          yield* this.settled();
          if (started === 0) return total;
          total += started;
        }
      }),
    );
  }

  async counts(): Promise<OutboxCounts> {
    const t = this.table as any;
    const rows: { status: OutboxStatus; count: number }[] = await this.db
      .select({ status: t.status, count: sql<number>`count(*)` })
      .from(t)
      .groupBy(t.status);
    const counts = Object.fromEntries(
      OUTBOX_STATUSES.map((status) => [status, 0]),
    ) as OutboxCounts;
    for (const row of rows) counts[row.status] = Number(row.count);
    return counts;
  }

  /**
   * Put parked deliveries back in line, with their attempts reset.
   *
   * @param deliveryId - One delivery to retry. Omit it to retry every dead one.
   * @returns How many deliveries were put back.
   */
  async retryDead(deliveryId?: string): Promise<number> {
    const t = this.table as any;
    const rows: { id: string }[] = await this.db
      .update(t)
      .set({ status: "pending", attempts: 0, availableAt: new Date() })
      .where(
        deliveryId
          ? and(eq(t.status, "dead"), eq(t.id, deliveryId))
          : eq(t.status, "dead"),
      )
      .returning({ id: t.id });
    if (rows.length) this.notify();
    return rows.length;
  }

  private claimAndRun(): Effect.Effect<number> {
    return Effect.gen({ self: this }, function* () {
      const room = this.options.batchSize - this.inFlight.size;
      if (room <= 0) return 0;
      const rows = yield* tryRun(() => this.claim(room));
      for (const row of rows) {
        const run = Effect.runFork(this.deliver(row));
        this.inFlight.add(run);
        run.addObserver(() => this.inFlight.delete(run));
      }
      // The deliveries are started: a failed purge must not hide them from `drain`.
      yield* this.logged(() => this.purgeDelivered());
      return rows.length;
    }).pipe(
      Effect.catch(this.loggedAsNone),
      Effect.catchDefect(this.loggedAsNone),
    );
  }

  private async claim(limit: number): Promise<OutboxRow[]> {
    const t = this.table as any;
    const now = new Date();
    const stale = new Date(now.getTime() - this.options.claimTimeoutMs);
    const due = or(
      and(eq(t.status, "pending"), lte(t.availableAt, now)),
      and(eq(t.status, "claimed"), lt(t.claimedAt, stale)),
    );
    const claimIn = async (tx: any): Promise<OutboxRow[]> => {
      let select = tx
        .select()
        .from(t)
        .where(due)
        .orderBy(asc(t.seq))
        .limit(limit);
      if (this.engine === "postgres")
        select = select.for("update", { skipLocked: true });
      const picked: OutboxRow[] = await select;
      if (!picked.length) return [];
      await tx
        .update(t)
        .set({
          status: "claimed",
          claimedAt: now,
          attempts: sql`${t.attempts} + 1`,
        })
        .where(
          inArray(
            t.seq,
            picked.map((row) => row.seq),
          ),
        );
      return picked.map((row) => ({
        ...row,
        status: "claimed" as const,
        claimedAt: now,
        attempts: row.attempts + 1,
      }));
    };
    return this.engine === "postgres"
      ? this.db.transaction(claimIn)
      : runInTransaction(this.db, claimIn);
  }

  private deliver(row: OutboxRow): Effect.Effect<void> {
    const listener = this.listeners(row.listener);
    if (!listener)
      return this.park(
        row,
        `No listener named '${row.listener}' is registered`,
      );
    return tryRun(() => listener.run(deliveryOf(row))).pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          this.fail(
            row,
            error,
            listener.maxAttempts ?? this.options.maxAttempts,
            decideRetry(row.listener, listener, error),
          ),
        onSuccess: () => this.markDelivered(row),
      }),
    );
  }

  /** Still the claim this delivery made: a late outcome must not overwrite the claim that took the row over. */
  private held(row: OutboxRow) {
    const t = this.table as any;
    return and(
      eq(t.seq, row.seq),
      eq(t.status, "claimed"),
      eq(t.claimedAt, row.claimedAt),
    );
  }

  private markDelivered(row: OutboxRow): Effect.Effect<void> {
    const t = this.table as any;
    return this.logged(() =>
      this.options.retainDeliveredMs === 0
        ? this.db.delete(t).where(this.held(row))
        : this.db
            .update(t)
            .set({
              status: "delivered",
              deliveredAt: new Date(),
              lastError: null,
            })
            .where(this.held(row)),
    );
  }

  private fail(
    row: OutboxRow,
    error: unknown,
    maxAttempts: number,
    decision: "retry" | "dead",
  ): Effect.Effect<void> {
    const message = error instanceof Error ? error.message : String(error);
    if (decision === "dead" || row.attempts >= maxAttempts)
      return this.park(row, message);
    const t = this.table as any;
    return this.logged(() =>
      this.db
        .update(t)
        .set({
          status: "pending",
          lastError: message,
          claimedAt: null,
          availableAt: new Date(
            Date.now() + backoffMs(row.attempts, this.options.maxBackoffMs),
          ),
        })
        .where(this.held(row)),
    );
  }

  private park(row: OutboxRow, message: string): Effect.Effect<void> {
    const t = this.table as any;
    return this.logged(() =>
      this.db
        .update(t)
        .set({ status: "dead", lastError: message, claimedAt: null })
        .where(this.held(row)),
    );
  }

  /** A write whose failure is logged, not thrown. */
  private logged(write: () => PromiseLike<unknown>): Effect.Effect<void> {
    return tryRun(write).pipe(
      Effect.catch((error) => Effect.sync(() => this.logError(error))),
      Effect.asVoid,
    );
  }

  private readonly loggedAsNone = (error: unknown) =>
    Effect.sync(() => {
      this.logError(error);
      return 0;
    });

  private logError(error: unknown): void {
    console.error("[Brick-TS events]", error);
  }

  private async purgeDelivered(): Promise<void> {
    const keep = this.options.retainDeliveredMs;
    const now = Date.now();
    if (keep === 0 || now - this.lastPurge < PURGE_INTERVAL_MS) return;
    this.lastPurge = now;
    const t = this.table as any;
    await this.db
      .delete(t)
      .where(
        and(eq(t.status, "delivered"), lt(t.deliveredAt, new Date(now - keep))),
      );
  }
}
