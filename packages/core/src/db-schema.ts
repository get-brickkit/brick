import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Cause, Effect } from "effect";
import { BeforeSchemaChange } from "./config";
import {
  type Columns,
  columnsNamed,
  findLostColumns,
  lostColumnsMessage,
  rebuiltTables,
} from "./sqlite-rebuild";
import {
  getTableColumns,
  getTableName,
  is,
  sql,
  SQL,
  Table,
} from "drizzle-orm";
import {
  getTableConfig,
  isPgEnum,
  PgDialect,
  PgTable,
} from "drizzle-orm/pg-core";
import { SQLiteDialect, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { MigrationMeta } from "drizzle-orm/migrator";
import type { SqlError } from "effect/sql/SqlError";
import type { DatabaseHandle, DatabaseService } from "./db";
import { isDatabaseHandle } from "./db";

const warn = (message: string) =>
  Effect.sync(() => console.warn(`[Brick DB] ${message}`));

/** Runs one raw statement on a drizzle database, whatever its engine. */
const run = (db: any, statement: string): Effect.Effect<unknown, SqlError> =>
  typeof db.execute === "function"
    ? db.execute(sql.raw(statement))
    : db.run(sql.raw(statement));

/** The rows a raw query returns, whatever the engine. */
const rows = (
  db: any,
  postgres: boolean,
  query: SQL,
): Effect.Effect<Record<string, unknown>[], SqlError> =>
  postgres
    ? db.execute(query).pipe(Effect.map((result: any) => result.rows))
    : db.all(query);

/** The Postgres advisory lock key schema setup holds, so processes take turns. */
const SCHEMA_LOCK = 7_240_815_301;

/**
 * Runs `setup` when `pending` finds work, in a transaction one process holds at
 * a time: on Postgres behind an advisory lock, on SQLite behind the write lock
 * its `BEGIN IMMEDIATE` takes, waited for up to the driver's busy timeout.
 * `pending` runs without the lock, so a start with nothing to do never waits
 * for another process's write. `setup` checks again inside, so a process that
 * waited finds the work done instead of failing on it.
 */
const exclusively = <E, R>(
  db: any,
  postgres: boolean,
  pending: Effect.Effect<boolean, SqlError>,
  setup: Effect.Effect<unknown, E, R>,
): Effect.Effect<void, E | SqlError, R> =>
  Effect.flatMap(pending, (work) =>
    work
      ? db.transaction((tx: any) =>
          postgres ? Effect.andThen(takeTurn(tx), setup) : setup,
        )
      : Effect.void,
  );

/** Takes the Postgres schema lock for the transaction, and says so when it has to wait. */
const takeTurn = (tx: any) =>
  Effect.gen(function* () {
    // Waiting for another process's migration is not a statement to time out.
    yield* run(tx, "set local statement_timeout = 0");
    const [{ locked }] = yield* rows(
      tx,
      true,
      sql.raw(`select pg_try_advisory_xact_lock(${SCHEMA_LOCK}) as locked`),
    );
    if (locked) return;
    yield* Effect.log(
      "waiting for another process to finish setting up the database",
    );
    yield* run(tx, `select pg_advisory_xact_lock(${SCHEMA_LOCK})`);
  });

/**
 * What a statement is made of, token by token: whitespace and comments, quoted
 * strings and names, dollar-quoted bodies, the `;` that ends a command, words
 * (a `$` inside a word, as in `a$x$` or `é$x$`, is part of it),
 * and any other character.
 */
const token =
  /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|\b[eE]'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|(\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$)[\s\S]*?\1|(;)|[\w\u0080-\uffff][\w$\u0080-\uffff]*|[\s\S]/g;

/** Whether a command follows a `;` that ends one, outside strings and comments. */
const holdsSeveralCommands = (statement: string) => {
  let ended = false;
  for (const [text, , terminator] of statement.matchAll(token)) {
    if (/^(\s|--|\/\*)/.test(text)) continue;
    if (terminator) ended = true;
    else if (ended) return true;
  }
  return false;
};

/**
 * Postgres's extended protocol, which drizzle's Effect driver speaks, refuses
 * several commands in one statement, and `@effect/sql-pg` has no call that sends
 * them over the simple protocol. A statement that holds a second command goes
 * through `EXECUTE`, which takes them; any other is sent as written, so what
 * drizzle-kit writes (one command between breakpoints) is untouched, and so is
 * a lone `SELECT ... INTO`, which `EXECUTE` refuses.
 * shortcut: a nested block comment ends at its first close, so its tail reads as
 * a command and a lone command is wrapped, which `EXECUTE` runs the same except
 * for `SELECT ... INTO`; upgrade if nested comments appear in migrations.
 */
const runnable = (statement: string) => {
  if (!holdsSeveralCommands(statement)) return statement;
  let tag = "brick_migration";
  while (statement.includes(tag)) tag += "_";
  return `do $${tag}_do$ begin execute $${tag}$${statement}$${tag}$; end $${tag}_do$`;
};

/** `token` for SQLite, which also quotes names with backticks and brackets. */
const sqliteToken =
  /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|(;)|[\w$\u0080-\uffff]+|[\s\S]/g;

/**
 * The commands of a SQLite statement, which the driver runs only the first of.
 * A `CREATE TRIGGER` holds commands of its own: it ends at `; END ;`, as
 * `sqlite3_complete` has it.
 */
const sqliteCommands = (statement: string): string[] => {
  const commands: string[] = [];
  let text = "";
  let words: string[] = [];
  for (const [part, terminator] of statement.matchAll(sqliteToken)) {
    text += part;
    if (/^(\s|--|\/\*)/.test(part)) continue;
    const trigger = /^create (temp |temporary )?trigger\b/.test(
      words.slice(0, 3).join(" "),
    );
    const ends =
      terminator && (!trigger || words.slice(-2).join(" ") === "; end");
    words.push(part.toLowerCase());
    if (!ends) continue;
    if (words.length > 1) commands.push(text);
    text = "";
    words = [];
  }
  if (words.length) commands.push(text);
  return commands.length ? commands : [statement];
};

const BREAKPOINT = "--> statement-breakpoint";

/** The pragma drizzle-kit wraps a SQLite table rebuild in. */
const FOREIGN_KEYS_OFF = /\bpragma\s+foreign_keys\s*=\s*(off|false|no|0)\b/i;

/** Fails, so the transaction rolls back, when a row's foreign key points at no row. */
const checkForeignKeys = (db: any) =>
  Effect.flatMap(
    db.all(sql`PRAGMA foreign_key_check`) as Effect.Effect<
      { table: string; rowid: number; parent: string }[],
      SqlError
    >,
    (broken) =>
      broken.length === 0
        ? Effect.void
        : Effect.fail(
            new Error(
              `migrateDatabase: the migrations would leave ${broken.length} row(s) whose foreign key points at no row, such as ${broken
                .slice(0, 3)
                .map(
                  (row) => `${row.table} rowid ${row.rowid} -> ${row.parent}`,
                )
                .join(", ")}. Nothing was applied.`,
            ),
          ),
  );

/**
 * Fails before a pending rebuild drops a SQLite column that came from another
 * git branch. Runs in the transaction of the migrations, so a second process
 * that waited its turn sees what the first one applied.
 */
const checkRebuilds = (
  db: any,
  folder: string,
  migrations: readonly MigrationMeta[],
) =>
  Effect.gen(function* () {
    const columnsOf = (table: string) =>
      Effect.map(
        rows(db, false, sql`select name from pragma_table_info(${table})`),
        (found) => found.map((row) => String(row.name)),
      );
    const record = yield* columnsOf("__drizzle_migrations");
    // 0.16's record has no names, and which migrations ran cannot be told by it.
    if (record.length && !record.includes("name")) return;
    const applied = new Set(
      record.length
        ? (yield* rows(
            db,
            false,
            sql`select name from __drizzle_migrations`,
          )).map((row) => row.name)
        : [],
    );
    const pending = migrations.filter(({ name }) => !applied.has(name));
    const live = new Map<string, Columns>();
    for (const table of rebuiltTables(pending))
      live.set(table, columnsNamed(yield* columnsOf(table)));
    if (!live.size) return;
    const filled = new Set<string>();
    for (const [table, columns] of live)
      if (
        columns.size &&
        (yield* rows(
          db,
          false,
          sql`select 1 from ${sql.identifier(table)} limit 1`,
        )).length
      )
        filled.add(table);
    const lost = findLostColumns(
      folder,
      migrations,
      new Set(pending.map(({ name }) => name!)),
      live,
      filled,
    );
    if (lost.length)
      yield* Effect.fail(new Error(lost.map(lostColumnsMessage).join("\n")));
  });

/**
 * The entries of a Brick 0.16 (drizzle-kit 0.31) `meta/_journal.json`, each with
 * the folder name drizzle-kit 1.0's layout gives it: `<YYYYMMDDHHMMSS of
 * when>_<name>`, as `drizzle-kit up` names it, and `when` floored to that
 * second, as drizzle reads a folder's time from its name. Entries made in one
 * second keep their whole tag (`<stamp>_0001_<name>`), so their names differ and
 * sort in journal order; their shared second lets drizzle match a database
 * 0.16 migrated to them by hash. Throws on an entry older than the one before
 * it, which drizzle 1.0 would run first. `brick db generate` (packages/cli
 * src/db.ts) names the folders it moves the same way.
 */
const journalEntries = (folder: string) => {
  const file = join(folder, "meta", "_journal.json");
  const entries = (
    JSON.parse(readFileSync(file, "utf8")) as { entries?: unknown }
  )?.entries as { tag: string; when: number }[] | undefined;
  if (!Array.isArray(entries))
    throw new Error(`Brick: ${file} has no entries list; restore it from git.`);
  const second = (when: number) => when - (when % 1000);
  return entries.map(({ tag, when }, index) => {
    if (typeof tag !== "string" || !Number.isInteger(when))
      throw new Error(
        `Brick: entry ${index} of ${file} needs a string tag and a number when.`,
      );
    const before = entries[index - 1];
    if (before && second(when) < second(before.when))
      throw new Error(
        `Brick: in ${file}, ${tag} is older than ${before.tag} before it, so drizzle 1.0 would run it first. Set its \`when\` to at least one second after the \`when\` of ${before.tag}.`,
      );
    const tied = [before, entries[index + 1]].some(
      (other) => other && second(other.when) === second(when),
    );
    const stamp = new Date(when).toISOString().replace(/\D/g, "").slice(0, 14);
    return {
      tag,
      when: second(when),
      name: `${stamp}_${tied ? tag : tag.slice(tag.indexOf("_") + 1)}`,
    };
  });
};

/**
 * The migrations of a folder. In drizzle-kit 1.0's layout, which `brick db
 * generate` writes, each migration is a `<YYYYMMDDHHMMSS>_<name>/migration.sql`.
 * A folder that Brick 0.16 wrote lists its migrations in `meta/_journal.json`:
 * each is read under the name `brick db generate` gives its folder when it
 * moves it, so the record a database keeps holds across the move. A folder
 * with both is refused: neither alone is the whole list.
 */
const readMigrations = (
  migrationsFolder: string,
  readMigrationFiles: (config: { migrationsFolder: string }) => MigrationMeta[],
): MigrationMeta[] => {
  if (!existsSync(migrationsFolder))
    throw new Error(
      `migrateDatabase: the migrations folder '${migrationsFolder}' does not exist. Write it with \`brick db generate\`${isAbsolute(migrationsFolder) ? "" : `, or start the app in the folder that the path is relative to: it is ${process.cwd()} now`}. \`brick build\` does not include it, so ship it with the build.`,
    );
  if (!existsSync(join(migrationsFolder, "meta", "_journal.json")))
    return readMigrationFiles({ migrationsFolder });
  if (
    readdirSync(migrationsFolder).some((name) =>
      existsSync(join(migrationsFolder, name, "migration.sql")),
    )
  )
    throw new Error(
      `Brick: ${migrationsFolder} holds both meta/_journal.json and migration folders. Run \`brick db generate\` to move the journal's migrations into folders.`,
    );
  return journalEntries(migrationsFolder).map(({ tag, when, name }) => {
    const query = readFileSync(join(migrationsFolder, `${tag}.sql`), "utf8");
    return {
      sql: query.split(BREAKPOINT),
      bps: true,
      folderMillis: when,
      hash: createHash("sha256").update(query).digest("hex"),
      name,
    };
  });
};

/**
 * Apply the migrations in a folder that have not run yet, in order, and record
 * them in the database's `__drizzle_migrations` table. The folder is the one
 * `brick db generate` and `drizzle-kit generate` write for drizzle 1.0: a folder
 * per migration, each holding a `migration.sql`. A folder that Brick 0.16 wrote,
 * with a `meta/_journal.json`, is read as it is; a database that 0.16 migrated
 * keeps its record, and no migration runs twice.
 *
 * On Postgres a migration may hold several statements with no
 * `--> statement-breakpoint` between them, as a hand-written one often does.
 * Drizzle's own Effect migrator fails on such a file with "cannot insert
 * multiple commands into a prepared statement". Its recorded hash is the
 * file's, as ever. `SELECT ... INTO` in such a file fails with a message that
 * names `CREATE TABLE ... AS`; a lone one runs as written.
 *
 * On SQLite such a file runs command by command, a `CREATE TRIGGER` as one.
 *
 * Migrations run without the database's `statementTimeout`: on Postgres each
 * transaction sets `statement_timeout` to 0 for itself.
 *
 * On SQLite, when a pending migration turns foreign keys off, as drizzle-kit's
 * table rebuild does, they are off for the whole transaction, so dropping the
 * old table fires no `ON DELETE` action. `PRAGMA foreign_key_check` runs
 * before the commit: a row left pointing at nothing fails the migrations and
 * rolls them back. Foreign keys are on again after, either way.
 *
 * Such a rebuild copies the columns that its git branch knew. When the table has
 * a column from another branch, the migrations fail before any is applied, with
 * the migration, the table and the column. A rebuild that drops a column its
 * branch knew runs. This reads the `snapshot.json` files beside the migrations:
 * without them, for a rebuild written by hand, or when the record of the
 * database is still from Brick 0.16, nothing is checked. A new or empty table
 * may lose a column that a later pending migration adds again.
 *
 * Processes that start together take turns: the second waits for the first to
 * finish, then finds the migrations applied. On Postgres an advisory lock holds
 * the turn, with no time limit; on SQLite the database's write lock does, for up
 * to 5 seconds. A process with no pending migration takes no lock.
 *
 * In the `layer` of an app that starts, it checks the app's config before it
 * applies anything, so a missing variable stops the start and leaves the schema
 * as it was. A `ConfigProvider` in that layer has to be around the migration:
 * `Layer.provideMerge(migrated, ConfigProvider.layer(...))`.
 *
 * @param database - A handle from `Brick.Database`.
 * @param migrationsFolder - The folder of migrations, relative to the working folder. One that does not exist fails.
 * @example
 * yield* migrateDatabase(database, "./drizzle/pages");
 */
export const migrateDatabase = <TDb>(
  database: DatabaseHandle<TDb, any, any>,
  migrationsFolder: string,
): Effect.Effect<void, unknown, DatabaseService<TDb>> =>
  Effect.gen(function* () {
    const db: any = yield* database.Database;
    const postgres = database.engine === "postgres";
    const [{ readMigrationFiles }, { migrate }] = yield* Effect.promise(() =>
      Promise.all([
        import("drizzle-orm/migrator"),
        postgres
          ? import("drizzle-orm/pg-core/effect/session")
          : import("drizzle-orm/sqlite-core/effect/session"),
      ]),
    );
    const migrations = yield* Effect.try({
      try: () => readMigrations(migrationsFolder, readMigrationFiles),
      catch: (cause) => cause as Error,
    });
    // Either engine's: they differ only in the session they take.
    const migrating = (
      migrate as (
        migrations: MigrationMeta[],
        session: unknown,
        config: { migrationsFolder: string },
      ) => Effect.Effect<unknown, unknown>
    )(
      postgres
        ? migrations.map((migration) => ({
            ...migration,
            // Drizzle runs every pending migration in one transaction: `set
            // local` lifts the app's `statementTimeout` for it alone.
            sql: [
              "set local statement_timeout = 0",
              ...migration.sql.map(runnable),
            ],
          }))
        : migrations.map((migration) => ({
            ...migration,
            sql: migration.sql.flatMap(sqliteCommands),
          })),
      db.session,
      { migrationsFolder },
    );
    // Drizzle runs a migration whose name the table lacks; no table, or 0.16's
    // without names, which the migrator upgrades, is work too.
    const unapplied = yield* rows(
      db,
      postgres,
      sql.raw(
        `select name from ${postgres ? `"drizzle".` : ""}"__drizzle_migrations"`,
      ),
    ).pipe(
      Effect.map((recorded) => {
        const names = new Set(recorded.map((row) => row.name));
        return migrations.filter(({ name }) => !name || !names.has(name));
      }),
      Effect.orElseSucceed(() => migrations),
    );
    yield* Effect.flatMap(BeforeSchemaChange, (check) =>
      check(unapplied.length > 0),
    );
    // A SQLite table rebuild turns foreign keys off around its `DROP TABLE`,
    // which SQLite ignores inside the transaction drizzle runs it in, so the
    // drop would fire the children's ON DELETE actions. Turn them off on the
    // connection before the transaction, check them before it commits, and
    // turn them back on after. Other migrations keep the foreign keys they
    // expect, so this happens only when a pending one asks for it.
    const foreignKeysOff =
      !postgres &&
      unapplied.some((migration) =>
        migration.sql.some((statement) => FOREIGN_KEYS_OFF.test(statement)),
      ) &&
      (yield* rows(db, false, sql`PRAGMA foreign_keys`))[0]?.foreign_keys === 1;
    const checked = postgres
      ? migrating
      : Effect.andThen(
          checkRebuilds(db, migrationsFolder, migrations),
          migrating,
        );
    const applying = exclusively(
      db,
      postgres,
      Effect.succeed(unapplied.length > 0),
      foreignKeysOff ? Effect.andThen(checked, checkForeignKeys(db)) : checked,
    );
    yield* (
      foreignKeysOff
        ? Effect.acquireUseRelease(
            run(db, "PRAGMA foreign_keys = OFF"),
            () => applying,
            () => run(db, "PRAGMA foreign_keys = ON"),
          )
        : applying
    ).pipe(
      Effect.catchCause((cause) =>
        /EXECUTE of SELECT \.\.\. INTO is not implemented/.test(
          Cause.pretty(cause),
        )
          ? Effect.fail(
              new Error(
                "migrateDatabase: a migration file of several commands runs through EXECUTE, which refuses SELECT ... INTO. Write it as CREATE TABLE ... AS SELECT ..., or put `--> statement-breakpoint` between the commands.",
                { cause: Cause.squash(cause) },
              ),
            )
          : Effect.failCause(cause),
      ),
    );
  });

const sqliteDialect = /* @__PURE__ */ new SQLiteDialect();

/**
 * Generates an idempotent SQLite CREATE TABLE IF NOT EXISTS definition
 * directly from a Drizzle table schema.
 */
export function generateSQLiteTableDdl(table: any): string {
  const tableName = getTableName(table);
  const columns = getTableColumns(table);
  const colDefs: string[] = [];

  for (const [, col] of Object.entries(columns) as [string, any][]) {
    let def = `"${col.name}" ${col.getSQLType().toUpperCase()}`;
    if (col.primary) def += " PRIMARY KEY";
    if (col.notNull) def += " NOT NULL";
    if (col.isUnique) def += " UNIQUE";
    if (col.hasDefault) {
      if (typeof col.default === "string") {
        def += ` DEFAULT ${literal(col.default)}`;
      } else if (typeof col.default === "boolean") {
        def += ` DEFAULT ${col.default ? 1 : 0}`;
      } else if (typeof col.default === "number") {
        def += ` DEFAULT ${col.default}`;
      } else if (is(col.default, SQL)) {
        def += ` DEFAULT (${sqliteDialect.sqlToQuery(col.default).sql})`;
      } else if (col.default !== undefined) {
        // Dates, JSON and the like: the stored value, as the column would write it.
        const stored = col.mapToDriverValue(col.default);
        def +=
          typeof stored === "number" || typeof stored === "bigint"
            ? ` DEFAULT ${stored}`
            : ` DEFAULT ${literal(String(stored))}`;
      }
    }
    colDefs.push(def);
  }

  return `CREATE TABLE IF NOT EXISTS "${tableName}" (\n  ${colDefs.join(",\n  ")}\n);`;
}

/** The database name of the column a table field is known by, or `undefined` when it has none. */
function columnNameOf(table: any, field: string): string | undefined {
  const columns = getTableColumns(table) as Record<string, any>;
  return (
    columns[field] ?? Object.values(columns).find((col) => col.name === field)
  )?.name;
}

/**
 * Generates idempotent secondary index DDL for a Drizzle table: the owner
 * column, each sort column (`updated_at` and `created_at` by default), and the
 * owner with the first sort column.
 */
export function generateSQLiteIndexDdl(
  table: any,
  opts: { ownerField?: string; sortFields?: string[] } = {},
): string[] {
  const tableName = getTableName(table);
  const target = tableTarget(table);
  const stmts: string[] = [];
  const push = (name: string, cols: string[]) => {
    const colList = cols.map((c) => `"${c}"`).join(", ");
    stmts.push(
      `CREATE INDEX IF NOT EXISTS "${name}" ON ${target} (${colList});`,
    );
  };

  // Owner scope index: WHERE user_id = ? (+ sort composite below).
  let ownerCol: string | undefined;
  if (opts.ownerField) {
    const oc = columnNameOf(table, opts.ownerField);
    if (oc) {
      ownerCol = oc;
      push(`idx_${tableName}_${oc}`, [oc]);
    }
  }

  // Sort column indexes.
  const sortCols: string[] = [];
  for (const f of opts.sortFields ?? ["updated_at", "created_at"]) {
    const c = columnNameOf(table, f);
    if (c) {
      sortCols.push(c);
      push(`idx_${tableName}_${c}`, [c]);
    }
  }

  // Composite owner+sort: the hot path for scoped sorted lists.
  if (ownerCol && sortCols.length > 0) {
    push(`idx_${tableName}_${ownerCol}_${sortCols[0]}`, [
      ownerCol,
      sortCols[0]!,
    ]);
  }

  // The owner may also be a sort field.
  return [...new Set(stmts)];
}

/**
 * Ensures secondary indexes exist for a resource table.
 * SQLite: B-tree indexes for owner scope + sort + composite hot path.
 * Postgres: the same B-trees plus pg_trgm GIN indexes for substring search,
 * created one after another (each GIN index needs the extension).
 * Best-effort: a failed statement warns and the rest still run (a read-only
 * replica, or no right to create pg_trgm); queries still work, only slower.
 *
 * @param db - A drizzle database, such as `ctx.db`.
 * @param table - The resource's table.
 * @param opts - The `ownerField`, `sortFields` and (Postgres) `searchFields` of the resource.
 */
export function ensureResourceIndexes(
  db: any,
  table: any,
  opts: {
    ownerField?: string;
    sortFields?: string[];
    searchFields?: string[];
  } = {},
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (!db) return;
    const isPostgres = is(table, PgTable);
    const stmts = generateSQLiteIndexDdl(table, opts);
    if (isPostgres && opts.searchFields && opts.searchFields.length > 0) {
      const tableName = getTableName(table);
      for (const f of opts.searchFields) {
        const c = columnNameOf(table, f);
        if (c) {
          stmts.push(
            `CREATE INDEX IF NOT EXISTS "idx_${tableName}_${c}_trgm" ON ${tableTarget(table)} USING gin ("${c}" gin_trgm_ops);`,
          );
        }
      }
    }
    if (stmts.length === 0) return;
    if (isPostgres) stmts.unshift(`CREATE EXTENSION IF NOT EXISTS pg_trgm;`);
    for (const stmt of stmts)
      yield* run(db, stmt).pipe(
        Effect.catchCause((cause) =>
          warn(`Skipped an index: ${stmt} (${cause})`),
        ),
      );
  });
}

