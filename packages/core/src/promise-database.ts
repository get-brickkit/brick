import { Clock, Context, Effect, Option } from "effect";
import { BeginTransaction, SafeIntegers } from "effect/sql/SqlClient";
import type { SqlClient } from "effect/sql/SqlClient";
import {
  defineRelations,
  NoopLogger,
  type AnyRelations,
  type Query,
} from "drizzle-orm";
import {
  PgAsyncDatabase,
  PgAsyncPreparedQuery,
  PgAsyncSession,
  PgAsyncTransaction,
} from "drizzle-orm/pg-core/async";
import type { PgDialect, PgTransactionConfig } from "drizzle-orm/pg-core";
import {
  SQLiteAsyncDatabase,
  SQLiteAsyncPreparedQuery,
  SQLiteAsyncSession,
  SQLiteAsyncTransaction,
} from "drizzle-orm/sqlite-core/async";
import type {
  SQLiteDialect,
  SQLiteTransactionConfig,
} from "drizzle-orm/sqlite-core";
import type { EffectPgQueryResultHKT } from "drizzle-orm/effect-postgres";
import type { PgClient } from "@effect/sql-pg/PgClient";
import type { DatabaseHandle, RelationsOf } from "./db";
import { liveClock } from "./events/unref";

/** Runs an Effect as a promise, in the services it was made with: the open transaction is one of them. */
type Run = <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;

/**
 * Fails `effect` after 10 seconds, unless `ready` says that it has its
 * connection by then. A promise carries no transaction, so a query that waits
 * for the transaction around it cannot be told from one that waits its turn,
 * and it would hold up every other query forever. The limit is longer than the
 * 5 seconds after which Postgres's own connect and SQLite's file lock give up.
 */
const limitWait = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  ready = () => false,
): Effect.Effect<A, E | Error, R> =>
  Effect.raceFirst(
    effect,
    Effect.sleep("10 seconds").pipe(
      Effect.provideService(Clock.Clock, liveClock),
      Effect.andThen(
        Effect.suspend(() =>
          ready()
            ? Effect.never
            : Effect.fail(
                new Error(
                  "Brick.PromiseDatabase: no connection was free for 10 seconds, most likely because open transactions hold them all (SQLite has one, a Postgres pool has `max`). Inside runInTransaction, yield Brick.PromiseDatabase there, so that it joins. Inside a `transaction` callback, query the `tx` that it receives.",
                ),
              ),
        ),
      ),
    ),
  );

