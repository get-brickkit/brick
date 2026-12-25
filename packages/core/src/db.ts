import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ConnectionOptions } from "node:tls";
import { Context, Effect, Layer, Option, Redacted } from "effect";
import { Duration } from "effect";
import type { Scope } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { SqlError, UnknownError } from "effect/sql/SqlError";
import { defineRelations } from "drizzle-orm";
import type {
  ExtractTablesFromSchema,
  ExtractTablesWithRelations,
} from "drizzle-orm";
import type { EffectSQLiteBunDatabase } from "drizzle-orm/effect-sqlite-bun";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import type { PgClient } from "@effect/sql-pg/PgClient";
import type { SqliteClient } from "@effect/sql-sqlite-bun/SqliteClient";
import { holdConfigs, readSetting, type Setting } from "./config";
import { customType, PgDialect } from "drizzle-orm/pg-core";
import { SQLiteDialect } from "drizzle-orm/sqlite-core";
import { pgTimestampTextFromUtcDate } from "drizzle-orm/pg-core/codecs";

/** Drizzle's Postgres database, with the client it runs on, as drizzle's own driver types it. */
type PostgresDb<TTables extends Record<string, unknown>> = EffectPgDatabase<
  RelationsOf<TTables>
> & { $client: Context.Service.Shape<typeof PgClient> };
/** Drizzle's SQLite database, with the client it runs on. */
type SQLiteDb<TTables extends Record<string, unknown>> =
  EffectSQLiteBunDatabase<RelationsOf<TTables>> & {
    $client: Context.Service.Shape<typeof SqliteClient>;
  };
/** The relations drizzle's `db.query` is typed with. */
export type RelationsOf<TTables extends Record<string, unknown>> =
  ExtractTablesWithRelations<{}, ExtractTablesFromSchema<TTables>>;

/** The `Database` service of one database: what `ctx.db` of its services is. */
export interface DatabaseService<TDb> {
  readonly "~brick/database": TDb;
}

/**
 * What `Brick.Database` returns: the tables, the `Database` service, and the
 * layer that connects it. `TClient` is what that layer needs: nothing, or the
 * `PostgresClient` of a database without a URL.
 */
export interface DatabaseHandle<
  TDb,
  TTables = Record<string, unknown>,
  TClient = never,
> {
  readonly kind: "brick-database";
  readonly tables: TTables;
  readonly engine: "sqlite" | "postgres";
  /** Its name in the app, and the folder `brick db` keeps its migrations in. */
  readonly name: string;
  /**
   * How `Brick.Database` was told to connect, with a `Config` it was given read:
   * for `brick db push`, which opens a connection of its own. Not enumerable, so
   * the URL's password does not travel with the handle into a log or a JSON body.
   * The `url` of a database without one is empty.
   */
  readonly connection: Effect.Effect<DatabaseConnection>;
  /** The service `ctx.db` is read from. Yield it to reach the same database outside an action. */
  readonly Database: Context.Service<DatabaseService<TDb>, TDb>;
  /** Opens the connection when first used and closes it with the app (`Brick.App`'s runtime). */
  readonly layer: Layer.Layer<DatabaseService<TDb>, SqlError, TClient>;
}

/** The Postgres client of the database named `TName`, which the host provides: see `HostedDatabase`. */
export interface PostgresClient<TName extends string> {
  readonly "~brick/postgres": TName;
}

/** A Postgres database without a URL: it runs on the client its host provides for `name`. */
export interface HostedDatabase<
  TName extends string,
  TDb,
  TTables = Record<string, unknown>,
> extends DatabaseHandle<TDb, TTables, PostgresClient<TName>> {
  readonly name: TName;
  /**
   * The key to provide the client under:
   * `Layer.effect(shop.Client)(PgClient.PgClient).pipe(Layer.provide(PgClient.layer({ url })))`.
   */
  readonly Client: Context.Service<PostgresClient<TName>, PgClient>;
}

/** Any database, whatever its engine. */
export type AnyDatabaseHandle = DatabaseHandle<any, any>;

/**
 * Whether a value is a database handle made by `Brick.Database`.
 *
 * @param value - Anything.
 * @returns `true` for a handle, narrowing its type.
 */
export function isDatabaseHandle(value: unknown): value is AnyDatabaseHandle {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    value.kind === "brick-database"
  );
}

/** The settings a database was defined with: its SQLite file or Postgres URL, and the engine's options. */
export type DatabaseConnection =
  | ({ engine: "sqlite"; filename: string } & SQLiteOptions)
  | ({ engine: "postgres"; url: string } & PostgresOptions);