/*
 * SQLite FTS5 search for the text columns of a table.
 * B-tree indexes cannot serve LIKE '%term%' (a leading wildcard forces a full
 * scan). FTS5 gives indexed substring and prefix search on title-scale text.
 * Postgres uses ilike + pg_trgm GIN indexes instead (see ensureResourceIndexes).
 */

/**
 * Creates the FTS5 sidecar table + sync triggers + backfills existing rows.
 * Idempotent; safe to call on every resource registration.
 * No-op on Postgres (relies on pg_trgm instead) and when searchCols is empty.
 * Best-effort: a failure warns, and search without FTS still works.
 *
 * @param db - A drizzle SQLite database, such as `ctx.db`.
 * @param table - The resource's table.
 * @param searchCols - The fields to search.
 */
export function ensureSQLiteFts(
  db: any,
  table: any,
  searchCols: string[],
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (!db || searchCols.length === 0 || !is(table, SQLiteTable)) return;
    const tableName = getTableName(table);
    const columns = getTableColumns(table) as Record<string, any>;
    // Resolve to DB column names, drop unknowns.
    const dbCols = searchCols
      .map((field) => columnNameOf(table, field))
      .filter((c): c is string => !!c);
    if (dbCols.length === 0) return;
    const idCol =
      columnNameOf(table, "id") ??
      Object.values(columns).find((c) => c.primary)?.name ??
      "id";
    const fts = `${tableName}_fts`;
    const ftsCols = [`"id" UNINDEXED`, ...dbCols.map(quote)].join(", ");
    const colList = dbCols.map(quote).join(", ");
    const newVals = dbCols.map((c) => `new.${quote(c)}`).join(", ");
    const insert = `INSERT INTO ${quote(fts)}("id", ${colList}) VALUES (new.${quote(idCol)}, ${newVals});`;
    const removeOld = `DELETE FROM ${quote(fts)} WHERE "id" = old.${quote(idCol)};`;
    yield* Effect.forEach(
      [
        `CREATE VIRTUAL TABLE IF NOT EXISTS ${quote(fts)} USING fts5(${ftsCols}, tokenize='porter');`,
        `CREATE TRIGGER IF NOT EXISTS ${quote(`${fts}_ai`)} AFTER INSERT ON ${quote(tableName)} BEGIN ${insert} END;`,
        `CREATE TRIGGER IF NOT EXISTS ${quote(`${fts}_ad`)} AFTER DELETE ON ${quote(tableName)} BEGIN ${removeOld} END;`,
        `CREATE TRIGGER IF NOT EXISTS ${quote(`${fts}_au`)} AFTER UPDATE ON ${quote(tableName)} BEGIN ${removeOld} ${insert} END;`,
        // Backfill rows predating the FTS table (dedupe via NOT IN).
        `INSERT INTO ${quote(fts)}("id", ${colList}) SELECT ${quote(idCol)}, ${colList} FROM ${quote(tableName)} WHERE ${quote(idCol)} NOT IN (SELECT "id" FROM ${quote(fts)});`,
      ],
      (statement) => run(db, statement),
      { discard: true },
    ).pipe(
      Effect.catchCause((cause) =>
        warn(`Skipped full-text search for ${tableName}: ${cause}`),
      ),
    );
  });
}

