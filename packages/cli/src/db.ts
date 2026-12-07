import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BrickApp } from "@brickkit/core";
import type { Hint, MissingHint } from "drizzle-kit/api-postgres";

/**
 * A drizzle table. The CLI holds no copy of drizzle-orm, so it reads a table by
 * the `Symbol.for` keys drizzle sets on it, as drizzle-kit does.
 */
type Table = object;

const TABLE_NAME = Symbol.for("drizzle:Name");
const TABLE_SCHEMA = Symbol.for("drizzle:Schema");
const TABLE_COLUMNS = Symbol.for("drizzle:Columns");
const ENTITY_KIND = Symbol.for("drizzle:entityKind");
const EXTRA_CONFIG = Symbol.for("drizzle:ExtraConfigBuilder");

interface Column {
  name: string;
  isUnique?: boolean;
  uniqueName?: string;
  enum?: unknown;
}

const tableName = (table: Table) =>
  (table as Record<symbol, string>)[TABLE_NAME]!;

const tableNamespace = (table: Table) =>
  (table as Record<symbol, string | undefined>)[TABLE_SCHEMA];

const columnsOf = (table: Table) =>
  Object.values(
    (table as Record<symbol, Record<string, Column>>)[TABLE_COLUMNS]!,
  );

/** How `defineDatabase` was told to connect: its SQLite file or Postgres URL, and the engine's options. */
type DatabaseConnection =
  | { engine: "sqlite"; filename: string; foreignKeys?: boolean; wal?: boolean }
  | {
      engine: "postgres";
      url: string;
      ssl?: boolean | object;
      max?: number;
      prepare?: boolean;
    };

/** What an `@brickkit/core` `defineDatabase` handle offers the CLI. */
interface DatabaseHandle {
  name?: string;
  engine: "sqlite" | "postgres";
  tables: Record<string, unknown>;
  connection: DatabaseConnection;
}

/** A database the app's services use, with every table Brick knows on it. */
export interface AppDatabase {
  /** `defineDatabase({ name })`, else the first service that uses it. */
  name: string;
  engine: "sqlite" | "postgres";
  /** What `migrate` and `push` connect with, as `defineDatabase` was given it. */
  connection: DatabaseConnection;
  tables: Table[];
}

const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && TABLE_NAME in value;

/**
 * drizzle 1.0 leaves a `.unique()` column unnamed, and drizzle-kit 1.0 would
 * name its Postgres constraint `<table>_<column>_key`. Name it as Brick 0.16's
 * drizzle-kit did, `<table>_<column>_unique`, so a database it built sees no change.
 */
function nameUniqueColumns(table: Table): void {
  for (const column of columnsOf(table))
    if (column.isUnique && !column.uniqueName)
      column.uniqueName = `${tableName(table)}_${column.name}_unique`;
}

/** drizzle's `uniqueIndex(name).on(column)`, by its entity kind, as the CLI holds no drizzle-orm. */
class SqliteUniqueIndex {
  static readonly [ENTITY_KIND] = "SQLiteIndexBuilder";
  constructor(readonly column: Column) {}
  build(table: Table) {
    const { column } = this;
    const config = { name: column.uniqueName, columns: [column], unique: true };
    return { config: { ...config, table }, isNameExplicit: true };
  }
}

/**
 * Brick 0.16's drizzle-kit made a SQLite `.unique()` column a unique index, and
 * drizzle-kit 1.0 makes it a table constraint: moving an index to a constraint
 * rebuilds the table, then fails on a DROP INDEX. Hand drizzle-kit the index.
 */
function uniqueColumnsAsIndexes(table: Table): void {
  const unique = columnsOf(table).filter((column) => column.isUnique);
  if (!unique.length) return;
  type Extra = (columns: unknown) => object | undefined;
  const slots = table as Record<symbol, Extra | undefined>;
  const extra = slots[EXTRA_CONFIG];
  for (const column of unique) column.isUnique = false;
  slots[EXTRA_CONFIG] = (columns) => {
    const config = extra?.(columns) ?? [];
    return [
      ...(Array.isArray(config) ? config.flat(1) : Object.values(config)),
      ...unique.map((column) => new SqliteUniqueIndex(column)),
    ];
  };
}