/** What SQLite takes besides its file. */
export interface SQLiteOptions {
  /** Enforce foreign key constraints, by `PRAGMA foreign_keys` (default `true`). */
  foreignKeys?: boolean;
  /** Use the write-ahead log journal (default `true`). It does not apply to `":memory:"`. */
  wal?: boolean;
}

/** What Postgres takes besides its URL. */
export interface PostgresOptions {
  /** Encrypt the connection: `true`, or Node's TLS options (`{ rejectUnauthorized: false }`, a `ca`). A `sslmode` in the URL works too. */
  ssl?: boolean | ConnectionOptions;
  /** Most connections the pool opens. */
  max?: number;
  /** Fewest connections the pool keeps open. */
  min?: number;
  /** How long an idle connection stays open, as a Duration (`"30 seconds"`). */
  idleTimeout?: Duration.Input;
  /** How long a connection lives before the pool replaces it, as a Duration (`"30 minutes"`). */
  maxLifetime?: Duration.Input;
  /** How long opening a connection may take, as a Duration (`"10 seconds"`), to the millisecond (default 5 seconds). */
  connectTimeout?: Duration.Input;
  /** Cancel any statement that runs longer, as a Duration (`"30 seconds"`): the connection's `statement_timeout`, down to the millisecond. */
  statementTimeout?: Duration.Input;
  /** The name `pg_stat_activity.application_name` shows for these connections (default `"@effect/sql-pg"`). */
  applicationName?: string;
  /**
   * Cache prepared statements (default `true`). Turn it off behind a pooler in
   * transaction mode, such as Supabase's Supavisor on :6543.
   */
  prepare?: boolean;
}

type Tables = Record<string, unknown>;

/** What `createSQLiteDatabase` takes: `Brick.Database`'s SQLite options, and the file. */
export interface SQLiteDatabaseConfig<
  TTables extends Tables = Tables,
> extends SQLiteOptions {
  /** The database file, made with its folders when missing; `":memory:"` (the default) for tests. */
  filename?: string;
  /** The drizzle tables, so `db.query` knows them. */
  tables?: TTables;
}

/** What `createPostgresDatabase` takes: `Brick.Database`'s Postgres options, and the URL. */
export interface PostgresDatabaseConfig<
  TTables extends Tables = Tables,
> extends PostgresOptions {
  /** The connection URL, such as `postgresql://user:pass@host:5432/dbname`. */
  url: string;
  /** The drizzle tables, so `db.query` knows them. */
  tables?: TTables;
}

const driverError = (cause: unknown, driver: string) =>
  new SqlError({
    reason: new UnknownError({
      cause,
      message: `Brick: could not load the database driver; install ${driver}`,
    }),
  });

/**
 * What a database runs on: the client's module, and drizzle's session, codecs
 * and database for it. `drizzle-orm/effect-sqlite-bun` and
 * `drizzle-orm/effect-postgres` have these too, but import the client by name,
 * so a bundler fails on them when the client is not installed.
 *
 * `await import()` stands alone in a `try`: only there do Bun and esbuild let a
 * driver that is not installed fail at run time, and not in the build.
 */
const loadSQLite = /* @__PURE__ */ Effect.tryPromise({
  try: async () => {
    try {
      const client = await import("@effect/sql-sqlite-bun/SqliteClient");
      return {
        client,
        ...(await import("drizzle-orm/effect-sqlite-bun/session")),
        ...(await import("drizzle-orm/effect-sqlite-bun/codecs")),
        ...(await import("drizzle-orm/sqlite-core/effect")),
      };
    } catch (cause) {
      throw driverError(cause, "@effect/sql-sqlite-bun");
    }
  },
  catch: (error) => error as SqlError,
});

const loadPostgres = /* @__PURE__ */ Effect.tryPromise({
  try: async () => {
    try {
      const client = await import("@effect/sql-pg/PgClient");
      return {
        client,
        ...(await import("drizzle-orm/effect-postgres/session")),
        ...(await import("drizzle-orm/effect-postgres/codecs")),
        ...(await import("drizzle-orm/pg-core/effect")),
      };
    } catch (cause) {
      throw driverError(cause, "@effect/sql-pg");
    }
  },
  catch: (error) => error as SqlError,
});

/** Drizzle's logger that logs nothing. */
const logger = { logQuery: () => Effect.void };

/**
 * Open a SQLite database over drizzle's Effect driver, until the scope closes:
 * the file's folders are made, `PRAGMA foreign_keys` is set, and the journal is
 * the write-ahead log, unless `foreignKeys` or `wal` say otherwise. Needs
 * `@effect/sql-sqlite-bun`, loaded here and nowhere else.
 *
 * @param config - The `filename` (default `":memory:"`), `tables`, `foreignKeys` and `wal`.
 * @returns The drizzle database, whose queries are Effects.
 * @example
 * const db = yield* createSQLiteDatabase({ filename: "./data/app.db", tables: { pages } });
 * const rows = yield* db.select().from(pages);
 */