/**
 * Builds an FTS5 MATCH condition for a resource search term.
 * Returns null when the term has no usable tokens; the caller falls back to LIKE.
 */
export function buildFtsMatchQuery(search: string): string | null {
  const terms = search.split(/\s+/).filter(Boolean).slice(0, 10);
  const escaped = terms
    .map((term) => term.replace(/"/g, ""))
    .filter(Boolean)
    .map((clean) => `"${clean}"*`);
  return escaped.length === 0 ? null : escaped.join(" AND ");
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
const qualified = (schema: string | undefined, name: string) =>
  schema && schema !== "public"
    ? `${quote(schema)}.${quote(name)}`
    : quote(name);
/** A table's name in SQL, with its Postgres schema. */
const tableTarget = (table: Table) =>
  qualified(
    is(table, PgTable) ? getTableConfig(table).schema : undefined,
    getTableName(table),
  );
const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;

const dialect = /* @__PURE__ */ new PgDialect();
/** An SQL fragment as text, its parameters written in. Wrapped, since `inlineParams` marks the SQL it is called on. */
const render = (fragment: SQL): string =>
  dialect.sqlToQuery(sql`${fragment}`.inlineParams()).sql;

/** The SQL type of a Postgres column: enums by their qualified name, arrays with their brackets. */
function pgType(col: any): string {
  const base = isPgEnum(col.enum)
    ? qualified(col.enum.schema, col.enum.enumName)
    : col.getSQLType();
  return base + "[]".repeat(col.dimensions ?? 0);
}

/** A column's default as SQL, or `undefined` when it has none to write (a `$defaultFn` runs in the app). */
function pgDefault(col: any): string | undefined {
  const value = col.default;
  if (value === undefined) return undefined;
  if (is(value, SQL)) return render(value);
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return literal(value);
  if (value instanceof Date) return literal(value.toISOString());
  if (Array.isArray(value) && col.dimensions)
    return value.length === 0
      ? `'{}'`
      : `ARRAY[${value.map((item) => (typeof item === "string" ? literal(item) : String(item))).join(", ")}]::${pgType(col)}`;
  return `${literal(JSON.stringify(value))}::${col.getSQLType()}`;
}

function pgColumnDdl(col: any): string {
  let def = `${quote(col.name)} ${pgType(col)}`;
  if (col.generated) {
    const as =
      typeof col.generated.as === "function"
        ? col.generated.as()
        : col.generated.as;
    def += ` GENERATED ALWAYS AS (${is(as, SQL) ? render(as) : String(as)}) STORED`;
  } else if (col.generatedIdentity) {
    def += ` GENERATED ${col.generatedIdentity.type === "always" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`;
  } else {
    const fallback = pgDefault(col);
    if (fallback !== undefined) def += ` DEFAULT ${fallback}`;
  }
  if (col.notNull) def += " NOT NULL";
  if (col.isUnique)
    def += ` UNIQUE${col.uniqueType === "not distinct" ? " NULLS NOT DISTINCT" : ""}`;
  return def;
}

/** The statements that make a Postgres table: its enums and schema come before, its foreign keys and indexes after. */
function pgTableDdl(table: PgTable) {
  const config = getTableConfig(table);
  const columns = config.columns as any[];
  const target = qualified(config.schema, config.name);
  const parts = columns.map(pgColumnDdl);
  const primary = columns.filter((col) => col.primary);
  if (primary.length)
    parts.push(`PRIMARY KEY (${primary.map((c) => quote(c.name)).join(", ")})`);
  for (const key of config.primaryKeys)
    parts.push(
      `CONSTRAINT ${quote(key.getName())} PRIMARY KEY (${key.columns.map((c: any) => quote(c.name)).join(", ")})`,
    );
  for (const unique of config.uniqueConstraints)
    parts.push(
      `CONSTRAINT ${quote(unique.getName() ?? "")} UNIQUE${unique.nullsNotDistinct ? " NULLS NOT DISTINCT" : ""} (${unique.columns.map((c: any) => quote(c.name)).join(", ")})`,
    );
  const create = `CREATE TABLE ${target} (\n  ${parts.join(",\n  ")}\n)`;
  const foreignKeys = config.foreignKeys.map((key) => {
    const { columns: from, foreignColumns: to, foreignTable } = key.reference();
    const foreign = getTableConfig(foreignTable);
    const action = (verb: string, value: string | undefined) =>
      value && value !== "no action"
        ? ` ON ${verb} ${value.toUpperCase()}`
        : "";
    return `ALTER TABLE ${target} ADD CONSTRAINT ${quote(key.getName())} FOREIGN KEY (${from.map((c) => quote(c.name)).join(", ")}) REFERENCES ${qualified(foreign.schema, foreign.name)} (${to.map((c) => quote(c.name)).join(", ")})${action("DELETE", key.onDelete)}${action("UPDATE", key.onUpdate)}`;
  });
  const indexes = config.indexes.map(({ config: index }) => {
    const on = index.columns
      .map((col) =>
        is(col, SQL) ? `(${render(col)})` : quote((col as any).name),
      )
      .join(", ");
    return `CREATE ${index.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${quote(index.name ?? "")} ON ${index.only ? "ONLY " : ""}${target} USING ${index.method ?? "btree"} (${on})${index.where ? ` WHERE ${render(index.where)}` : ""}`;
  });
  return { create, foreignKeys, indexes };
}

/** The tables the database lacks, by schema and name on Postgres. */
const missingTables = (db: any, tables: Table[]) => {
  const postgres = is(tables[0], PgTable);
  return rows(
    db,
    postgres,
    postgres
      ? sql`select table_schema || '.' || table_name as name from information_schema.tables`
      : sql`select name from sqlite_master where type = 'table'`,
  ).pipe(
    Effect.map((present) => {
      const names = new Set(present.map((row) => row.name));
      return tables.filter((table) => {
        if (!postgres) return !names.has(getTableName(table));
        const { schema = "public", name } = getTableConfig(table as PgTable);
        return !names.has(`${schema}.${name}`);
      });
    }),
  );
};

/** Runs inside the transaction of `exclusively`, so a failed statement leaves nothing half-made. */
const createMissingPostgresTables = (db: any, tables: PgTable[]) =>
  Effect.gen(function* () {
    const names = (result: { rows: { name: string }[] }) =>
      new Set(result.rows.map((row) => row.name));
    const missing = (yield* missingTables(db, tables)) as PgTable[];
    if (missing.length === 0) return;
    const enums = new Map<string, any>();
    const schemas = new Set<string>();
    for (const table of missing) {
      const { schema, columns } = getTableConfig(table);
      if (schema && schema !== "public") schemas.add(schema);
      for (const col of columns as any[])
        if (isPgEnum(col.enum)) {
          const { schema: home, enumName } = col.enum;
          if (home && home !== "public") schemas.add(home);
          enums.set(qualified(home, enumName), col.enum);
        }
    }
    const existing = names(
      yield* db.execute(
        sql`select n.nspname || '.' || t.typname as name from pg_type t join pg_namespace n on n.oid = t.typnamespace where t.typtype = 'e'`,
      ),
    );
    // Postgres checks the right to create a schema before IF NOT EXISTS.
    const namespaces = names(
      yield* db.execute(sql`select nspname as name from pg_namespace`),
    );
    const statements = [...schemas]
      .filter((schema) => !namespaces.has(schema))
      .map((schema) => `CREATE SCHEMA IF NOT EXISTS ${quote(schema)}`);
    for (const [name, pgEnum] of enums)
      if (!existing.has(`${pgEnum.schema ?? "public"}.${pgEnum.enumName}`))
        statements.push(
          `CREATE TYPE ${name} AS ENUM (${pgEnum.enumValues.map(literal).join(", ")})`,
        );
    const made = missing.map(pgTableDdl);
    statements.push(
      ...made.map((table) => table.create),
      ...made.flatMap((table) => table.foreignKeys),
      ...made.flatMap((table) => table.indexes),
    );
    yield* Effect.forEach(statements, (statement) => run(db, statement), {
      discard: true,
    });
  });

/**
 * Create the declared tables that do not exist yet. A development and test
 * helper: never called by services or server startup, and never changes a table
 * that exists. Use drizzle-kit migrations (`migrateDatabase`) for production
 * schema changes.
 *
 * SQLite: `CREATE TABLE IF NOT EXISTS` per table, from its columns.
 * Postgres: the missing tables, their enums, schemas, foreign keys and indexes,
 * created in one transaction.
 *
 * Processes that start together take turns, as with `migrateDatabase`.
 *
 * @param source - A handle from `Brick.Database` (its tables, on the `Database` service it provides), or the tables as an array or record, with `db`.
 * @param db - The drizzle database, when `source` is tables.
 * @example
 * yield* syncSchema(database);
 */
export function syncSchema<TDb>(
  source: DatabaseHandle<TDb, any, any>,
): Effect.Effect<void, unknown, DatabaseService<TDb>>;
export function syncSchema(
  source: readonly Table[] | Record<string, unknown>,
  db: unknown,
): Effect.Effect<void, unknown>;
export function syncSchema(
  source:
    | DatabaseHandle<any, any, any>
    | readonly Table[]
    | Record<string, unknown>,
  db?: unknown,
): Effect.Effect<void, unknown, any> {
  return Effect.gen(function* () {
    const handle = isDatabaseHandle(source) ? source : undefined;
    const target: any = handle ? yield* handle.Database : db;
    // A schema record can hold enums and relations next to the tables.
    const tables = (
      Array.isArray(source)
        ? source
        : Object.values(handle ? handle.tables : source)
    ).filter((value) => is(value, Table)) as Table[];
    if (!target || tables.length === 0) return;
    const postgres = is(tables[0], PgTable);
    yield* exclusively(
      target,
      postgres,
      missingTables(target, tables).pipe(
        Effect.map((missing) => missing.length > 0),
      ),
      postgres
        ? createMissingPostgresTables(target, tables as PgTable[])
        : Effect.forEach(
            tables,
            (table) =>
              run(target, generateSQLiteTableDdl(table)).pipe(
                Effect.catchCause((cause) =>
                  warn(`Failed to create table: ${cause}`),
                ),
              ),
            { discard: true },
          ),
    );
  });
}
