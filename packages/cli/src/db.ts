import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type * as Brick from "@brickkit/core";
import { Cause, Effect, Exit } from "effect";
import { ConfigError } from "./config";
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

/** A database the app's services use, with every table Brick knows on it. */
export interface AppDatabase {
  /** `Brick.Database`'s name, which is the folder of its migrations. */
  name: string;
  engine: "sqlite" | "postgres";
  /** The `Brick.Database` handle: `push` connects with its connection, and `migrate` applies the migrations through it. */
  handle: Brick.AnyDatabaseHandle;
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
 * The app's databases and their tables: those passed to `Brick.Database`
 * (outbox tables included), resource tables, and the tables plugins own.
 */
export function appDatabases(app: Brick.App): AppDatabase[] {
  const found = new Map<Brick.AnyDatabaseHandle, Set<Table>>();
  for (const service of app.definition.services) {
    const { database } = service;
    if (!database) continue;
    const tables = found.get(database) ?? new Set();
    found.set(database, tables);
    // By table object: same-named tables in different Postgres schemas both count.
    const own = service.listResources().map((resource) => resource.table);
    for (const table of [...Object.values(database.tables), ...own]) {
      if (!isTable(table)) continue;
      nameUniqueColumns(table);
      if (database.engine === "sqlite") uniqueColumnsAsIndexes(table);
      tables.add(table);
    }
  }
  return [...found]
    .filter(([, tables]) => tables.size > 0)
    .map(([handle, tables]) => ({
      name: handle.name,
      engine: handle.engine,
      handle,
      tables: [...tables],
    }));
}

export interface DbCommandOptions {
  /** The app's entry file: `migrate` loads `@brickkit/core` from its install. */
  entry: string;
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
  app: Brick.App,
  options: DbCommandOptions,
): Promise<void> {
  const databases = appDatabases(app);
  if (!databases.length)
    throw new ConfigError("Brick: the app has no database with tables.");
  // `generate` reads only the tables; the other two connect.
  const hosted = databases.find((entry) => "Client" in entry.handle);
  if (hosted && command !== "generate")
    throw new ConfigError(
      `Brick: the database "${hosted.name}" has no URL (\`engine: "postgres"\` in Brick.Database), so \`brick db ${command}\` cannot connect to it. Apply its migrations with \`migrateDatabase(database, folder)\` where the host provides its client, or load an app here whose Brick.Database has a \`postgres\` URL.`,
    );
  // All or nothing: a folder without migrations stops migrate before any database moves.
  if (command === "migrate")
    for (const entry of databases) {
      const folder = join(options.out, entry.name);
      if (!hasMigrations(folder))
        throw new ConfigError(
          `Brick: no migrations in ${folder}; run \`brick db generate\` first.`,
        );
    }
  for (const entry of databases) {
    // One layout for any database count, so adding a database never moves another's migrations.
    const folder = join(options.out, entry.name);
    const label = `${entry.name} (${entry.engine})`;
    if (command === "generate") {
      const file = await generate(entry, folder, options.name, label);
      console.log(
        file ? `${label}: wrote ${file}` : `${label}: no schema changes`,
      );
    } else if (command === "migrate") {
      // The app's own core, which it runs at startup, so the two never read a
      // folder differently; a CLI installed apart from the app may hold another.
      const { migrateDatabase } = (await import(
        Bun.resolveSync("@brickkit/core", dirname(options.entry))
      )) as typeof import("@brickkit/core");
      const exit = await Effect.runPromiseExit(
        migrateDatabase(entry.handle, folder).pipe(
          Effect.provide(entry.handle.layer),
        ),
      );
      if (Exit.isFailure(exit))
        throw new Error(`${label}: ${Cause.pretty(exit.cause)}`);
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

/** A connection that `push` runs SQL through: Bun's own drivers, so the CLI needs no drizzle driver. */
interface Connection {
  rows(query: string): Promise<Record<string, unknown>[]>;
  run(statement: string): Promise<void>;
  transaction(statements: readonly string[]): Promise<void>;
  close(): Promise<void>;
}

/** Open the connection `Brick.Database` describes, run `use` with it, and close it. */
async function withConnection<T>(
  entry: AppDatabase,
  use: (connection: Connection) => Promise<T>,
): Promise<T> {
  const connection = await open(
    await Effect.runPromise(entry.handle.connection),
  );
  try {
    return await use(connection);
  } finally {
    await connection.close();
  }
}

async function open(connection: Brick.DatabaseConnection): Promise<Connection> {
  if (connection.engine === "postgres") {
    const { url, ssl, max, prepare } = connection;
    const client = new Bun.SQL(url, {
      ...(ssl !== undefined && { tls: ssl as boolean }),
      ...(max !== undefined && { max }),
      ...(prepare !== undefined && { prepare }),
    });
    return {
      rows: (query) => client.unsafe(query),
      run: async (statement) => void (await client.unsafe(statement)),
      transaction: (statements) =>
        client.begin(async (tx) => {
          for (const statement of statements) await tx.unsafe(statement);
        }),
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

/** The migrations of a folder in drizzle-kit 1.0's layout: its `<YYYYMMDDHHMMSS>_<name>/` folders, in order. */
const migrationFolders = (folder: string) => {
  const names = existsSync(folder)
    ? readdirSync(folder)
        .filter((name) => existsSync(join(folder, name, "migration.sql")))
        .sort()
    : [];
  const untimed = names.find((name) => !/^\d{14}_/.test(name));
  if (untimed)
    throw new ConfigError(
      `Brick: ${join(folder, untimed)} does not start with a time (YYYYMMDDHHMMSS_); drizzle orders migrations by it. Rename the folder.`,
    );
  return names;
};

const hasMigrations = (folder: string) =>
  existsSync(join(folder, "meta", "_journal.json")) ||
  migrationFolders(folder).length > 0;

/** `YYYYMMDDHHMMSS` in UTC: drizzle-kit 1.0 names a migration's folder after the second it was made. */
const stamp = (ms: number) =>
  new Date(ms).toISOString().replace(/\D/g, "").slice(0, 14);

/** The time a migration folder's name starts with, which `migrationFolders` checked. */
const stampTime = (name: string) => {
  const [, y, mo, d, h, mi, s] = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/
    .exec(name)!
    .map(Number);
  return Date.UTC(y!, mo! - 1, d!, h!, mi!, s!);
};

/**
 * The entries of a Brick 0.16 `meta/_journal.json`, each with the folder name
 * drizzle-kit 1.0's layout gives it. A copy of `journalEntries` in
 * packages/core/src/db-schema.ts, which reads an unmoved folder under these
 * names: keep the two the same. Entries made in one second keep their whole
 * tag, so their names differ and sort in journal order. Throws on an entry
 * older than the one before it, which drizzle 1.0 would run first.
 */
const journalEntries = (folder: string) => {
  const file = join(folder, "meta", "_journal.json");
  const entries = (
    JSON.parse(readFileSync(file, "utf8")) as { entries?: unknown }
  )?.entries as { tag: string; when: number }[] | undefined;
  if (!Array.isArray(entries))
    throw new ConfigError(
      `Brick: ${file} has no entries list; restore it from git.`,
    );
  const second = (when: number) => when - (when % 1000);
  return entries.map(({ tag, when }, index) => {
    if (typeof tag !== "string" || !Number.isInteger(when))
      throw new ConfigError(
        `Brick: entry ${index} of ${file} needs a string tag and a number when.`,
      );
    const before = entries[index - 1];
    if (before && second(when) < second(before.when))
      throw new ConfigError(
        `Brick: in ${file}, ${tag} is older than ${before.tag} before it, so drizzle 1.0 would run it first. Set its \`when\` to at least one second after the \`when\` of ${before.tag}.`,
      );
    const tied = [before, entries[index + 1]].some(
      (other) => other && second(other.when) === second(when),
    );
    return {
      tag,
      name: `${stamp(when)}_${tied ? tag : tag.slice(tag.indexOf("_") + 1)}`,
    };
  });
};

/**
 * Move a folder Brick 0.16 wrote, with drizzle-kit 0.31's `meta/_journal.json`,
 * into drizzle-kit 1.0's layout, as `drizzle-kit up` does: each migration goes
 * to the folder `journalEntries` names, with its SQL and snapshot.
 * `migrateDatabase` reads a journal under these names, so a database keeps its
 * record. It never moves a file onto one that is there. The journal goes last,
 * so a rerun after a crash finishes the move; `meta/` goes only when empty.
 * Returns whether it moved anything.
 */
function upgradeFolder(folder: string, label: string): boolean {
  const meta = join(folder, "meta");
  const journal = join(meta, "_journal.json");
  if (!existsSync(journal)) return false;
  const moves = journalEntries(folder).flatMap(({ tag, name }) =>
    (
      [
        [join(folder, `${tag}.sql`), "migration.sql"],
        [
          join(meta, `${tag.slice(0, tag.indexOf("_"))}_snapshot.json`),
          "snapshot.json",
        ],
      ] as const
    )
      .filter(([from]) => existsSync(from))
      .map(([from, to]) => [from, join(folder, name, to)] as const),
  );
  const taken = moves.find(([, to]) => existsSync(to));
  if (taken)
    throw new ConfigError(
      `Brick: moving ${taken[0]} would overwrite ${taken[1]}. Nothing was moved; move or remove one of them.`,
    );
  for (const [from, to] of moves) {
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
  }
  unlinkSync(journal);
  if (readdirSync(meta).length)
    console.log(
      `${label}: kept ${meta}, which holds files Brick did not write`,
    );
  else rmdirSync(meta);
  return true;
}

type Snapshot = { id: string; version: string };

/** A snapshot of drizzle-kit's own CLI on Postgres: what one migration changed, not the whole schema. */
type DiffSnapshot = Snapshot & { type: "diff"; prevIds: string[] };

const isDiff = (snapshot: Snapshot | undefined): snapshot is DiffSnapshot =>
  (snapshot as Partial<DiffSnapshot> | undefined)?.type === "diff";

const readSnapshot = (folder: string, name: string): Snapshot =>
  JSON.parse(readFileSync(join(folder, name, "snapshot.json"), "utf8"));

/**
 * The whole schema after the migration of a diff snapshot. drizzle-kit's
 * `reconstruct` refuses a folder that holds the whole-schema snapshots Brick
 * writes, so it gets only the diffs back to the last of those, which it takes
 * as the base they start from.
 */
async function wholeSnapshot(
  folder: string,
  last: DiffSnapshot,
): Promise<Snapshot> {
  const { reconstruct, up } = await import("drizzle-kit/api-postgres");
  const byId = new Map(
    migrationFolders(folder)
      .filter((name) => existsSync(join(folder, name, "snapshot.json")))
      .map((name) => {
        const snapshot = readSnapshot(folder, name);
        return [snapshot.id, { name, snapshot }] as const;
      }),
  );
  const files: Record<string, unknown> = {};
  const ids = new Set([last.id]);
  // The loop also visits the ids it adds.
  for (const id of ids) {
    const found = byId.get(id);
    // `reconstruct` names the parent that is missing.
    if (!found) continue;
    const { name, snapshot } = found;
    if (isDiff(snapshot)) {
      files[name] = snapshot;
      for (const parent of snapshot.prevIds) ids.add(parent);
    } else
      files[name] = {
        ...up(snapshot).snapshot,
        type: "base",
        prevIds: [],
        footprints: [],
      };
  }
  try {
    return await reconstruct(files, last.id);
  } catch (error) {
    throw new ConfigError(
      `Brick: cannot read the snapshots in ${folder}: ${(error as Error).message}`,
    );
  }
}

/** What drizzle's `pgEnum(name, values)` returns. */
type PgEnum = (() => unknown) & { enumName: string; schema?: string };

/** The Postgres enums the tables' columns use, by qualified name. */
const enumsOf = (tables: readonly Table[]) =>
  new Map(
    tables
      .flatMap(columnsOf)
      .map((column) => column.enum as PgEnum | undefined)
      // A `text` column's `enum` is a list of strings or missing, a type's a function.
      .filter((type) => typeof type === "function")
      .map((type) => [`${type.schema ?? "public"}.${type.enumName}`, type]),
  );

/** The Postgres schemas the tables and their enums are in. */
const namespacesOf = (tables: readonly Table[]) =>
  new Set([
    ...tables.map((table) => tableNamespace(table) ?? "public"),
    ...[...enumsOf(tables).values()].map(({ schema }) => schema ?? "public"),
  ]);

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
  for (const table of tables)
    schema[`table:${tableNamespace(table) ?? "public"}.${tableName(table)}`] =
      table;
  for (const [name, type] of enumsOf(tables)) schema[`enum:${name}`] = type;
  for (const namespace of namespacesOf(tables))
    if (namespace !== "public")
      schema[`schema:${namespace}`] = new PgSchema(namespace);
  return schema;
}

/**
 * Diff the tables against the folder's last snapshot with drizzle-kit and write
 * the SQL and snapshot in drizzle-kit 1.0's layout, which `migrateDatabase`
 * reads: `<YYYYMMDDHHMMSS>_<name>/migration.sql` and `snapshot.json`. A folder
 * Brick 0.16 wrote is moved into that layout first. Returns the SQL file, if any.
 */
async function generate(
  entry: AppDatabase,
  folder: string,
  name = "migration",
  label: string,
): Promise<string | undefined> {
  const postgres = entry.engine === "postgres";
  if (upgradeFolder(folder, label))
    console.log(`${label}: moved ${folder} to drizzle-kit 1.0's layout`);
  const last = migrationFolders(folder).at(-1);
  const read = last ? readSnapshot(folder, last) : undefined;
  const prev = isDiff(read) ? await wholeSnapshot(folder, read) : read;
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
  // A second after the last, as drizzle-kit does, so two made in one second keep their order.
  const at = Math.max(Date.now(), last ? stampTime(last) + 1000 : 0);
  const target = join(folder, `${stamp(at)}_${name}`);
  mkdirSync(target, { recursive: true });
  const file = join(target, "migration.sql");
  // A database can have the schema: `generate` once left out one that holds only enums, so apps made it by hand.
  const safe = statements.map((statement) =>
    statement.replace(/^CREATE SCHEMA (?=")/, "CREATE SCHEMA IF NOT EXISTS "),
  );
  writeFileSync(file, safe.join(`\n${BREAKPOINT}\n`));
  writeFileSync(join(target, "snapshot.json"), JSON.stringify(cur, null, 2));
  return file;
}

/** The SQL text of a drizzle `sql.raw(text)`, which is all drizzle-kit's Postgres push hands the database. */
function rawText(query: unknown): string {
  return (query as { queryChunks: { value?: string }[] }).queryChunks
    .map((chunk) => chunk.value ?? "")
    .join("");
}

/** The Postgres enums in use, arrays of them too, each with the table or composite type; a domain gives none. */
const ENUM_USES = `
  SELECT types.nspname || '.' || type.typname AS "type", homes.nspname || '.' || relname AS "table"
  FROM pg_catalog.pg_attribute
  JOIN pg_catalog.pg_class ON pg_class.oid = attrelid
  JOIN pg_catalog.pg_namespace homes ON homes.oid = relnamespace
  JOIN pg_catalog.pg_type own ON own.oid = atttypid
  JOIN pg_catalog.pg_type type ON type.oid IN (own.oid, own.typelem) AND type.typtype = 'e'
  JOIN pg_catalog.pg_namespace types ON types.oid = type.typnamespace
  WHERE relkind IN ('r', 'p', 'f', 'c') AND NOT relispartition AND attnum > 0 AND NOT attisdropped
  UNION ALL
  SELECT types.nspname || '.' || type.typname, NULL
  FROM pg_catalog.pg_type domain
  JOIN pg_catalog.pg_type type ON domain.typbasetype IN (type.oid, type.typarray) AND type.typtype = 'e'
  JOIN pg_catalog.pg_namespace types ON types.oid = type.typnamespace
  WHERE domain.typtype = 'd'`;
const typeOf = (use: Record<string, unknown>) => use.type;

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
    const tables = new Set(
      entry.tables.map(
        (table) => `${tableNamespace(table) ?? "public"}.${tableName(table)}`,
      ),
    );
    const enumUses = await connection.rows(ENUM_USES);
    const shared = new Set(
      enumUses.filter((use) => !tables.has(use.table as string)).map(typeOf),
    );
    // An enum the app no longer declares is its own while only its tables use it.
    const enums = new Set<unknown>([
      ...enumsOf(entry.tables).keys(),
      ...enumUses.map(typeOf).filter((type) => !shared.has(type)),
    ]);
    // drizzle-kit filters tables by name alone, and enums and sequences only by
    // schema, and drops those it is not handed: hide what is not the app's.
    const isOurs = (row: Record<string, unknown>) => {
      const name = `${row.schema}.${row.name}`;
      // Only the rows of its query for tables and views, for enums and for sequences have these.
      if ("partitionBy" in row) return tables.has(name);
      if ("arrayTypeId" in row) return enums.has(name);
      // A serial or identity column owns its sequence; a table of the app declares no other.
      return row.isOwned !== false;
    };
    const result = await answering(
      (hints) =>
        pushSchema(
          schema,
          // drizzle-kit reads `rows`, as node-postgres returns them.
          {
            execute: async (query: unknown) => ({
              rows: (await connection.rows(rawText(query))).filter(isOurs),
            }),
          } as never,
          {
            schemas: [...namespacesOf(entry.tables)],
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
        throw new ConfigError(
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
