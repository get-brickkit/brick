import {
  and,
  asc,
  desc,
  eq,
  getTableName,
  inArray,
  is,
  lt,
  lte,
  min,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import {
  Cause,
  type Context,
  Effect,
  Exit,
  Fiber,
  Random,
  Schedule,
  Semaphore,
  type Scope,
} from "effect";
import { nowDate } from "../clock";
import {
  deliveryOf,
  OUTBOX_STATUSES,
  type OutboxRow,
  type OutboxStatus,
  type OutboxTable,
  WAITING,
  waitingIndexName,
} from "./outbox";
import { runInTransaction } from "./transaction";
import { executionContext } from "./execution";
import { query } from "./query";
import { pollUnref, unref } from "./unref";
import type { DispatchOptions, EventDelivery, EventListener } from "./types";
import { shownError } from "../validation-issues";
import type { Counter } from "../storage";
import { logLineOf, ofEvent, tell } from "../failures";

/** What the ticks of one drain did. */
interface Round {
  /**
   * When the drain was asked, beside a running timer. It takes the rows of a
   * rate-limited listener that were due then, and leaves newer ones to the
   * timer: more come while it waits for each count, so it might never end.
   */
  readonly asked?: Date | undefined;
  /** How many deliveries ran: not those that a rate limit put back. */
  started: number;
  /** The listeners that were left out while they were counted, with their counts. */
  readonly skipped: Map<string, Fiber.Fiber<unknown>>;
}
const newRound = (asked?: Date): Round => ({
  asked,
  started: 0,
  skipped: new Map(),
});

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

/** A listener's `rateLimit`: how many deliveries may start in a window, and the counter that says how many did. */
export interface Pacer {
  readonly max: number;
  /** Counts one start, in the storage that every process shares. */
  readonly count: Effect.Effect<Counter, unknown>;
}

/** What the dispatcher runs for a delivery: the listener, with the app's services already provided. */
export interface Deliverable {
  readonly maxAttempts?: number;
  /** Most deliveries of this listener that run at once in this process. */
  readonly concurrency?: number;
  /** Its rate limit. A delivery over it goes back in line. */
  readonly pacer?: Pacer;
  /** Replaces the dispatcher's claim timeout for this listener, in milliseconds. */
  readonly claimTimeoutMs?: number;
  readonly errors?: EventListener["errors"];
  readonly retry?: EventListener["retry"];
  readonly run: (delivery: EventDelivery) => Effect.Effect<void, unknown>;
}

/** Ticks, waiting for what each started, until one starts nothing. Resolves to how many it started. */
export const drainWith = (
  tick: Effect.Effect<number | "full">,
  settled: Effect.Effect<unknown>,
) =>
  Effect.gen(function* () {
    let total = 0;
    for (;;) {
      const started = yield* tick;
      yield* settled;
      // The timer's deliveries filled the batch, so this looked at nothing yet.
      if (started === "full") continue;
      if (started === 0) return total;
      total += started;
    }
  });

/**
 * An outbox row this process claimed. Its `attempts` count this claim's run. The
 * table counts it from the claim on, but for a rate-limited listener only once
 * the delivery begins: what waits for the limit has used no attempt.
 */
type ClaimedRow = OutboxRow & {
  /** Whether an earlier claim of it ran out: that attempt ended without an outcome. */
  readonly takenOver: boolean;
  /** The attempts it used before this claim. */
  readonly used: number;
};

export interface Dispatcher {
  /** Start looking for due deliveries on a timer. Does nothing if it already is, or `timer` is off. */
  readonly start: Effect.Effect<void>;
  /** Stop the timer and wait for the deliveries that are running to finish. */
  readonly stop: Effect.Effect<void>;
  /** Look for work soon, without waiting for the timer. Safe to call often. */
  readonly notify: Effect.Effect<void>;
  /** Deliver everything that is due now and wait for it. Deliveries that fail and are rescheduled are not waited for again. With the timer running, rows of a capped listener that wait for a slot held by one of the timer's deliveries stay `pending` for the timer, and rows that wait for the next window of a `rateLimit` stay `pending` too. */
  readonly drain: Effect.Effect<number>;
  readonly counts: Effect.Effect<OutboxCounts>;
  /** Put parked deliveries back in line, with their attempts reset. */
  readonly retryDead: (deliveryId?: string) => Effect.Effect<number>;
  /** The newest `limit` dead deliveries, newest first. */
  readonly listDead: (limit: number) => Effect.Effect<DeadDelivery[]>;
  /** When the next unsettled row can be claimed: a waiting one, or one whose claim runs out. In the past when that is now. */
  readonly nextAt: Effect.Effect<Date | undefined>;
}

/**
 * What the dispatchers of one process share: a listener matches events by name,
 * so it can have rows in several outboxes, and its `concurrency` and `rateLimit` count them all.
 */
export interface Slots {
  /** Deliveries running now, or about to start from a claim, per capped listener. */
  readonly running: Map<string, number>;
  /** What was left of each rate-limited listener's window when it last counted, and when that window ends. */
  readonly windows: Map<string, { left: number; until: number }>;
  /** The counts of rate-limited listeners that are still out. Their listeners are not claimed until then. */
  readonly counting: Map<string, Fiber.Fiber<unknown>>;
  /** Asks each dispatcher to look for work: a slot is free. */
  readonly wake: Set<Effect.Effect<void>>;
}

export const makeSlots = (): Slots => ({
  running: new Map(),
  windows: new Map(),
  counting: new Map(),
  wake: new Set(),
});

/** When an outbox was last purged. Shared by the dispatchers of one outbox in a process. */
export interface Purge {
  last: number;
}

/** Whether an outbox had its waiting index at the last look. Shared by the dispatchers of one outbox in a process. */
export interface WaitingIndex {
  found: boolean;
  checkedAt: number;
}
export const unknownIndex = (): WaitingIndex => ({
  found: false,
  checkedAt: -Infinity,
});

const PURGE_INTERVAL_MS = 60_000;
/** How often to look whether the outbox has its waiting index: a migration can add it while the app runs. */
const INDEX_CHECK_MS = 60_000;
/** How many batches of due rows a claim looks through for the listeners that are not at their limit, before it asks the waiting index. */
const NEAR_BATCHES = 5;
/** How long the count of a rate limit may take. Longer than `redis()` waits, which then counts in memory. */
const COUNT_TIMEOUT_MS = 2_000;
/** How long a claim lasts at least while it is counted, and how long no other claim of the listener is made. */
const COUNT_LEASE_MS = COUNT_TIMEOUT_MS + 1_000;
/** The longest wait a timer takes: a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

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

/**
 * The wait before the next try: a doubling delay, and a random part of up to
 * half of it on top, so deliveries that failed together do not come back
 * together, and none gives up sooner than the delays add up to.
 */
const backoffMs = (attempt: number, maxBackoffMs: number) => {
  const delay = Math.min(1_000 * 2 ** Math.max(0, attempt - 1), maxBackoffMs);
  return Effect.map(Random.next, (random) =>
    Math.round(delay * (1 + random / 2)),
  );
};

/** The first of `dates`, or `undefined` when there is none. */
export const earliest = (
  dates: readonly (Date | null | undefined)[],
): Date | undefined =>
  dates.reduce<Date | undefined>(
    (first, date) => (date && (!first || date < first) ? date : first),
    undefined,
  );

/** Listeners whose `retry` threw, logged once each. */
const brokenRetry = new WeakSet<Deliverable>();

/** Asks the listener's `retry` what to do with a failure. A `retry` that throws counts as "retry", and is logged once. */
function decideRetry(
  name: string,
  listener: Deliverable,
  error: unknown,
  eventId: string,
): Effect.Effect<"retry" | "dead"> {
  if (!listener.retry) return Effect.succeed("retry");
  try {
    // By class alone: a listener's error answers no request, so it needs no `httpApiStatus`.
    return Effect.succeed(
      listener.retry(
        listener.errors?.some((cls) => error instanceof cls)
          ? error
          : {
              _tag: "UnknownFailure",
              message: error instanceof Error ? error.message : String(error),
              cause: error,
            },
      ),
    );
  } catch (thrown) {
    if (brokenRetry.has(listener)) return Effect.succeed("retry");
    brokenRetry.add(listener);
    return Effect.as(
      ofEvent(
        eventId,
        tell(
          `[Brick events] Listener '${name}': its retry() threw, so the failure is retried. Later throws are not logged`,
          Cause.die(thrown),
          { place: "listener", name },
        ),
      ),
      "retry",
    );
  }
}

const logError = (error: unknown) =>
  logLineOf("error", "[Brick events]", shownError(error));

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
 * finished within `claimTimeoutMs` (the process died) is taken by another. A
 * delivery still running then is interrupted. Each claim counts as an attempt, for a
 * rate-limited listener once the delivery begins.
 * Delivery is at least once, so a listener should tolerate running twice for the
 * same `deliveryId`.
 *
 * The timer and the deliveries are fibers of `scope`, so closing it stops them.
 * They run on `context`, the app's, never on that of the request whose commit
 * woke the dispatcher: a listener gets no `CurrentCall` or dashboard identity.
 * A drain on a platform event adds that event's services: see `Execution`.
 */
export function makeDispatcher(config: {
  db: any;
  table: OutboxTable;
  listener: (name: string) => Deliverable | undefined;
  /** The names of the app's listeners, to find the ones with their own `concurrency` or claim timeout. */
  names: () => Iterable<string>;
  /** Shared by the process's dispatchers, so a listener's `concurrency` counts every outbox. Default: this dispatcher's own. */
  slots?: Slots;
  purge?: Purge;
  waitingIndex?: WaitingIndex;
  options: DispatchOptions;
  context: Context.Context<never>;
  scope: Scope.Scope;
}): Dispatcher {
  const { db, listener: listenerOf, scope } = config;
  const fork = <A>(effect: Effect.Effect<A>) =>
    Effect.forkIn(Effect.setContext(effect, config.context), scope);
  /** `fork` for a delivery, which also sees the services of the platform event that drains. */
  const forkDelivery = <A>(effect: Effect.Effect<A>) =>
    Effect.flatMap(executionContext(config.context), (context) =>
      Effect.forkIn(Effect.setContext(effect, context), scope),
    );
  const table = config.table as any;
  const postgres = is(config.table, PgTable);
  const options = resolveDispatchOptions(config.options);
  const inFlight = new Set<Fiber.Fiber<void>>();
  const turn = Semaphore.makeUnsafe(1);
  let worker: Fiber.Fiber<number | "full"> | undefined;
  const purge = config.purge ?? { last: 0 };
  const waitingIndex = config.waitingIndex ?? unknownIndex();

  // What the listeners ask for, read from their definitions: nothing is stored on a row.
  // A listener with a rate limit alone has a cap that is never reached.
  const caps = new Map<string, number>();
  const pacers = new Map<string, Pacer>();
  const timeouts = new Map<number, string[]>();
  for (const name of config.names()) {
    const found = listenerOf(name);
    if (found?.pacer) pacers.set(name, found.pacer);
    if (found?.concurrency !== undefined || found?.pacer)
      caps.set(name, found.concurrency ?? Infinity);
    if (found?.claimTimeoutMs !== undefined)
      timeouts.set(found.claimTimeoutMs, [
        ...(timeouts.get(found.claimTimeoutMs) ?? []),
        name,
      ]);
  }
  const {
    running,
    windows,
    counting,
    wake: wakers,
  } = config.slots ?? makeSlots();
  const withTimeout = [...timeouts.values()].flat();

  /** Whether the last claim may have left due rows behind. */
  let more = false;

  /** When a rate-limited listener may start again, while its window is known to be full. */
  const pausedUntil = (name: string, now: Date): number | undefined => {
    const window = windows.get(name);
    return window && !window.left && window.until > now.getTime()
      ? window.until
      : undefined;
  };

  /** How many deliveries of a listener its rate limit lets this process claim. Another process may have used them up since: `pace` finds out. None while it counts. */
  const paceRoom = (name: string, now: Date): number => {
    const window = windows.get(name);
    return window && window.until > now.getTime()
      ? window.left
      : (pacers.get(name)?.max ?? Infinity);
  };

  const maxAttemptsOf = (name: string) =>
    listenerOf(name)?.maxAttempts ?? options.maxAttempts;

  /**
   * Whether a claim has no attempt left to run. The last one ended without an outcome: its process died, or it was
   * interrupted, and would again for as long as it is claimed. A claim that was only counted has attempts left.
   */
  const exhausted = (row: ClaimedRow, maxAttempts: number) =>
    row.takenOver && row.used >= maxAttempts;

  const claimTimeoutOf = (name: string) =>
    listenerOf(name)?.claimTimeoutMs ?? options.claimTimeoutMs;

  /**
   * Begins a delivery that its rate limit let through: from here it uses an
   * attempt, and has its whole claim timeout. `undefined` when the claim is gone,
   * or the database cannot say so: then it must not run.
   */
  const begin = (row: ClaimedRow) =>
    Effect.gen(function* () {
      const claimedAt = yield* nowDate;
      const rows = yield* query<{ seq: number }[]>(
        db
          .update(table)
          .set({ attempts: row.attempts, claimedAt })
          .where(held(row))
          .returning({ seq: table.seq }),
      );
      return rows.length ? { ...row, claimedAt } : undefined;
    }).pipe(
      Effect.catch((error) => Effect.as(logError(error), undefined)),
      Effect.catchDefect((error) => Effect.as(logError(error), undefined)),
    );

  /** Puts a claimed row back in line. If this fails, its claim runs out, and it has still used no attempt. */
  const unclaim = (row: ClaimedRow) =>
    logged(
      db
        .update(table)
        .set({ status: "pending", claimedAt: null })
        .where(held(row)),
    );

  /**
   * Counts claimed deliveries of one listener in its window, and returns those
   * over the limit, which go back in line. It runs in a fiber of its own and
   * not in the turn, so a slow storage delays no other listener and no `stop`.
   */
  const pace = (name: string, { max, count }: Pacer, rows: ClaimedRow[]) =>
    Effect.gen(function* () {
      // In a fiber of its own: past the timeout it goes on, and can still find the storage gone and count in memory.
      const answers = yield* Effect.forkIn(
        Effect.forEach(rows, () => count, { concurrency: "unbounded" }),
        scope,
      );
      const counters = yield* Fiber.join(answers).pipe(
        Effect.timeoutOrElse({
          duration: COUNT_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(
              new Error(
                `The storage that counts the rateLimit of listener '${name}' did not answer within ${COUNT_TIMEOUT_MS} ms. Its deliveries wait and are tried again.`,
              ),
            ),
        }),
        Effect.catchCause((cause) =>
          // Not counted, so not started: look again in a second.
          Effect.as(logError(Cause.squash(cause)), [
            { count: Infinity, expiresInMs: 1_000 },
          ]),
        ),
      );
      const last = counters.reduce((a, b) => (b.count > a.count ? b : a));
      const left = Math.max(0, max - last.count);
      const over = new Set(
        rows.slice(counters.filter(({ count }) => count <= max).length),
      );
      const until = (yield* nowDate).getTime() + last.expiresInMs;
      windows.set(name, { left, until });
      const look = Effect.suspend(() =>
        Effect.all([...wakers], { discard: true }),
      );
      if (left) yield* look;
      // The next window starts on time, not on the next interval. A millisecond more, because a timer can be early.
      else if (worker)
        yield* fork(
          Effect.andThen(
            unref(Effect.sleep(Math.min(last.expiresInMs + 1, MAX_TIMER_MS))),
            look,
          ),
        );
      return over;
    });

  const claim = (limit: number, asked: Date | undefined) =>
    Effect.flatMap(nowDate, (now) =>
      Effect.andThen(
        // Before the transaction, which a failed query would end on Postgres.
        caps.size ? findWaitingIndex(now) : Effect.void,
        claimAt(limit, now, asked),
      ).pipe(
        // The index may be gone: look again before the next claim.
        Effect.tapCause(() =>
          Effect.sync(() => {
            waitingIndex.checkedAt = -Infinity;
          }),
        ),
      ),
    );

  /** Whether the database has the waiting index: an app can run this version before its migration. */
  const findWaitingIndex = (now: Date) =>
    Effect.suspend(() => {
      if (now.getTime() - waitingIndex.checkedAt < INDEX_CHECK_MS)
        return Effect.void;
      const name = waitingIndexName(getTableName(config.table));
      return query<unknown[]>(
        postgres
          ? db
              .select({ found: sql`1` })
              .from(sql`pg_index`)
              // Not valid: it is still being built, or its build failed.
              .where(
                sql`indexrelid = to_regclass(quote_ident(${name})) and indisvalid`,
              )
          : db
              .select({ found: sql`1` })
              .from(sql`sqlite_master`)
              .where(sql`type = 'index' and name = ${name}`),
      ).pipe(
        // Only speed depends on it.
        Effect.catchCause(() => Effect.succeed([])),
        Effect.map((rows) => {
          waitingIndex.found = rows.length > 0;
          waitingIndex.checkedAt = now.getTime();
        }),
      );
    });

  /**
   * The first `count` due rows of the listeners not in `excluded`, from the
   * waiting index: the first few of each listener, and the first of those. It
   * steps from one listener with waiting rows to the next, so it also finds
   * those of a listener that is no longer registered, and reads no row of an excluded one.
   */
  const firstWaiting = (
    tx: any,
    now: Date,
    excluded: readonly string[],
    count: number,
  ) => {
    const { listener, availableAt, seq } = table;
    // SQLite does not weigh the indexes by size, and would take the one on status, which reads the backlog.
    const waitingRows = postgres
      ? sql`${table}`
      : sql`${table} indexed by ${sql.identifier(waitingIndexName(getTableName(config.table)))}`;
    const first = sql`select ${seq}, ${availableAt} from ${waitingRows} where ${WAITING} and ${listener} = waiting.name and ${lte(availableAt, now)} order by ${availableAt} limit ${count}`;
    // SQLite has no lateral join. Its cross join keeps this order of the tables.
    const each = postgres
      ? sql`cross join lateral (${first}) as due`
      : sql`cross join ${table} as due on due.seq in (select seq from (${first}))`;
    return query<{ seq: number }[]>(
      tx.select({ seq: sql`seq`.mapWith(seq) }).from(
        sql`(with recursive waiting(name) as (
          select min(${listener}) from ${waitingRows} where ${WAITING}
          union all
          select (select min(${listener}) from ${waitingRows} where ${WAITING} and ${listener} > waiting.name) from waiting where waiting.name is not null
        ) select due.seq from waiting ${each} where ${notInArray(sql`waiting.name`, [...excluded])} order by due.available_at limit ${count}) as first_waiting`,
      ),
    );
  };

  const claimAt = (limit: number, now: Date, asked: Date | undefined) => {
    const staleBy = (ms: number) =>
      lt(table.claimedAt, new Date(now.getTime() - ms));
    // One arm per distinct timeout, not per listener.
    const stale = timeouts.size
      ? or(
          and(
            notInArray(table.listener, withTimeout),
            staleBy(options.claimTimeoutMs),
          ),
          ...[...timeouts].map(([ms, names]) =>
            and(inArray(table.listener, names), staleBy(ms)),
          ),
        )
      : staleBy(options.claimTimeoutMs);
    // Two selects, not one with an `or`: each reads its rows from the index on
    // status and availableAt, where an `or` walks past every delivered row.
    const abandoned = {
      // A literal: with a parameter, Postgres can plan for a claimed row being as common
      // as a waiting one, and then reads the whole table in the order of seq.
      where: and(sql`${table.status} = 'claimed'`, stale),
      order: [asc(table.seq)],
    };
    const due = {
      where: and(eq(table.status, "pending"), lte(table.availableAt, now)),
      // No tie-break by seq: the database would sort every row due at the same time.
      order: [asc(table.availableAt)],
    };
    // A listener at its cap or its rate limit is left out of the select: a claim
    // that waits for a free slot or the next window would run out its timeout, and another worker would take it.
    // The slots of the others are taken now, before the select, so a dispatcher
    // of another outbox cannot take them too; `release` gives back what is unused.
    const room = new Map<string, number>();
    const full: string[] = [];
    for (const [name, cap] of caps) {
      const used = running.get(name) ?? 0;
      const free = Math.min(limit, cap - used, paceRoom(name, now));
      if (free > 0) {
        room.set(name, free);
        running.set(name, used + free);
      } else full.push(name);
    }
    const release = (claimed: readonly OutboxRow[]) =>
      Effect.sync(() => {
        const took = new Map<string, number>();
        for (const row of claimed)
          took.set(row.listener, (took.get(row.listener) ?? 0) + 1);
        for (const [name, free] of room)
          running.set(
            name,
            running.get(name)! - (free - (took.get(name) ?? 0)),
          );
      });
    return runInTransaction(db, (tx) =>
      Effect.gen(function* () {
        const select = (
          { where, order }: typeof due,
          excluded: readonly string[],
          count: number,
        ) => {
          let select = tx
            .select()
            .from(table)
            .where(
              excluded.length
                ? and(where, notInArray(table.listener, [...excluded]))
                : where,
            )
            .orderBy(...order)
            .limit(count);
          if (postgres) select = select.for("update", { skipLocked: true });
          return query<OutboxRow[]>(select);
        };
        const selectDue = (excluded: readonly string[], count: number) =>
          Effect.gen(function* () {
            if (!excluded.length || !waitingIndex.found)
              return yield* select(due, excluded, count);
            // Postgres checks a row again once it has the lock: another worker may
            // have taken it. SQLite has one writer, and with this condition
            // it would find the rows by their status, past the whole backlog.
            const among = (rows: SQL) => ({
              ...due,
              where: postgres ? and(due.where, rows) : rows,
            });
            // The index on status and availableAt does not hold the listener, so
            // the plain select reads the whole backlog of an excluded one. Mostly
            // there is none: look for the batch among the first due rows only.
            const first = tx
              .select({ seq: table.seq })
              .from(table)
              .where(due.where)
              .orderBy(...due.order)
              .limit(count * NEAR_BATCHES);
            const near = yield* select(
              among(inArray(table.seq, first)),
              excluded,
              count,
            );
            if (near.length === count) return near;
            const seqs = (yield* firstWaiting(tx, now, excluded, count)).map(
              ({ seq }) => seq,
            );
            const found = new Set(near.map(({ seq }) => seq));
            if (seqs.every((seq) => found.has(seq))) return near;
            const rows = yield* select(
              among(inArray(table.seq, seqs)),
              [],
              count,
            );
            // Another worker has some of them. Behind a full batch there may be others that are free.
            return rows.length === seqs.length || seqs.length < count
              ? rows
              : yield* select(due, excluded, count);
          });
        // A capped listener takes up to its room, in order; its other rows wait.
        const left = new Map(room);
        const taken = new Map<number, OutboxRow>();
        const trimmed = new Set<string>();
        const take = (rows: readonly OutboxRow[]) => {
          for (const row of rows) {
            if (taken.has(row.seq) || taken.size === limit) continue;
            const later =
              asked && pacers.has(row.listener) && row.availableAt > asked;
            const free = later ? 0 : left.get(row.listener);
            if (free === undefined) taken.set(row.seq, row);
            else if (free > 0) {
              left.set(row.listener, free - 1);
              taken.set(row.seq, row);
            } else trimmed.add(row.listener);
          }
        };
        // Abandoned rows first: they have waited longest, and there are few.
        let cut = false;
        for (const rows of [abandoned, due]) {
          const count = limit - taken.size;
          if (!count) break;
          const from = (excluded: readonly string[], count: number) =>
            rows === due
              ? selectDue(excluded, count)
              : select(rows, excluded, count);
          const first = yield* from([...full, ...trimmed], count);
          cut = first.length === count;
          take(first);
          // A capped listener's backlog can fill the batch with rows it has no
          // room for: one more select, without it, fills the rest.
          if (trimmed.size && cut && taken.size < limit) {
            const rest = yield* from([...full, ...trimmed], limit);
            cut = rest.length === limit;
            take(rest);
          }
        }
        // Set once the claim knows: a delivery that ends meanwhile reads it.
        more = cut || taken.size === limit;
        const picked = [...taken.values()].sort((a, b) => a.seq - b.seq);
        if (!picked.length) return [] as ClaimedRow[];
        // A rate-limited listener's rows apart: they use an attempt when they
        // begin, and with a short claim timeout their claim starts later, to last until they are counted.
        const claimedAtOf = (name: string) =>
          pacers.has(name)
            ? new Date(
                now.getTime() +
                  Math.max(0, COUNT_LEASE_MS - claimTimeoutOf(name)),
              )
            : now;
        const groups = Map.groupBy(picked, ({ listener }) =>
          pacers.has(listener) ? listener : undefined,
        );
        for (const [paced, rows] of groups)
          yield* query(
            tx
              .update(table)
              .set({
                status: "claimed",
                claimedAt: paced === undefined ? now : claimedAtOf(paced),
                ...(paced === undefined && {
                  attempts: sql`${table.attempts} + 1`,
                }),
              })
              .where(
                inArray(
                  table.seq,
                  rows.map((row) => row.seq),
                ),
              ),
          );
        return picked.map((row) => ({
          ...row,
          status: "claimed" as const,
          claimedAt: claimedAtOf(row.listener),
          attempts: row.attempts + 1,
          takenOver: row.status === "claimed",
          used: row.attempts,
        }));
      }),
    ).pipe(
      Effect.onExit((exit) =>
        release(Exit.isSuccess(exit) ? (exit.value as ClaimedRow[]) : []),
      ),
    ) as Effect.Effect<ClaimedRow[], unknown>;
  };

  const purgeDelivered = Effect.flatMap(nowDate, (date) => {
    const now = date.getTime();
    if (options.retainDeliveredMs === 0 || now - purge.last < PURGE_INTERVAL_MS)
      return Effect.void;
    purge.last = now;
    const cutoff = new Date(now - options.retainDeliveredMs);
    return db.delete(table).where(
      and(
        eq(table.status, "delivered"),
        // A row is due before it is delivered: this adds no rows, and lets the index find them.
        lt(table.availableAt, cutoff),
        lt(table.deliveredAt, cutoff),
      ),
    ) as Effect.Effect<unknown, unknown>;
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
        .set({
          status: "dead",
          attempts: row.attempts,
          lastError: message,
          claimedAt: null,
        })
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
    failed: unknown,
    maxAttempts: number,
    decision: "retry" | "dead",
  ) => {
    const error = shownError(failed);
    const message = error instanceof Error ? error.message : String(error);
    if (decision === "dead" || row.attempts >= maxAttempts)
      return park(row, message);
    return Effect.gen(function* () {
      const wait = yield* backoffMs(row.attempts, options.maxBackoffMs);
      const now = yield* nowDate;
      yield* logged(
        db
          .update(table)
          .set({
            status: "pending",
            lastError: message,
            claimedAt: null,
            availableAt: new Date(now.getTime() + wait),
          })
          .where(held(row)),
      );
    });
  };

  /** Interrupts `run` once the row's claim could be taken over, and logs it. The row is left claimed, as a stale claim. */
  const pastClaim = (
    row: OutboxRow,
    ms: number,
    run: Effect.Effect<void, unknown>,
  ) =>
    Effect.flatMap(nowDate, (began) =>
      Effect.timeoutOrElse(run, {
        // From the claim, not from here: another dispatcher counts from it too, and would start a second run first.
        duration: Math.max(
          0,
          ms - (began.getTime() - row.claimedAt!.getTime()),
        ),
        orElse: () =>
          Effect.flatMap(nowDate, (now) =>
            Effect.andThen(
              logLineOf(
                "warn",
                `[Brick events] Listener '${row.listener}' ran past its claim timeout of ${ms} ms on event ${row.eventId} (${now.getTime() - row.claimedAt!.getTime()} ms since claimed). It was interrupted to free its slot. The delivery is tried again while it has attempts left.`,
              ),
              Effect.interrupt,
            ),
          ),
      }),
    );

  const deliver = (row: ClaimedRow): Effect.Effect<void> => {
    const listener = listenerOf(row.listener);
    if (!listener)
      return park(row, `No listener named '${row.listener}' is registered`);
    const maxAttempts = maxAttemptsOf(row.listener);
    if (exhausted(row, maxAttempts))
      return park(
        // This claim runs nothing, so it is no attempt.
        { ...row, attempts: row.used },
        "Its last attempt never finished: the process stopped, or the listener ran past its claim timeout",
      );
    // A run holds a slot of the batch until it ends, so runs that never return
    // would stop delivery for good: free the slot when the claim runs out.
    return pastClaim(
      row,
      claimTimeoutOf(row.listener),
      Effect.suspend(() => listener.run(deliveryOf(row))),
    ).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) => {
          if (Cause.hasInterruptsOnly(cause))
            return Effect.failCause(cause as Cause.Cause<never>);
          const error = Cause.squash(cause);
          return Effect.flatMap(
            decideRetry(row.listener, listener, error, deliveryOf(row).id),
            (decision) => fail(row, error, maxAttempts, decision),
          );
        },
        onSuccess: () => markDelivered(row),
      }),
    );
  };

  /** Forks what is due, and notes in `round` what came of it. */
  const claimAndRun = (round: Round) =>
    Effect.gen(function* () {
      const room = options.batchSize - inFlight.size;
      // Without a delivery to wait for, there is no room to come: `batchSize` is 0.
      if (room <= 0) return inFlight.size ? ("full" as const) : 0;
      for (const [name, fiber] of counting)
        if (pacers.has(name)) round.skipped.set(name, fiber);
      const rows = yield* claim(room, round.asked);
      round.started += rows.length;
      const counts = new Map<ClaimedRow, Fiber.Fiber<Set<ClaimedRow>>>();
      for (const [name, pacer] of pacers) {
        // One that is only parked does not start, so it takes no place.
        const mine = rows.filter(
          (row) =>
            row.listener === name && !exhausted(row, maxAttemptsOf(name)),
        );
        if (!mine.length) continue;
        // Full until the count is back, so the next claims do not take rows only to put them back.
        windows.set(name, {
          left: 0,
          until: (yield* nowDate).getTime() + COUNT_LEASE_MS,
        });
        const fiber = yield* forkDelivery(
          Effect.interruptible(pace(name, pacer, mine)),
        );
        counting.set(name, fiber);
        fiber.addObserver(() => {
          if (counting.get(name) === fiber) counting.delete(name);
        });
        for (const row of mine) counts.set(row, fiber);
      }
      const run = (row: ClaimedRow) =>
        Effect.gen(function* () {
          const count = counts.get(row);
          if (!count) return yield* deliver(row);
          const over = (yield* Fiber.join(count)).has(row);
          const begun = over ? undefined : yield* begin(row);
          if (begun) return yield* deliver(begun);
          if (over) yield* unclaim(row);
          round.started--;
        });
      for (const row of rows) {
        const capped = caps.has(row.listener);
        const fiber = yield* forkDelivery(
          Effect.interruptible(run(row)).pipe(
            Effect.ensuring(capped ? freed(row.listener) : Effect.void),
          ),
        );
        inFlight.add(fiber);
        fiber.addObserver(() => {
          inFlight.delete(fiber);
          // Fill the slot now, not on the next interval. Deliveries that end together share one claim.
          if (more) Effect.runForkWith(config.context)(wake);
        });
      }
      // The deliveries are started: a failed purge must not hide them from `drain`.
      yield* logged(purgeDelivered);
      return rows.length;
    }).pipe(
      Effect.catch((error) => Effect.as(logError(error), 0)),
      Effect.catchDefect((error) => Effect.as(logError(error), 0)),
    );

  /** A capped delivery ended: give its slot back, and have every dispatcher look for the next waiting row now, not on the next interval. */
  const freed = (name: string) =>
    Effect.suspend(() => {
      running.set(name, running.get(name)! - 1);
      return Effect.all([...wakers], { discard: true });
    });

  // Uninterruptible: stopping must not abandon rows that are claimed but not yet started.
  const tickWhen = (
    allowed: () => boolean,
    round = newRound(),
  ): Effect.Effect<number | "full"> =>
    turn.withPermits(1)(
      Effect.uninterruptible(
        Effect.suspend(() =>
          allowed() ? claimAndRun(round) : Effect.succeed(0 as const),
        ),
      ),
    );
  const tick = tickWhen(() => true);
  // For the ticks that `notify` and `retryDead` fork: one that waited for its
  // turn behind a `stop` finds the dispatcher stopped, and claims nothing.
  // Clears `wakePending` as its turn starts, so a wake that comes during the claim
  // gets a tick of its own, and wakes that came before it share this one.
  let wakePending = false;
  const backgroundTick = tickWhen(() => {
    wakePending = false;
    return worker !== undefined;
  });
  const wake = Effect.suspend(() => {
    if (!worker || wakePending) return Effect.void;
    wakePending = true;
    return Effect.asVoid(fork(backgroundTick));
  });
  wakers.add(wake);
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
    notify: wake,
    drain: Effect.gen(function* () {
      const asked = yield* nowDate;
      let total = 0;
      for (;;) {
        const round = newRound(worker && asked);
        yield* drainWith(
          tickWhen(() => true, round),
          settled,
        );
        total += round.started;
        // The timer was counting a listener, which kept its rows from this
        // drain. Go on while some of them were due when it was asked.
        if (!round.skipped.size) return total;
        const behind = yield* query<{ seq: number }[]>(
          db
            .select({ seq: table.seq })
            .from(table)
            .where(
              and(
                eq(table.status, "pending"),
                lte(table.availableAt, asked),
                inArray(table.listener, [...round.skipped.keys()]),
              ),
            )
            .limit(1),
        ).pipe(Effect.catch((error) => Effect.as(logError(error), [])));
        if (!behind.length) return total;
        yield* Fiber.awaitAll([...round.skipped.values()]);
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
    nextAt: Effect.gen(function* () {
      const now = yield* nowDate;
      // A row is not due while its listener's window is full, or a host would drain in a circle until it ends.
      const paused = [...pacers.keys()].filter((name) =>
        pausedUntil(name, now),
      );
      const [waiting] = yield* query<{ at: Date | null }[]>(
        db
          .select({ at: min(table.availableAt) })
          .from(table)
          .where(
            paused.length
              ? and(
                  eq(table.status, "pending"),
                  notInArray(table.listener, paused),
                )
              : eq(table.status, "pending"),
          ),
      );
      const behind = paused.length
        ? yield* query<{ listener: string; at: Date }[]>(
            db
              .select({ listener: table.listener, at: min(table.availableAt) })
              .from(table)
              .where(
                and(
                  eq(table.status, "pending"),
                  inArray(table.listener, paused),
                ),
              )
              .groupBy(table.listener),
          )
        : [];
      const once = (listener: string, at: number) =>
        new Date(Math.max(at, pausedUntil(listener, now) ?? at));
      const claimed = yield* query<{ listener: string; at: Date }[]>(
        db
          .select({ listener: table.listener, at: min(table.claimedAt) })
          .from(table)
          .where(eq(table.status, "claimed"))
          .groupBy(table.listener),
      );
      return earliest([
        waiting?.at,
        ...behind.map(({ listener, at }) => once(listener, at.getTime())),
        ...claimed.map(({ listener, at }) =>
          once(listener, at.getTime() + claimTimeoutOf(listener)),
        ),
      ]);
    }).pipe(Effect.orDie),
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
        if (rows.length) yield* wake;
        return rows.length;
      }).pipe(Effect.orDie),
  };
}