/**
 * The app's databases and their tables: those passed to `defineDatabase`
 * (outbox tables included), resource tables, and the tables plugins own.
 * Throws when two handles share a name, since the name picks the migrations folder.
 */
export function appDatabases(app: BrickApp): AppDatabase[] {
  const found = new Map<
    unknown,
    {
      name: string;
      services: number;
      tables: Set<Table>;
      handle: DatabaseHandle;
    }
  >();
  for (const service of app.definition.services as any[]) {
    const database: DatabaseHandle | undefined = service.database;
    if (!database) continue;
    let entry = found.get(database);
    if (!entry) {
      entry = {
        name: database.name ?? service.name,
        services: 0,
        tables: new Set(),
        handle: database,
      };
      found.set(database, entry);
    }
    entry.services++;
    // By table object: same-named tables in different Postgres schemas both count.
    const own: unknown[] = service
      .listResources()
      .map((resource: { table: unknown }) => resource.table);
    for (const table of [...Object.values(database.tables), ...own]) {
      if (!isTable(table)) continue;
      nameUniqueColumns(table);
      if (database.engine === "sqlite") uniqueColumnsAsIndexes(table);
      entry.tables.add(table);
    }
  }
  const databases = [...found.values()].filter(
    (entry) => entry.tables.size > 0,
  );
  const names = new Set<string>();
  for (const entry of databases) {
    if (entry.handle.name === undefined && entry.services > 1)
      throw new Error(
        `Brick: services share a database without a name, so its migrations folder would follow service order; give it \`defineDatabase({ name })\`.`,
      );
    if (names.has(entry.name))
      throw new Error(
        `Brick: two databases are named "${entry.name}"; give each \`defineDatabase({ name })\` its own name, or share one handle between the services.`,
      );
    names.add(entry.name);
  }
  return databases.map((entry) => ({
    name: entry.name,
    engine: entry.handle.engine,
    connection: entry.handle.connection,
    tables: [...entry.tables],
  }));
}

export interface DbCommandOptions {
  /** Migrations folder; each database writes to its own `<out>/<name>` subfolder. */
  out: string;
  /** `generate`: the migration's name. */
  name?: string;
  /** `push`: apply changes that drop data. */
  force?: boolean;
}

/** Run `brick db generate|migrate|push` against every database of the app. */
export async function runDbCommand(
  command: "generate" | "migrate" | "push",
  app: BrickApp,
  options: DbCommandOptions,
): Promise<void> {
  const databases = appDatabases(app);
  if (!databases.length)
    throw new Error("Brick: the app has no database with tables.");
  // All or nothing: a missing journal stops migrate before any database moves.
  if (command === "migrate")
    for (const entry of databases) {
      const folder = join(options.out, entry.name);
      if (!existsSync(join(folder, "meta", "_journal.json")))
        throw new Error(
          `Brick: no migrations in ${folder}; run \`brick db generate\` first.`,
        );
    }
  for (const entry of databases) {
    // One layout for any database count, so adding a database never moves another's migrations.
    const folder = join(options.out, entry.name);
    const label = `${entry.name} (${entry.engine})`;
    if (command === "generate") {
      const file = await generate(entry, folder, options.name);
      console.log(
        file ? `${label}: wrote ${file}` : `${label}: no schema changes`,
      );
    } else if (command === "migrate") {
      await withConnection(entry, (connection) =>
        migrate(connection, entry.engine, folder),
      );
      console.log(`${label}: migrations in ${folder} applied`);
    } else {
      const applied = await withConnection(entry, (connection) =>
        push(entry, connection, options.force ?? false),
      );
      console.log(
        applied
          ? `${label}: applied ${applied} change${applied === 1 ? "" : "s"}`
          : `${label}: no schema changes`,
      );
    }
  }
}

