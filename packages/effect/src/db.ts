import { Context, Effect, Layer, Redacted } from "effect";
import { SqlError, UnknownError } from "effect/sql/SqlError";
import { defineRelations } from "drizzle-orm";
import type {
  ExtractTablesFromSchema,
  ExtractTablesWithRelations,
} from "drizzle-orm";
import type { EffectSQLiteBunDatabase } from "drizzle-orm/effect-sqlite-bun";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";

type RelationsOf<TTables extends Record<string, unknown>> =
  ExtractTablesWithRelations<{}, ExtractTablesFromSchema<TTables>>;

/** The `Database` service of one database: what `ctx.db` of its services is. */
export interface DatabaseService<TDb> {
  readonly "~brick/database": TDb;
}

/** What `defineDatabase` returns: the tables, the `Database` service, and the layer that connects it. */
export interface DatabaseHandle<TDb, TTables = Record<string, unknown>> {
  readonly tables: TTables;
  readonly engine: "sqlite" | "postgres";
  /** The service `ctx.db` is read from. Yield it to reach the same database outside an action. */
  readonly Database: Context.Service<DatabaseService<TDb>, TDb>;
  /** Opens the connection when first used and closes it with the app (`brick`'s runtime). */
  readonly layer: Layer.Layer<DatabaseService<TDb>, SqlError>;
}

/** Any database, whatever its engine. */
export type AnyDatabaseHandle = DatabaseHandle<any, any>;

let databases = 0;

/**
 * Declare a database over drizzle's Effect drivers. Queries are Effects:
 * `yield* ctx.db.select().from(tables.pages)`. SQLite needs `@effect/sql-sqlite-bun`
 * and Postgres `@effect/sql-pg`, loaded only for the engine in use.
 *
 * @param config - The drizzle `tables`, and the SQLite file (`":memory:"` for tests) or the Postgres URL.
 */
export function defineDatabase<
  const TTables extends Record<string, unknown>,
>(config: {
  tables: TTables;
  sqlite: string;
}): DatabaseHandle<EffectSQLiteBunDatabase<RelationsOf<TTables>>, TTables>;
export function defineDatabase<
  const TTables extends Record<string, unknown>,
>(config: {
  tables: TTables;
  postgres: string;
}): DatabaseHandle<EffectPgDatabase<RelationsOf<TTables>>, TTables>;
export function defineDatabase(
  config: { tables: Record<string, unknown> } & (
    | { sqlite: string }
    | { postgres: string }
  ),
): DatabaseHandle<any, any> {
  const Database = Context.Service<DatabaseService<any>, any>(
    `@brickkit/effect/Database/${++databases}`,
  );
  const relations = defineRelations(config.tables);
  const driver =
    "sqlite" in config ? "@effect/sql-sqlite-bun" : "@effect/sql-pg";
  const layer = Layer.unwrap(
    Effect.tryPromise({
      try: async () => {
        if ("sqlite" in config) {
          const [client, drizzle] = await Promise.all([
            import("@effect/sql-sqlite-bun/SqliteClient"),
            import("drizzle-orm/effect-sqlite-bun"),
          ]);
          return Layer.effect(Database)(
            drizzle.makeWithDefaults({ relations }),
          ).pipe(Layer.provide(client.layer({ filename: config.sqlite })));
        }
        const [client, drizzle] = await Promise.all([
          import("@effect/sql-pg/PgClient"),
          import("drizzle-orm/effect-postgres"),
        ]);
        return Layer.effect(Database)(
          drizzle.makeWithDefaults({ relations }),
        ).pipe(
          Layer.provide(client.layer({ url: Redacted.make(config.postgres) })),
        );
      },
      catch: (cause) =>
        new SqlError({
          reason: new UnknownError({
            cause,
            message: `Brick: could not load the database driver; install ${driver}`,
          }),
        }),
    }),
  );
  return {
    tables: config.tables,
    engine: "sqlite" in config ? "sqlite" : "postgres",
    Database,
    layer,
  };
}
