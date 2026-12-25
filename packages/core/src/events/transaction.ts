import { Cause, Context, Effect, Exit, Option } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import type { InfrastructureError } from "../errors";

/** What the outermost `runInTransaction` of a fiber collects for after its commit. */
class OpenTransaction extends Context.Service<
  OpenTransaction,
  { readonly commits: Effect.Effect<void, unknown, any>[] }
>()("@brickkit/core/OpenTransaction") {}

/** The transaction that drizzle opens on `TDb`: a database like it, on which drizzle sets no `$client`. */
export type TransactionOf<TDb> = TDb extends {
  transaction(fn: (tx: infer TTx) => any): any;
}
  ? TTx
  : TDb;

/**
 * Run `fn` in a database transaction: everything it writes through `db` or the
 * `tx` it is given is committed together when it returns, or undone if it
 * fails. A transaction opened inside `fn` (by `runInTransaction`, `emitEvent` or
 * drizzle's own `db.transaction`) joins it as a savepoint: a nested failure
 * undoes only the nested work, and the outer transaction decides the commit.
 * Both drivers keep one connection per transaction, so a write made elsewhere
 * waits for it. `tx` has no `$client`: a statement on `db.$client` runs in the
 * transaction too.
 *
 * @param db - A drizzle database, such as `ctx.db`.
 * @param fn - Receives the transaction handle to run queries on.
 */
export const runInTransaction = <TDb, A, E, R>(
  db: TDb,
  fn: (tx: TransactionOf<TDb>) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | InfrastructureError, R> =>
  Effect.gen(function* () {
    const outer = yield* Effect.serviceOption(OpenTransaction);
    if (Option.isSome(outer)) {
      const { commits } = outer.value;
      const queued = commits.length;
      return yield* (
        (db as any).transaction(fn) as Effect.Effect<A, E, R>
      ).pipe(
        // Work that was rolled back must not run its commit callbacks.
        Effect.tapCause(() =>
          Effect.sync(() => {
            commits.length = queued;
          }),
        ),
      );
    }
    const open = { commits: [] as Effect.Effect<void, unknown, any>[] };
    const result = yield* (
      (db as any).transaction(fn) as Effect.Effect<A, E, R>
    ).pipe(Effect.provideService(OpenTransaction, open));
    // Every callback runs, even after one fails: the commit is done either way.
    const failures: Cause.Cause<unknown>[] = [];
    for (const commit of open.commits) {
      const exit = yield* Effect.exit(commit);
      if (Exit.isFailure(exit)) failures.push(exit.cause);
    }
    if (failures.length)
      return yield* Effect.failCause(
        failures.reduce((all, cause) => Cause.combine(all, cause)),
      );
    return result;
    // A commit callback's own failure is typed by whoever queued it, so it is not in E.
  }) as Effect.Effect<A, E | InfrastructureError, R>;

/**
 * Run `effect` once the transaction opened by `runInTransaction` has committed,
 * or now when there is none. It never runs when that transaction, or the
 * savepoint it was queued in, rolls back. A failure of it reaches the caller of
 * the outermost `runInTransaction`, after the commit and after the other
 * callbacks have run.
 */
export const onTransactionCommit = <E, R>(
  effect: Effect.Effect<void, E, R>,
): Effect.Effect<void, E, R> => queueOnCommit(effect, () => true);

/**
 * `onTransactionCommit`, unless `effect` is already queued. A savepoint that
 * rolled back took its queued copy away, so it is queued again. `before` runs
 * now, in the transaction, each time `effect` is queued.
 */
export const onTransactionCommitOnce = <E, R>(
  effect: Effect.Effect<void, E, R>,
  before: Effect.Effect<void> = Effect.void,
): Effect.Effect<void, E, R> =>
  queueOnCommit(effect, (commits) => !commits.includes(effect), before);

const queueOnCommit = <E, R>(
  effect: Effect.Effect<void, E, R>,
  wanted: (commits: Effect.Effect<void, unknown, any>[]) => boolean,
  before: Effect.Effect<void> = Effect.void,
): Effect.Effect<void, E, R> =>
  Effect.flatMap(
    Effect.serviceOption(OpenTransaction),
    Option.match({
      onNone: () => effect,
      onSome: ({ commits }) =>
        Effect.suspend(() =>
          wanted(commits)
            ? Effect.andThen(
                before,
                Effect.sync(() => void commits.push(effect)),
              )
            : Effect.void,
        ),
    }),
  );

/** The `@effect/sql` client of a drizzle Effect database, which owns its transactions. */
const clientOf = (db: any): SqlClient | undefined => {
  const client = db?.$client;
  return typeof client?.afterCommit === "function" ? client : undefined;
};

/**
 * Run `effect` once the outermost transaction on `db` has committed, whoever
 * opened it (`runInTransaction`, or the app's own drizzle `db.transaction`); at
 * once when none is open. Never when it rolls back. It runs without that
 * transaction, so what it forks never touches its connection.
 */
export const afterCommitOn = (
  db: unknown,
  effect: Effect.Effect<void>,
): Effect.Effect<void> => clientOf(db)?.afterCommit(effect) ?? effect;

/**
 * `effect` without the transaction `db`'s client has open in the fiber. A fiber
 * forked from inside a transaction inherits it, and fails once it ends (or
 * delivers from an uncommitted row while it is open).
 */
export const outsideTransaction = <A, E, R>(
  db: unknown,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const client = clientOf(db);
  return client
    ? (Effect.updateContext(
        effect,
        Context.omit(client.transactionService) as any,
      ) as Effect.Effect<A, E, R>)
    : effect;
};