/** A connection that `migrate` and `push` run SQL through: Bun's own drivers, so the CLI needs no drizzle driver. */
interface Connection {
  /** The rows a query returns. */
  rows(query: string): Promise<Record<string, unknown>[]>;
  /** Run one statement. */
  run(statement: string): Promise<void>;
  /** Run the statements in one transaction. */
  transaction(statements: readonly string[]): Promise<void>;
  close(): Promise<void>;
}

/** Open the connection `defineDatabase` describes, run `use` with it, and close it. */
async function withConnection<T>(
  entry: AppDatabase,
  use: (connection: Connection) => Promise<T>,
): Promise<T> {
  const connection = await open(entry.connection);
  try {
    return await use(connection);
  } finally {
    await connection.close();
  }
}

async function open(connection: DatabaseConnection): Promise<Connection> {
  if (connection.engine === "postgres") {
    const { url, ssl, max, prepare } = connection;
    const client = new Bun.SQL(url, {
      ...(ssl !== undefined && { tls: ssl as boolean }),
      ...(max !== undefined && { max }),
      ...(prepare !== undefined && { prepare }),
    });
    return {
      rows: (query) => client.unsafe(query) as Promise<never>,
      run: async (statement) => void (await client.unsafe(statement)),
      transaction: (statements) =>
        client.begin(async (tx) => {
          for (const statement of statements) await tx.unsafe(statement);
        }) as Promise<void>,
      close: () => client.close(),
    };
  }
  // Loaded here: the package root must load under Node, which has no `bun:sqlite`.
  const { Database } = await import("bun:sqlite");
  const { filename, foreignKeys = true, wal = true } = connection;
  const memory = filename === ":memory:";
  if (!memory) mkdirSync(dirname(filename), { recursive: true });
  const db = new Database(filename, { create: true });
  if (foreignKeys) db.run("PRAGMA foreign_keys = ON");
  if (wal && !memory) db.run("PRAGMA journal_mode = WAL");
  return {
    rows: async (query) => db.prepare(query).all() as never,
    run: async (statement) => void db.run(statement),
    transaction: async (statements) => {
      db.transaction(() => {
        for (const statement of statements) db.run(statement);
      })();
    },
    close: async () => db.close(),
  };
}

const BREAKPOINT = "--> statement-breakpoint";

/**
 * Apply the migrations of a Brick migrations folder that have not run yet, in
 * order, and record each in the database's `__drizzle_migrations` table, as
 * drizzle's own migrator does: a migration is new when its journal `when` is
 * later than the last one recorded.
 */
async function migrate(
  connection: Connection,
  engine: "sqlite" | "postgres",
  folder: string,
): Promise<void> {
  const journal: Journal = JSON.parse(
    readFileSync(join(folder, "meta", "_journal.json"), "utf8"),
  );
  const postgres = engine === "postgres";
  const table = postgres
    ? `"drizzle"."__drizzle_migrations"`
    : `"__drizzle_migrations"`;
  const setup = [
    ...(postgres ? [`CREATE SCHEMA IF NOT EXISTS "drizzle"`] : []),
    `CREATE TABLE IF NOT EXISTS ${table} (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at ${postgres ? "bigint" : "numeric"})`,
  ];
  await connection.transaction(setup);
  const [last] = await connection.rows(
    `SELECT created_at FROM ${table} ORDER BY created_at DESC LIMIT 1`,
  );
  const statements = journal.entries
    .filter((entry) => !last || Number(last.created_at) < entry.when)
    .flatMap((entry) => {
      const sql = readFileSync(join(folder, `${entry.tag}.sql`), "utf8");
      const hash = createHash("sha256").update(sql).digest("hex");
      return [
        ...sql.split(BREAKPOINT).filter((statement) => statement.trim()),
        `INSERT INTO ${table} ("hash", "created_at") VALUES ('${hash}', ${entry.when})`,
      ];
    });
  if (!statements.length) return;
  // The app's `statementTimeout` does not apply to a migration.
  await connection.transaction([
    ...(postgres ? ["SET LOCAL statement_timeout = 0"] : []),
    ...statements,
  ]);
}

