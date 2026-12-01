import postgres, { type Sql } from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

export interface PostgresDatabaseConfig<
  TSchema extends Record<string, unknown> = Record<string, unknown>,
> {
  /** Existing postgres-js client. Connection options are ignored; the caller owns its lifecycle. */
  client?: Sql;
  /** Database connection URL (e.g. postgresql://user:pass@host:5432/dbname) */
  url?: string;
  /** Connection string alias */
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean | "require" | "allow" | "prefer" | "verify-full";
  max?: number;
  /** Milliseconds an idle connection stays open before the pool closes it. postgres-js counts whole seconds, so this rounds up to the next second. */
  idleTimeout?: number;
  /** Milliseconds a connection lives before the pool replaces it. Rounds up to the next second. */
  maxLifetime?: number;
  /** Milliseconds opening a connection may take. Rounds up to the next second. */
  connectTimeout?: number;
  /** Milliseconds after which the server cancels a statement (`statement_timeout`). `Infinity` is none. Migrations ignore it. */
  statementTimeout?: number;
  /** The name `pg_stat_activity.application_name` shows for these connections. */
  applicationName?: string;
  /**
   * Disable prepared statements (required for transaction-mode poolers such
   * as Supabase's Supavisor on :6543, which cannot hold named prepared
   * statements across transactions).
   */
  prepare?: boolean;
  /** Optional Drizzle schema for relational queries */
  schema?: TSchema;
  /** Custom schema name for Encore-style isolated schemas */
  schemaName?: string;
}

/** Milliseconds as a whole number, never rounded down to none; `0` for none, which is what `Infinity` means. */
const wholeMs = (ms: number) =>
  Number.isFinite(ms) && ms > 0 ? Math.ceil(ms) : 0;

/** postgres-js takes timeouts in whole seconds, and `0` for none. */
const seconds = (ms: number | undefined) =>
  ms === undefined ? undefined : Math.ceil(wholeMs(ms) / 1000);

export type PostgresDatabase<
  _TSchema extends Record<string, unknown> = Record<string, unknown>,
> = any;

/**
 * Creates a PostgreSQL Drizzle instance using postgres-js.
 * Static imports so bundlers (Nitro/Rollup) trace and ship the driver.
 * `bun:sqlite` stays lazy in `sqlite.ts` since it only exists under Bun.
 */
export function createPostgresDatabase<
  TSchema extends Record<string, unknown> = Record<string, unknown>,
>(config: PostgresDatabaseConfig<TSchema> = {}): PostgresDatabase<TSchema> {
  const connectionUrl =
    config.url ??
    config.connectionString ??
    (typeof process !== "undefined" ? process.env?.DATABASE_URL : undefined);

  const options = {
    max: config.max,
    prepare: config.prepare,
    ssl: config.ssl,
    idle_timeout: seconds(config.idleTimeout),
    max_lifetime: seconds(config.maxLifetime),
    connect_timeout: seconds(config.connectTimeout),
    connection: {
      ...(config.applicationName !== undefined && {
        application_name: config.applicationName,
      }),
      ...(config.statementTimeout !== undefined && {
        statement_timeout: wholeMs(config.statementTimeout),
      }),
    },
  };

  const client =
    config.client ??
    (connectionUrl
      ? postgres(connectionUrl, options)
      : postgres({
          host: config.host ?? "localhost",
          port: config.port ?? 5432,
          user: config.user,
          password: config.password,
          database: config.database,
          ...options,
        }));

  return drizzle(client, {
    schema: config.schema,
    ...(config.schemaName ? { schemaFilter: [config.schemaName] } : {}),
  });
}
