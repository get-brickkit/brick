import { eq, getTableName, sql } from "drizzle-orm";
import { Cause, Clock, Effect, Option, Schedule } from "effect";
import type { Pool, Scope } from "effect";
import { syncSchema } from "../db-schema";
import { handler, type Handled, type Yielded } from "../handler";
import { drizzleOver, type DatabaseHandle, type DatabaseService } from "../db";
import { runInTransaction } from "../events/transaction";
import { BeforeSchemaChange } from "../config";
import { isPatchTable, patchTable, type PatchTable } from "./table";

/** What `Patch.incomplete` returns: the patch did not finish and runs again next time. */
export interface PatchIncomplete {
  readonly _tag: "PatchIncomplete";
  readonly reason: string;
}

/** A named, run-once data change, made by `Brick.Patch`. */
export interface Patch<R = never> {
  readonly name: string;
  /** Whether `runPatches` wraps `run` in a transaction (the default). */
  readonly transaction: boolean;
  readonly run: (db: any) => Effect.Effect<unknown, unknown, R>;
}

const isIncomplete = (value: unknown): value is PatchIncomplete =>
  typeof value === "object" &&
  value !== null &&
  (value as { _tag?: unknown })._tag === "PatchIncomplete";

/**
 * Define a patch: a named data change that runs once per database, after the
 * drizzle migrations. Use it for what a migration should not carry: backfills,
 * installing records, one-off fixes. Table-shape changes stay in migrations.
 *
 * `name` is the patch's identity in the patch table: never rename a patch that
 * has shipped. `run` gets the transaction (or, with `transaction: false`, the
 * database) and returns an Effect. Queue work for after the commit with
 * `onTransactionCommit`.
 *
 * @param patch - `name`; `run`; `transaction: false` when `run` opens its own transactions, as `create index concurrently` or a long batched backfill needs.
 * @example
 * export const backfillSlugs = Brick.Patch({
 *   name: "2026-12-07 backfill page slugs",
 *   run: (tx) => tx.update(pages).set({ slug: sql`lower(title)` }).where(isNull(pages.slug)),
 * });
 */
export function Patch<R = never, G extends Yielded = never>(patch: {
  name: string;
  /** An Effect, or a generator that yields them. */
  run: (db: any) => Handled<unknown, unknown, R, G>;
  transaction?: boolean;
}): Patch<
  unknown extends R | Effect.Services<G> ? never : R | Effect.Services<G>
> {
  // `db` is `any`, so a query on it is `any`, which would make R `unknown`: no layer provides that.
  if (!patch.name || patch.name !== patch.name.trim())
    throw new Error(
      `Brick.Patch: the name ${JSON.stringify(patch.name)} must be non-empty, with no space around it`,
    );
  return {
    transaction: true,
    ...patch,
    run: handler(`patch ${patch.name}`, patch.run),
  } as Patch<never>;
}
/**
 * Return it from `run` when the patch cannot finish yet, such as a backfill
 * that waits for another service. Nothing is recorded, so the patch runs
 * again on the next `runPatches`. What the patch wrote before returning is
 * kept, and the run goes on to the next patch.
 */
Patch.incomplete = (reason: string): PatchIncomplete => ({
  _tag: "PatchIncomplete",
  reason,
});

export interface RunPatchesOptions {
  /** Names of applied patches that are no longer in the list, on purpose. Any other applied name missing from the list fails the run. */
  retired?: readonly string[];
  /** List the pending patches and run nothing, not even creating the patch table. */
  dryRun?: boolean;
}

/** The key of the Postgres advisory lock one runner holds while it runs patches. */
const RUN_LOCK = 7_240_815_303;

const tableOf = (database: DatabaseHandle<any, any, any>): PatchTable =>
  (Object.values(database.tables).find(isPatchTable) as
    | PatchTable
    | undefined) ??
  (database.engine === "postgres"
    ? patchTable("postgres")
    : patchTable("sqlite"));

const LOCK_WAIT = "250 millis";

const logWait = Effect.log("waiting for another process to run its patches");

/** Holds the Postgres advisory lock on a connection of its own until the scope closes. */
const lockRun = (db: any) =>
  Effect.gen(function* () {
    const connection = yield* db.$client.reserve;
    // Added before the first try, so an interruption right after it still unlocks.
    yield* Effect.addFinalizer(() =>
      connection
        .executeUnprepared(
          `select pg_advisory_unlock(${RUN_LOCK})`,
          [],
          undefined,
        )
        .pipe(Effect.ignore),
    );
    for (let tries = 0; ; tries++) {
      // A statement that waits holds a snapshot, which `create index concurrently` in the other runner waits for.
      const [{ locked }] = yield* connection.executeUnprepared(
        `select pg_try_advisory_lock(${RUN_LOCK}) as locked`,
        [],
        undefined,
      );
      if (locked) return;
      if (tries === 0) yield* logWait;
      yield* Effect.sleep(LOCK_WAIT);
    }
  }) as Effect.Effect<void, unknown, Scope.Scope>;