type Snapshot = { id: string; version: string };
type Journal = {
  version: string;
  dialect: string;
  entries: {
    idx: number;
    version: string;
    when: number;
    tag: string;
    breakpoints: boolean;
  }[];
};

/**
 * The schema drizzle-kit reads: the tables, plus the Postgres schemas
 * (namespaces) and enums they use, which drizzle-kit only creates when handed.
 */
function drizzleSchema(tables: readonly Table[]): Record<string, unknown> {
  // drizzle-kit takes a schema by its entity kind, as `pgSchema(name)` makes it.
  class PgSchema {
    static readonly [ENTITY_KIND] = "PgSchema";
    constructor(readonly schemaName: string) {}
  }
  const schema: Record<string, unknown> = {};
  for (const table of tables) {
    const namespace = tableNamespace(table);
    schema[`table:${namespace ?? "public"}.${tableName(table)}`] = table;
    if (namespace && namespace !== "public")
      schema[`schema:${namespace}`] = new PgSchema(namespace);
    for (const column of columnsOf(table))
      if (typeof column.enum === "function")
        schema[
          `enum:${(column.enum as unknown as { enumName: string }).enumName}`
        ] = column.enum;
  }
  return schema;
}

/**
 * Diff the tables against the folder's last snapshot with drizzle-kit and write
 * the SQL, snapshot and journal in the layout of drizzle-kit 0.31, which Brick
 * 0.16 wrote, so an app keeps its folder. Returns the SQL file, if any.
 */
async function generate(
  entry: AppDatabase,
  folder: string,
  name = "migration",
): Promise<string | undefined> {
  const postgres = entry.engine === "postgres";
  const meta = join(folder, "meta");
  const journalFile = join(meta, "_journal.json");
  const journal: Journal = existsSync(journalFile)
    ? JSON.parse(readFileSync(journalFile, "utf8"))
    : {
        version: "7",
        dialect: postgres ? "postgresql" : "sqlite",
        entries: [],
      };
  const last = journal.entries.at(-1);
  const idx = last ? last.idx + 1 : 0;
  const prev: Snapshot | undefined = last
    ? JSON.parse(
        readFileSync(
          join(meta, `${last.tag.slice(0, 4)}_snapshot.json`),
          "utf8",
        ),
      )
    : undefined;
  const schema = drizzleSchema(entry.tables);
  // drizzle-kit's generateMigration upgrades a 0.31 snapshot itself on Postgres, not on SQLite.
  const kit = postgres
    ? await import("drizzle-kit/api-postgres")
    : await import("drizzle-kit/payload/sqlite");
  const cur: Snapshot = await kit.generateDrizzleJson(schema, prev?.id);
  const from =
    prev && !postgres && prev.version === "6"
      ? (kit as typeof import("drizzle-kit/payload/sqlite")).up(prev as never)
      : (prev ?? (await kit.generateDrizzleJson({})));
  const statements = await answering((hints) =>
    kit.generateMigration(from as never, cur as never, { hints }),
  );
  if (!statements.length) return undefined;
  const prefix = String(idx).padStart(4, "0");
  const tag = `${prefix}_${name}`;
  mkdirSync(meta, { recursive: true });
  const file = join(folder, `${tag}.sql`);
  writeFileSync(file, statements.join(`\n${BREAKPOINT}\n`));
  writeFileSync(
    join(meta, `${prefix}_snapshot.json`),
    JSON.stringify(cur, null, 2),
  );
  journal.entries.push({
    idx,
    version: cur.version,
    when: Date.now(),
    tag,
    breakpoints: true,
  });
  writeFileSync(journalFile, JSON.stringify(journal, null, 2));
  return file;
}

/** The SQL text of a drizzle `sql.raw(text)`, which is all drizzle-kit's Postgres push hands the database. */
function rawText(query: unknown): string {
  return (query as { queryChunks: { value?: string }[] }).queryChunks
    .map((chunk) => chunk.value ?? "")
    .join("");
}