export function createSQLiteDatabase<
  const TTables extends Tables = Record<never, never>,
>(
  config: SQLiteDatabaseConfig<TTables> = {},
): Effect.Effect<SQLiteDb<TTables>, SqlError, Scope.Scope> {
  const filename = config.filename ?? ":memory:";
  return Effect.gen(function* () {
    const {
      client,
      EffectSQLiteBunSession,
      effectSQLiteBunCodecs,
      SQLiteEffectDatabase,
    } = yield* loadSQLite;
    if (filename !== ":memory:" && !filename.startsWith("file:")) {
      yield* Effect.try({
        try: () => mkdirSync(dirname(filename), { recursive: true }),
        catch: (cause) =>
          new SqlError({
            reason: new UnknownError({
              cause,
              message: `Brick: could not create the folder of the SQLite file ${filename}`,
            }),
          }),
      });
    }
    const context = yield* Layer.build(
      client.layer({ filename, disableWAL: config.wal === false }),
    );
    // The client holds one connection, so the pragma holds for every query.
    if (config.foreignKeys !== false)
      yield* Context.get(context, SqlClient).unsafe("PRAGMA foreign_keys = ON");
    const $client = Context.get(context, client.SqliteClient);
    const relations = defineRelations(config.tables ?? {}) as any;
    const dialect = new SQLiteDialect({ codecs: effectSQLiteBunCodecs });
    const session = new EffectSQLiteBunSession($client, dialect, relations, {
      logger,
    });
    return Object.assign(
      new SQLiteEffectDatabase(dialect, session, relations),
      { $client },
    ) as any;
  });
}

/**
 * Open a Postgres database over drizzle's Effect driver, until the scope
 * closes. Needs `@effect/sql-pg`, loaded here and nowhere else.
 *
 * @param config - The `url`, `tables`, and the connection's `ssl`, pool size (`max`, `min`), lifetimes (`idleTimeout`, `maxLifetime`, `connectTimeout`), `statementTimeout`, `applicationName` and `prepare`.
 * @returns The drizzle database, whose queries are Effects.
 * @example
 * const db = yield* createPostgresDatabase({ url: process.env.DATABASE_URL!, ssl: true, max: 10 });
 */
export function createPostgresDatabase<
  const TTables extends Tables = Record<never, never>,
>(
  config: PostgresDatabaseConfig<TTables>,
): Effect.Effect<PostgresDb<TTables>, SqlError, Scope.Scope> {
  return Effect.gen(function* () {
    const { client } = yield* loadPostgres;
    const context = yield* Layer.build(
      client.layer({
        url: Redacted.make(config.url),
        ...(config.ssl !== undefined && { ssl: config.ssl }),
        ...(config.max !== undefined && { maxConnections: config.max }),
        ...(config.min !== undefined && { minConnections: config.min }),
        ...(config.idleTimeout !== undefined && {
          idleTimeout: config.idleTimeout,
        }),
        ...(config.maxLifetime !== undefined && {
          connectionTTL: config.maxLifetime,
        }),
        ...(config.connectTimeout !== undefined && {
          connectTimeout: config.connectTimeout,
        }),
        ...(config.statementTimeout !== undefined && {
          startupParameters: {
            // Postgres rejects "Infinity" and whole milliseconds only: 0 turns the
            // timeout off, and a shorter wait is one millisecond, not none.
            statement_timeout: String(
              Math.max(
                0,
                Math.ceil(
                  Duration.isFinite(
                    Duration.fromInputUnsafe(config.statementTimeout),
                  )
                    ? Duration.toMillis(config.statementTimeout)
                    : 0,
                ),
              ),
            ),
          },
        }),
        ...(config.applicationName !== undefined && {
          applicationName: config.applicationName,
        }),
        ...(config.prepare !== undefined && { prepare: config.prepare }),
      }),
    );
    return yield* drizzleOver(
      Context.get(context, client.PgClient),
      config.tables ?? {},
    );
  });
}

const postgresOptionKeys = [
  "ssl",
  "max",
  "min",
  "idleTimeout",
  "maxLifetime",
  "connectTimeout",
  "statementTimeout",
  "applicationName",
  "prepare",
] as const satisfies readonly (keyof PostgresOptions)[];

const postgresOptionsOf = (config: PostgresOptions): PostgresOptions =>
  Object.fromEntries(postgresOptionKeys.map((key) => [key, config[key]]));