/**
 * `db` without the app's `statementTimeout`, for a patch that manages its own
 * transactions. Each statement may run on any connection of the pool, so each
 * lifts the timeout on the connection it gets and resets it before giving it back.
 */
const withoutTimeout = (db: any, tables: Record<string, any>) =>
  Effect.gen(function* () {
    const { rows } = yield* db.execute(sql`show statement_timeout`);
    if (rows[0].statement_timeout === "0") return db;
    const client = db.$client;
    const connection = Effect.tap(client.reserve, (reserved: any) =>
      Effect.acquireRelease(
        reserved.executeUnprepared("set statement_timeout = 0", [], undefined),
        () =>
          reserved
            .executeUnprepared("reset statement_timeout", [], undefined)
            .pipe(Effect.ignore),
      ),
    );
    const lift = (statement: Effect.Effect<unknown, unknown>) =>
      Effect.flatMap(
        Effect.serviceOption(client.transactionService),
        (transaction) =>
          Option.isSome(transaction)
            ? statement
            : Effect.scoped(
                Effect.flatMap(connection, (reserved) =>
                  // The client runs a statement on the connection this service holds.
                  Effect.provideService(statement, client.transactionService, [
                    reserved,
                    0,
                  ]),
                ),
              ),
      );
    // The parts of a client that drizzle's session calls.
    const lifted = yield* drizzleOver(
      {
        unsafe: (text: string, params?: readonly unknown[]) => {
          const statement = client.unsafe(text, params);
          return Object.assign(lift(statement), {
            raw: lift(statement.raw),
            values: lift(statement.values),
            withoutTransform: lift(statement.withoutTransform),
          });
        },
        withTransaction: (effect: Effect.Effect<unknown, unknown, unknown>) =>
          client.withTransaction(
            Effect.andThen(
              client.unsafe("set local statement_timeout = 0"),
              effect,
            ),
          ),
      } as any,
      tables,
    );
    lifted.$client = client;
    return lifted;
  }) as Effect.Effect<any, unknown>;

/** Whether SQLite gave up waiting for another process's write. */
const isLockTimeout = (error: unknown) =>
  (error as { reason?: { _tag?: unknown } } | null)?.reason?._tag ===
  "LockTimeoutError";

const tableExists = (db: any, postgres: boolean, name: string) =>
  postgres
    ? (
        db.execute(
          sql`select 1 from information_schema.tables where table_schema = current_schema() and table_name = ${name}`,
        ) as Effect.Effect<{ rows: unknown[] }>
      ).pipe(Effect.map(({ rows }) => rows.length > 0))
    : (
        db.all(
          sql`select 1 from sqlite_master where type = 'table' and name = ${name}`,
        ) as Effect.Effect<unknown[]>
      ).pipe(Effect.map((rows) => rows.length > 0));

const appliedNames = (db: any, table: PatchTable) =>
  (
    db.select({ name: table.name }).from(table) as Effect.Effect<
      { name: string }[]
    >
  ).pipe(Effect.map((rows) => new Set(rows.map((row) => row.name))));

/** Runs one patch and records it, unless it returns `Patch.incomplete`. Resolves to whether it finished. */
const apply = (
  db: any,
  table: PatchTable,
  database: DatabaseHandle<any, any, any>,
  patch: Patch<any>,
) =>
  Effect.gen(function* () {
    const postgres = database.engine === "postgres";
    let entered = false;
    const attempt = (handle: any) =>
      Effect.gen(function* () {
        entered = true;
        const started = yield* Clock.currentTimeMillis;
        // Another runner may have recorded it since this one read the table: on
        // SQLite, whose write lock is the only turn, this check inside the
        // transaction keeps a second process from running it again.
        const recorded: unknown[] = yield* handle
          .select({ name: table.name })
          .from(table)
          .where(eq(table.name, patch.name));
        if (recorded.length > 0) return false;
        const result = yield* patch.run(handle);
        if (isIncomplete(result)) return result;
        const ended = yield* Clock.currentTimeMillis;
        yield* handle.insert(table).values({
          name: patch.name,
          appliedAt: new Date(ended),
          durationMs: ended - started,
        });
        return true;
      });
    const result = patch.transaction
      ? yield* runInTransaction(db, (tx) =>
          Effect.andThen(
            // The app's statement timeout would cut a long backfill short.
            postgres
              ? tx.execute(sql`set local statement_timeout = 0`)
              : Effect.void,
            attempt(tx),
          ),
        ).pipe(
          // Another process's transaction may outlast SQLite's busy timeout. Once the patch has begun it is never repeated.
          Effect.retry({
            while: (error) =>
              !entered && isLockTimeout(error)
                ? Effect.as(logWait, true)
                : Effect.succeed(false),
            schedule: Schedule.spaced(LOCK_WAIT),
          }),
        )
      : postgres
        ? yield* Effect.flatMap(withoutTimeout(db, database.tables), (lifted) =>
            Effect.provideService(attempt(lifted), database.Database, lifted),
          )
        : yield* attempt(db);
    if (isIncomplete(result)) {
      yield* Effect.logWarning(
        `patch ${patch.name}: incomplete, runs again next time: ${result.reason}`,
      );
      return false;
    }
    return result;
  }) as Effect.Effect<boolean, unknown, any>;