/** Runs `effect` on one connection of `client`: the open transaction's, or one it waits for no longer than the limit. */
const onConnection = <A, E>(
  client: SqlClient,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, unknown> =>
  Effect.flatMap(
    Effect.serviceOption(client.transactionService),
    Option.match({
      onSome: (): Effect.Effect<A, unknown> => effect,
      onNone: () =>
        Effect.scoped(
          Effect.flatMap(limitWait(client.reserve), (connection) =>
            Effect.provideService(effect, client.transactionService, [
              // SQLite's client asks its connection, and refuses one with no `BEGIN`.
              Object.assign(Object.create(connection), {
                isTransaction: () => true,
              }),
              0,
            ]),
          ),
        ),
    }),
  );

/** Runs `use` in a transaction of `client`, or in a savepoint when `run` is in one already. */
const inTransaction = <A>(
  client: SqlClient,
  run: Run,
  use: (run: Run) => Promise<A>,
  begin?: string,
): Promise<A> => {
  let started = false;
  return run(
    limitWait(
      client.withTransaction(
        Effect.contextWith((context: Context.Context<never>) =>
          Effect.tryPromise({
            try: () => {
              started = true;
              return use(Effect.runPromiseWith(context));
            },
            catch: (error) => error,
          }),
        ),
      ),
      () => started,
    ).pipe(Effect.provideService(BeginTransaction, begin)),
  );
};

class PgPromiseSession extends PgAsyncSession<
  EffectPgQueryResultHKT,
  AnyRelations
> {
  constructor(
    readonly client: SqlClient,
    readonly runEffect: Run,
    readonly pgDialect: PgDialect,
    readonly relations: AnyRelations,
  ) {
    super(pgDialect);
  }
  prepareQuery(
    query: Query,
    mode: "arrays" | "objects" | "raw" | "call",
    _name: string | boolean,
    mapper?: (rows: any[]) => any,
  ): PgAsyncPreparedQuery<any> {
    return new PgAsyncPreparedQuery(
      (params) => {
        const statement = this.client.unsafe(query.sql, params);
        const run = (effect: Effect.Effect<unknown, unknown>) =>
          this.runEffect(onConnection(this.client, effect));
        if (mode === "arrays") return run(statement.values);
        if (mode === "raw") return run(statement.raw);
        return run(statement.withoutTransform);
      },
      query,
      mapper,
      mode,
      new NoopLogger(),
      undefined,
    );
  }
  transaction<T>(
    use: (tx: PgPromiseTransaction) => Promise<T>,
    config?: PgTransactionConfig,
  ): Promise<T> {
    return inTransaction(this.client, this.runEffect, async (run) => {
      const { client, pgDialect, relations } = this;
      const tx = new PgPromiseTransaction(
        pgDialect,
        new PgPromiseSession(client, run, pgDialect, relations),
        relations,
        0,
        false,
      );
      if (config) await tx.setTransaction(config);
      return use(tx);
    });
  }
}

class PgPromiseTransaction extends PgAsyncTransaction<
  EffectPgQueryResultHKT,
  AnyRelations
> {
  transaction<T>(use: (tx: PgPromiseTransaction) => Promise<T>): Promise<T> {
    return this._.session.transaction(use);
  }
}

/**
 * What a write without `returning` gives on SQLite, as `bun:sqlite` reports it.
 * A `type`, not an `interface`: an app's declarations write it out, as it has no public name.
 */
type SQLiteWritten = {
  /** How many rows the write changed. */
  readonly changes: number;
  readonly lastInsertRowid: number;
};

class SQLitePromiseSession extends SQLiteAsyncSession<
  "async",
  SQLiteWritten,
  AnyRelations
> {
  constructor(
    readonly client: SqlClient,
    readonly runEffect: Run,
    dialect: SQLiteDialect,
    readonly relations: AnyRelations,
  ) {
    super(dialect, "async");
  }
  prepareQuery(
    query: Query,
    mode: "arrays" | "objects" | "raw",
    _prepare: boolean,
    method?: "run" | "all" | "get" | "values",
    mapper?: (rows: any[]) => any,
  ): SQLiteAsyncPreparedQuery<any> {
    const { client } = this;
    const run = <A, E>(effect: Effect.Effect<A, E>) =>
      this.runEffect(onConnection(client, effect));
    const rows = (params: unknown[]) => {
      const statement = client.unsafe(query.sql, params);
      return run(
        (mode === "arrays"
          ? statement.values
          : statement.withoutTransform
        ).pipe(Effect.provideService(SafeIntegers, mapper !== undefined)),
      );
    };
    return new SQLiteAsyncPreparedQuery(
      "async",
      method,
      {
        all: rows,
        get: (params) => rows(params).then(([row]) => row),
        run: (params) =>
          run(
            Effect.andThen(
              client.unsafe(query.sql, params).raw,
              Effect.map(
                client.unsafe<SQLiteWritten>(
                  "select changes() as changes, last_insert_rowid() as lastInsertRowid",
                ).withoutTransform,
                ([written]) => written,
              ),
            ),
          ),
      },
      query,
      mapper,
      mode,
      new NoopLogger(),
      undefined,
    );
  }
  transaction<T>(
    use: (tx: SQLitePromiseTransaction) => Promise<T>,
    config?: SQLiteTransactionConfig,
  ): Promise<T> {
    return inTransaction(
      this.client,
      this.runEffect,
      (run) => {
        const { client, dialect, relations } = this;
        return use(
          new SQLitePromiseTransaction(
            "async",
            dialect,
            new SQLitePromiseSession(client, run, dialect, relations),
            relations,
          ),
        );
      },
      config?.behavior && `BEGIN ${config.behavior}`,
    );
  }
}

class SQLitePromiseTransaction extends SQLiteAsyncTransaction<
  "async",
  SQLiteWritten,
  AnyRelations
> {
  override transaction<T>(
    use: (tx: SQLitePromiseTransaction) => Promise<T>,
  ): Promise<T> {
    return this._.session.transaction(use);
  }
}

/**
 * The type of what `Brick.PromiseDatabase` returns, with the tables of the
 * database: `Brick.PromiseDatabase<typeof shopDb>`.
 */
export type PromiseDatabase<TDatabase extends DatabaseHandle<any, any, any>> =
  TDatabase extends DatabaseHandle<
    infer TDb,
    infer TTables extends Record<string, unknown>,
    any
  >
    ? TDb extends { $client: PgClient }
      ? PgAsyncDatabase<EffectPgQueryResultHKT, RelationsOf<TTables>>
      : SQLiteAsyncDatabase<"async", SQLiteWritten, RelationsOf<TTables>>
    : never;

/**
 * The same database for code that awaits its queries, such as Better Auth's
 * Drizzle adapter: a Drizzle database whose queries and `transaction` return
 * promises. It runs on the connections that `database` has open, so it opens
 * none of its own, and its queries fail once the app has stopped.
 *
 * Where you yield it decides the transaction. Inside `runInTransaction` its
 * queries join that transaction, a `transaction` of its own is a savepoint of
 * it, and both fail after it ends. Yielded anywhere else, such as in a layer, it
 * joins none: its queries commit on their own, even when an action calls it
 * inside a transaction. There they need a second connection, which SQLite never
 * has and a busy Postgres pool may not have, so yield it inside the transaction
 * instead. A query that gets no connection within 10 seconds fails.
 *
 * @param database - A handle that `Brick.Database` returned.
 * @returns An Effect of the Drizzle database. It needs the handle's `Database`, which the app provides.
 * @example
 * const AuthLive = Layer.effect(Auth)(
 *   Effect.map(Brick.PromiseDatabase(shopDb), (db) =>
 *     betterAuth({ database: drizzleAdapter(db, { provider: "pg", schema }) }),
 *   ),
 * ).pipe(Layer.provide(shopDb.layer));
 */
export const PromiseDatabase = <
  TDatabase extends DatabaseHandle<any, any, any>,
>(
  database: TDatabase,
): Effect.Effect<
  PromiseDatabase<TDatabase>,
  never,
  Context.Service.Identifier<TDatabase["Database"]>
> =>
  Effect.gen(function* () {
    // The dialect holds the codecs that read values the way the client returns them.
    const { $client, dialect } = yield* database.Database;
    const run: Run = Effect.runPromiseWith(yield* Effect.context<never>());
    const relations: AnyRelations = defineRelations(database.tables) as any;
    return database.engine === "postgres"
      ? new PgAsyncDatabase(
          dialect,
          new PgPromiseSession($client, run, dialect, relations),
          relations,
        )
      : new SQLiteAsyncDatabase(
          "async",
          dialect,
          new SQLitePromiseSession($client, run, dialect, relations),
          relations,
        );
  }) as Effect.Effect<any, never, any>;