/**
 * Make the database match the tables with drizzle-kit's push, touching only
 * the tables Brick knows. Returns how many statements ran.
 */
async function push(
  entry: AppDatabase,
  connection: Connection,
  force: boolean,
): Promise<number> {
  const names = new Set(entry.tables.map(tableName));
  const schema = drizzleSchema(entry.tables);
  if (entry.engine === "postgres") {
    const { pushSchema } = await import("drizzle-kit/api-postgres");
    const result = await answering(
      (hints) =>
        pushSchema(
          schema,
          // drizzle-kit reads `rows`, as node-postgres returns them.
          {
            execute: async (query: unknown) => ({
              rows: await connection.rows(rawText(query)),
            }),
          } as never,
          {
            schemas: [
              ...new Set(
                entry.tables.map((table) => tableNamespace(table) ?? "public"),
              ),
            ],
            tables: [...names],
            entities: undefined,
            extensions: [],
          },
          undefined,
          { hints },
        ),
      force,
      entry.name,
    );
    for (const { hint } of result.hints) console.log(hint);
    const statements = [
      ...result.hints.flatMap(({ statement }) => statement ?? []),
      ...result.sqlStatements,
    ];
    if (statements.length) await connection.transaction(statements);
    return result.sqlStatements.length;
  }
  const { pushSchema } = await import("drizzle-kit/payload/sqlite");
  const result = await answering(
    (hints) =>
      pushSchema(schema, onlyTables(connection, names), undefined, { hints }),
    force,
    entry.name,
  );
  for (const { hint } of result.hints) console.log(hint);
  // drizzle-kit's SQLite statements turn `foreign_keys` off, which a transaction would ignore.
  if (result.sqlStatements.length) await result.apply();
  return result.sqlStatements.length;
}

/**
 * Run a drizzle-kit call and answer what it asks back: a table or column it
 * cannot tell renamed from new is taken as new, and data loss goes ahead only
 * with `force`.
 */
async function answering<T>(
  run: (hints: Hint[]) => Promise<T>,
  force = false,
  database?: string,
): Promise<T> {
  const hints: Hint[] = [];
  const asked = new Set<string>();
  for (;;) {
    try {
      return await run(hints);
    } catch (error) {
      const missing =
        (error as { missingHints?: MissingHint[] }).missingHints ?? [];
      const keys = missing.map((hint) => JSON.stringify(hint));
      // Asked the same again: drizzle-kit did not take the answer.
      if (!keys.length || keys.some((key) => asked.has(key))) throw error;
      for (const key of keys) asked.add(key);
      const losses = missing.filter(
        (hint) => hint.type === "confirm_data_loss",
      );
      if (losses.length && !force) {
        for (const { kind, entity } of losses)
          console.log(`${kind} ${entity.join(".")}: its data would be lost`);
        throw new Error(
          `Brick: pushing ${database} would lose data (see above). Rerun with --force to apply it, or use \`brick db generate\` and edit the migration.`,
        );
      }
      for (const { type, kind, entity } of missing) {
        if (type === "rename_or_create")
          console.log(
            `${kind} ${entity.join(".")}: taken as new, not as a rename; edit the SQL if it was renamed`,
          );
        hints.push({
          type: type === "rename_or_create" ? "create" : "confirm_data_loss",
          kind,
          entity,
        } as Hint);
      }
    }
  }
}

/**
 * drizzle-kit's SQLite push has no table filter: hide the tables Brick does not
 * know (FTS sidecars, other apps' tables) from what it reads, so it neither
 * drops them nor asks whether a new table renames one.
 */
function onlyTables(connection: Connection, names: Set<string>) {
  return {
    query: async <T>(query: string) =>
      (await connection.rows(query)).filter((row) => {
        // A column or index row names its table `table`, a view or sqlite_master row `name`.
        const table = row.table ?? row.tableFrom ?? row.name;
        return table === undefined || names.has(table as string);
      }) as T[],
    run: (query: string) => connection.run(query),
    batch: async (statements: string[]) => {
      for (const statement of statements) await connection.run(statement);
    },
  };
}