/** The key of the client that the host provides for the database `name`. */
const clientOf = <TName extends string>(name: TName) =>
  Context.Service<PostgresClient<TName>, PgClient>(
    `@brickkit/core/PostgresClient/${name}`,
  );

/** A drizzle database over a Postgres client that is open already. */
export const drizzleOver = (
  $client: PgClient,
  tables: Tables,
): Effect.Effect<any, SqlError> =>
  Effect.map(
    loadPostgres,
    ({ EffectPgSession, effectPgCodecs, PgEffectDatabase }) => {
      const relations = defineRelations(tables) as any;
      const dialect = new PgDialect({ codecs: effectPgCodecs });
      const session = new EffectPgSession($client, dialect, relations, {
        logger,
      });
      return Object.assign(new PgEffectDatabase(dialect, session, relations), {
        $client,
      });
    },
  );

/** The drizzle database over the client the host provided. */
const openHosted = (
  name: string,
  tables: Tables,
): Effect.Effect<any, SqlError, PostgresClient<string>> =>
  Effect.gen(function* () {
    const client = yield* Effect.serviceOption(clientOf(name));
    if (Option.isNone(client))
      return yield* Effect.die(
        new Error(
          `Brick: the database "${name}" has no URL, and nothing provides its Postgres client. Serve the app with Brick's \`layer\` and provide the \`Client\` of the database there, or give Brick.Database a \`postgres\` URL.`,
        ),
      );
    return yield* drizzleOver(client.value, tables);
  });

let databases = 0;

/**
 * Declare a database over drizzle's Effect drivers. Queries are Effects:
 * `yield* ctx.db.select().from(tables.pages)`, and `ctx.db.$client` is the
 * `@effect/sql` client they run on. SQLite needs `@effect/sql-sqlite-bun`
 * and Postgres `@effect/sql-pg`, loaded only for the engine in use. Nothing
 * connects until the layer is built, so defining one has no side effects.
 *
 * `sqlite` and `postgres` take the text or an Effect `Config`:
 * `postgres: Config.Redacted("DATABASE_URL")`. It is read when the app opens the
 * database, from the app's `ConfigProvider`, and checked when the app starts.
 *
 * With `engine: "postgres"` and no URL, the database runs on the Postgres client
 * its host provides under the handle's `Client`, which `layer()` then requires.
 *
 * @param name - Tells the databases of an app apart, and names the folder that `brick db` keeps this one's migrations in: a database that changes its name leaves its migrations behind.
 * @param config - The drizzle `tables`, and the SQLite file (`":memory:"` for tests) or the Postgres URL, with the engine's options: `foreignKeys` and `wal` for SQLite; `ssl`, `max`, `min`, `idleTimeout`, `maxLifetime`, `connectTimeout`, `statementTimeout`, `applicationName` and `prepare` for Postgres.
 */
export function Database<const TTables extends Record<string, unknown>>(
  name: string,
  config: {
    tables: TTables;
    sqlite: Setting;
  } & SQLiteOptions,
): DatabaseHandle<SQLiteDb<TTables>, TTables>;
export function Database<const TTables extends Record<string, unknown>>(
  name: string,
  config: {
    tables: TTables;
    postgres: Setting;
  } & PostgresOptions,
): DatabaseHandle<PostgresDb<TTables>, TTables>;
export function Database<
  const TName extends string,
  const TTables extends Record<string, unknown>,
>(
  name: TName,
  config: {
    tables: TTables;
    engine: "postgres";
  },
): HostedDatabase<TName, PostgresDb<TTables>, TTables>;
export function Database(
  name: string,
  config: { tables: Tables } & (
    | ({ sqlite: Setting } & SQLiteOptions)
    | ({ postgres: Setting } & PostgresOptions)
    | { engine: "postgres" }
  ),
): DatabaseHandle<any, any, any> {
  if (typeof name !== "string" || !name)
    throw new Error(
      `Brick: a database needs its name first, which is also the folder of its migrations: Brick.Database("main", { ... })`,
    );
  const service = Context.Service<DatabaseService<any>, any>(
    `@brickkit/core/Database/${++databases}`,
  );
  const { tables } = config;
  if ("engine" in config)
    return Object.defineProperty(
      {
        kind: "brick-database",
        name,
        tables,
        engine: config.engine,
        Database: service,
        Client: clientOf(name),
        layer: Layer.effect(service)(openHosted(name, tables)),
      },
      "connection",
      { value: Effect.succeed({ engine: config.engine, url: "" }) },
    ) as unknown as DatabaseHandle<any, any, any>;
  const given = "sqlite" in config ? config.sqlite : config.postgres;
  // A `Config` that cannot be read is a mistake in the setup, not an error of the database.
  const connection = Effect.map(
    Effect.orDie(readSetting(given)),
    (text): DatabaseConnection =>
      "sqlite" in config
        ? {
            engine: "sqlite",
            filename: text,
            foreignKeys: config.foreignKeys,
            wal: config.wal,
          }
        : { engine: "postgres", url: text, ...postgresOptionsOf(config) },
  );
  const open = Effect.flatMap(
    connection,
    (settings) =>
      (settings.engine === "sqlite"
        ? createSQLiteDatabase({ ...settings, tables })
        : createPostgresDatabase({ ...settings, tables })) as Effect.Effect<
        any,
        SqlError,
        Scope.Scope
      >,
  );
  return Object.defineProperty(
    holdConfigs(
      {
        kind: "brick-database",
        name,
        tables,
        engine: "sqlite" in config ? "sqlite" : "postgres",
        Database: service,
        layer: Layer.effect(service)(open),
      },
      [given],
    ),
    "connection",
    { value: connection },
  ) as unknown as DatabaseHandle<any, any>;
}