/**
 * Run the patches that have not run on this database yet, in the order of the
 * list, and record each in the patch table. Call it after `migrateDatabase`,
 * from the same program that migrates (a deploy step, or the app's layer).
 *
 * - A patch runs in a transaction that also records it: a failure undoes both,
 *   stops the run, and the patches after it do not run. With `transaction: false`
 *   the patch manages its own transactions and is recorded after it returns.
 * - On Postgres the app's `statementTimeout` does not apply to what a patch runs
 *   on the database it is given. A `db.$client` statement keeps it when the
 *   patch has `transaction: false`.
 * - `Patch.incomplete(reason)` records nothing, so the patch runs again next time.
 * - On Postgres one runner at a time holds an advisory lock, so two deploys that
 *   start together run each patch once. The lock takes one connection of the
 *   pool besides the patch's own, so `max: 1` is refused. SQLite has one writer:
 *   a second process waits for the first's transaction, however long, then
 *   finds the patch recorded and skips it. `transaction: false` patches have no
 *   such guard on SQLite.
 * - An applied name missing from the list fails the run: it is a renamed patch,
 *   which would run again. List the name in `retired` to delete a patch on purpose.
 *
 * The list is explicit and ordered, with no scan of the filesystem, so it works
 * from a bundle.
 *
 * @param database - A handle from `Brick.Database`. Its patch table (`patchTable`), or `brick_patches`, is created when missing.
 * @param patches - The patches, in the order they run.
 * @param options - `retired` and `dryRun`.
 * @returns The names that ran, or with `dryRun` the names that would.
 * @example
 * yield* migrateDatabase(database, "./drizzle");
 * yield* runPatches(database, [backfillSlugs, installRoles], { retired: ["2026-11-01 old fix"] });
 */
export const runPatches = <TDb, R = never>(
  database: DatabaseHandle<TDb, any, any>,
  patches: readonly Patch<R>[],
  options: RunPatchesOptions = {},
): Effect.Effect<string[], unknown, DatabaseService<TDb> | R> =>
  Effect.gen(function* () {
    const names = patches.map((patch) => patch.name);
    const duplicate = names.find((name, at) => names.indexOf(name) !== at);
    if (duplicate !== undefined)
      return yield* Effect.fail(
        new Error(
          `runPatches: the patch ${JSON.stringify(duplicate)} is in the list twice`,
        ),
      );
    const known = new Set([...names, ...(options.retired ?? [])]);
    const postgres = database.engine === "postgres";
    const table = tableOf(database);
    const db: any = yield* database.Database;
    const stray = (applied: Set<string>) => {
      const unlisted = [...applied].filter((name) => !known.has(name));
      return unlisted.length
        ? Effect.fail(
            new Error(
              `runPatches: the database has applied patches that are not in the list: ${unlisted.join(", ")}. A renamed patch would run again: restore its name. Delete a patch on purpose by listing its name in \`retired\`.`,
            ),
          )
        : Effect.void;
    };

    if (options.dryRun) {
      const applied = (yield* tableExists(db, postgres, getTableName(table)))
        ? yield* appliedNames(db, table)
        : new Set<string>();
      yield* stray(applied);
      return names.filter((name) => !applied.has(name));
    }

    // The pool's own count, since the host opens the pool of a database without a URL.
    if (
      postgres &&
      (yield* db.$client.poolStats as Effect.Effect<Pool.Stats>).max === 1
    )
      return yield* Effect.fail(
        new Error(
          "runPatches: a Postgres pool of one connection cannot hold the run's lock and run a patch; set `max` (`maxConnections` on a client you provide) to 2 or more",
        ),
      );
    const check = yield* BeforeSchemaChange;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        if (postgres) yield* lockRun(db);
        if (
          patches.length &&
          !(yield* tableExists(db, postgres, getTableName(table)))
        )
          yield* check(true);
        // Under the lock, so two runners never race to create it.
        yield* syncSchema([table], db);
        const applied = yield* appliedNames(db, table);
        yield* stray(applied);
        yield* check(patches.some(({ name }) => !applied.has(name)));
        const ran: string[] = [];
        for (const patch of patches) {
          if (applied.has(patch.name)) continue;
          yield* Effect.log(`patch ${patch.name}: running`);
          const finished = yield* apply(db, table, database, patch).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause))
                return Effect.failCause(cause);
              const error = Cause.squash(cause);
              return Effect.fail(
                new Error(
                  `patch ${JSON.stringify(patch.name)} failed and the patches after it did not run: ${error instanceof Error ? error.message : String(error)}`,
                  { cause: error },
                ),
              );
            }),
            Effect.withSpan(`patch ${patch.name}`, {
              attributes: { "brick.patch": patch.name },
            }),
          );
          if (finished) {
            yield* Effect.log(`patch ${patch.name}: done`);
            ran.push(patch.name);
          }
        }
        return ran;
      }),
    );
  }) as Effect.Effect<string[], unknown, DatabaseService<TDb> | R>;
