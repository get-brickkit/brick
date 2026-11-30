import { Cause, Context, Effect, Exit, Option } from "effect";

/** What the outermost `runInTransaction` of a fiber collects for after its commit. */
class OpenTransaction extends Context.Service<
  OpenTransaction,
  { readonly commits: Effect.Effect<void, unknown, any>[] }
>()("@brickkit/effect/OpenTransaction") {}

/**
 * Run `fn` in a database transaction: everything it writes through `db` or the
 * `tx` it is given is committed together when it returns, or undone if it
 * fails. A transaction opened inside `fn` (by `runInTransaction`, `emitEvent` or
 * drizzle's own `db.transaction`) joins it as a savepoint: a nested failure
 * undoes only the nested work, and the outer transaction decides the commit.
 * Both drivers keep one connection per transaction, so a write made elsewhere
 * waits for it.
 *
 * @param db - A drizzle database, such as `ctx.db`.
 * @param fn - Receives the transaction handle to run queries on.
 */
export const runInTransaction = <A, E, R>(
  db: any,
  fn: (tx: any) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | unknown, R> =>
  Effect.gen(function* () {
    const outer = yield* Effect.serviceOption(OpenTransaction);
    if (Option.isSome(outer)) {
      const { commits } = outer.value;
      const queued = commits.length;
      return yield* (db.transaction(fn) as Effect.Effect<A, E, R>).pipe(
        // Work that was rolled back must not run its commit callbacks.
        Effect.tapCause(() =>
          Effect.sync(() => {
            commits.length = queued;
          }),
        ),
      );
    }
    const open = { commits: [] as Effect.Effect<void, unknown, any>[] };
    const result = yield* (db.transaction(fn) as Effect.Effect<A, E, R>).pipe(
      Effect.provideService(OpenTransaction, open),
    );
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
  });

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
 * rolled back took its queued copy away, so it is queued again.
 */
export const onTransactionCommitOnce = <E, R>(
  effect: Effect.Effect<void, E, R>,
): Effect.Effect<void, E, R> =>
  queueOnCommit(effect, (commits) => !commits.includes(effect));

const queueOnCommit = <E, R>(
  effect: Effect.Effect<void, E, R>,
  wanted: (commits: Effect.Effect<void, unknown, any>[]) => boolean,
): Effect.Effect<void, E, R> =>
  Effect.flatMap(
    Effect.serviceOption(OpenTransaction),
    Option.match({
      onNone: () => effect,
      onSome: ({ commits }) =>
        Effect.sync(() => {
          if (wanted(commits)) commits.push(effect);
        }),
    }),
  );