const utcText = /* @__PURE__ */ pgTimestampTextFromUtcDate(true);

function readTimestamptz(value: Date): string {
  if (Number.isNaN(value.getTime()))
    throw new Error(
      "timestamptzText cannot read infinity or -infinity: the driver reads both as an invalid Date. Select the column cast to text, or leave those rows out.",
    );
  return utcText(value);
}

const jsonTimestamp =
  /^(\d{4,})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?([+-])(\d\d)(?::(\d\d))?(?::(\d\d))?( BC)?$/;

/** A timestamp as PostgreSQL writes it in JSON, which `Date` cannot parse for a BC year, a five-digit year or an offset in seconds. */
function dateFromJson(value: string): Date {
  const parts = jsonTimestamp.exec(value);
  if (!parts) return new Date(Number.NaN);
  const [, year, month, day, hour, minute, second, fraction = "", sign] = parts;
  const offset =
    (Number(parts[9]) * 3600 +
      Number(parts[10] ?? 0) * 60 +
      Number(parts[11] ?? 0)) *
    1000;
  const date = new Date(0);
  date.setUTCFullYear(
    parts[12] ? 1 - Number(year) : Number(year),
    Number(month) - 1,
    Number(day),
  );
  date.setUTCHours(
    Number(hour),
    Number(minute),
    Number(second),
    Number(fraction.slice(0, 3).padEnd(3, "0")),
  );
  const time = date.getTime() - (sign === "+" ? offset : -offset);
  // The driver drops microseconds toward 2000-01-01 (PostgreSQL's epoch), so before it they round up.
  return new Date(
    /[1-9]/.test(fraction.slice(3)) && time < Date.UTC(2000, 0, 1)
      ? time + 1
      : time,
  );
}

/**
 * A `timestamp with time zone` column read as text. Drizzle's own
 * `timestamp(name, { mode: "string", withTimezone: true })` throws a defect on
 * every non-null read through the Effect driver, because the driver hands the
 * value over as a `Date` and drops the offset. This column takes that `Date` and
 * gives it back as PostgreSQL would write it in UTC (`2026-12-01 10:11:12.123+00`).
 *
 * Writes go to the server as given, with their offset and every digit
 * (`"2026-12-01 15:41:12.123456+05:30"`). Reads are the same instant in UTC, cut
 * to the millisecond, as drizzle's `timestamp` string mode is. For a default use
 * `.default(sql`now()`)`. The server takes `infinity` and `-infinity` as given,
 * but the driver reads them as an invalid `Date` that cannot say which it was,
 * so reading one fails with an error that says so: cast the column to text in
 * SQL (`"at"::text`) or leave those rows out.
 *
 * @param name - The column's name in the table.
 * @param config - `precision`: the fractional-second digits the column keeps, `0` to `6`.
 * @example
 * const calls = pgTable("calls", { startedAt: timestamptzText("started_at").notNull() });
 */
export const timestamptzText = customType<{
  data: string;
  driverData: string;
  driverOutput: Date;
  jsonData: string;
  config: { precision?: number };
}>({
  dataType: (config) =>
    config?.precision === undefined
      ? "timestamp with time zone"
      : `timestamp(${config.precision}) with time zone`,
  toDriver: (value) => value,
  fromDriver: readTimestamptz,
  // Relational queries (`with`) read through JSON, where it is `2026-12-01T10:11:12.123456+00:00`.
  fromJson: (value) => readTimestamptz(dateFromJson(value)),
});
