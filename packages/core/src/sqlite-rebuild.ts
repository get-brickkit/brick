import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql, type SQL } from "drizzle-orm";
import type { MigrationMeta } from "drizzle-orm/migrator";
import { SQLiteDialect } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";

/*
 * drizzle-kit changes some things of a SQLite table by rebuilding it: it makes
 * `__new_<table>`, copies the columns it knows, drops the old table and gives
 * the new one its name. A column that came from another git branch is not
 * copied, and would be gone with its values. So the copy is completed when it
 * runs, from the table as it is at that moment: no SQL written before can fit
 * databases that ran different branches. The snapshot that a migration follows
 * says which columns its rebuild knew, so one it left out on purpose is told
 * from one it never saw. Every other statement runs as it is.
 */

const dialect = /* @__PURE__ */ new SQLiteDialect();
const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
/** SQLite compares the names of tables and columns without case. */
const key = (name: string) => name.toLowerCase();
const NAME = '[`"]([^`"]+)[`"]';
const START = "^(?:\\s|--[^\\n]*\\n)*";

/** The statements this file acts on, as drizzle-kit writes them. A rebuild written another way runs as it is. */
const COPY = new RegExp(
  `${START}INSERT INTO\\s+[\`"]__new_([^\`"]+)[\`"]\\s*\\(((?:[\`"][^\`"]+[\`"]|[^)\`"])*)\\)\\s*SELECT\\s+([^]*?)\\s+FROM\\s+${NAME}([^]*)$`,
  "i",
);
const RENAME = new RegExp(
  `${START}ALTER TABLE\\s+[\`"]__new_([^\`"]+)[\`"]\\s+RENAME TO\\s+${NAME}\\s*;?\\s*$`,
  "i",
);
interface Entry {
  name: string;
  /** The SQL of a column's default. */
  default?: string | null;
}

interface Snapshot {
  id: string;
  /** Since drizzle-kit 1.0. */
  prevIds?: string[];
  /** The one that it follows, in drizzle-kit 0.31. */
  prevId?: string;
  /** Every table, column and index, since drizzle-kit 1.0. */
  ddl?: (Entry & { entityType: string; table?: string })[];
  /** The tables, in drizzle-kit 0.31. */
  tables?: Record<
    string,
    {
      name: string;
      columns: Record<string, Entry>;
      indexes?: Record<string, Entry>;
    }
  >;
}

/** A table's columns or indexes in a snapshot, or nothing when it has no such table. */
const entriesIn = (
  snapshot: Snapshot,
  kind: "columns" | "indexes",
  table: string,
): Entry[] =>
  snapshot.ddl?.filter(
    (it) => it.entityType === kind && key(it.table!) === table,
  ) ??
  Object.values(snapshot.tables ?? {})
    .filter((it) => key(it.name) === table)
    .flatMap((it) => Object.values(it[kind] ?? {}));

const namesIn = (...of: Parameters<typeof entriesIn>) =>
  entriesIn(...of).map((it) => key(it.name));

const tablesIn = (snapshot: Snapshot) =>
  (
    snapshot.ddl?.filter((it) => it.entityType === "tables") ??
    Object.values(snapshot.tables ?? {})
  ).map((it) => key(it.name));

/** A migration, with what a `meta/_journal.json` says of its snapshot. */
export interface Migration extends MigrationMeta {
  /** The snapshot's file, when it is not the `snapshot.json` in the migration's own folder. */
  snapshot?: string;
  /** The journal's tags with this migration's number, when there are several: they share one snapshot file, and nothing says whose it is. */
  shared?: string[];
}

/** Reads the snapshots of a folder when they are asked for, so most migrations read none. */
class Snapshots {
  readonly #read = new Map<number, Snapshot | undefined>();
  constructor(
    readonly folder: string,
    readonly migrations: readonly Migration[],
  ) {}

  /** The snapshot of the migration at `index`, or `undefined` when there is none to read. */
  at(index: number): Snapshot | undefined {
    if (!this.#read.has(index)) {
      let snapshot: Snapshot | undefined;
      try {
        const { name, snapshot: file, shared } = this.migrations[index]!;
        if (!shared)
          snapshot = JSON.parse(
            readFileSync(
              file ?? join(this.folder, name!, "snapshot.json"),
              "utf8",
            ),
          );
      } catch {
        // Not there, or not JSON: what the migration knew cannot be told.
      }
      this.#read.set(index, snapshot);
    }
    return this.#read.get(index);
  }

  /** The migrations that the one at `index` follows, or `undefined` when one is missing. */
  parents(index: number): number[] | undefined {
    const snapshot = this.at(index);
    if (!snapshot) return undefined;
    const before = Array.from({ length: index }, (_, step) => index - 1 - step);
    const ids = snapshot.prevIds ?? (snapshot.prevId && [snapshot.prevId]);
    if (!ids) {
      const previous = before.find((it) => this.at(it));
      return previous === undefined ? undefined : [previous];
    }
    const parents = ids.map((id) =>
      before.find((it) => this.at(it)?.id === id),
    );
    return parents.length && parents.every((it) => it !== undefined)
      ? parents
      : undefined;
  }

  /** What the migration at `index` started from, or `undefined` when that cannot be told. */
  known(index: number, kind: "columns" | "indexes", table: string) {
    const parents = this.parents(index);
    if (!parents) return undefined;
    const after = tablesIn(this.at(index)!);
    return new Set(
      parents.flatMap((it) => {
        const snapshot = this.at(it)!;
        const tables = tablesIn(snapshot);
        // The migration gave the table its name: it is one of those that are gone.
        const from = tables.includes(table)
          ? [table]
          : tables.filter((each) => !after.includes(each));
        return from.flatMap((each) => namesIn(snapshot, kind, each));
      }),
    );
  }

  /**
   * Whether the snapshot at `index` can be that of another migration: one is
   * missing, and this one has other columns than the rebuild makes. `brick db
   * generate` before 0.20 left that when two tags of a journal had one number.
   */
  misplaced(index: number, table: string, made: ReadonlySet<string>): boolean {
    const own = new Set(namesIn(this.at(index)!, "columns", table));
    return (
      own.symmetricDifference(made).size > 0 &&
      this.migrations.some((_, it) => !this.at(it))
    );
  }

  /** What to restore when nothing tells what the migration at `index` started from. */
  lost(index: number): string {
    const fileOf = (it: number) => {
      const { name, snapshot } = this.migrations[it]!;
      return snapshot ?? join(this.folder, name!, "snapshot.json");
    };
    const missing = [...this.migrations.keys()].filter((it) => !this.at(it));
    // The nearest one before it is the likely one. A misplaced snapshot can belong to a later one.
    const file = missing.findLast((it) => it <= index) ?? missing[0];
    return file === undefined
      ? `Restore the snapshot that ${fileOf(index)} follows from git, and deploy it with the SQL.`
      : `Restore ${fileOf(file)} from git, and deploy it with the SQL. This lists the commits that had it: git log --all -- ${fileOf(file)}${
          // `brick db generate` can have moved the folder without it.
          this.migrations[file]!.snapshot ? "" : ` ${join(this.folder, "meta")}`
        }`;
  }

  /** The migration at `index` and every one that it follows. */
  history(index: number): Set<number> {
    const history = new Set([index]);
    // The loop also visits the indexes it adds.
    for (const each of history)
      for (const parent of this.parents(each) ?? []) history.add(parent);
    return history;
  }

  /** Whether the migration at `index` itself adds or drops a column or an index of a table. */
  changes(
    index: number,
    change: "added" | "dropped",
    kind: "columns" | "indexes",
    table: string,
    name: string,
  ): boolean {
    const snapshot = this.at(index);
    if (!snapshot) return false;
    const before = this.known(index, kind, table)?.has(name) ?? false;
    const after = namesIn(snapshot, kind, table).includes(name);
    return change === "added" ? !before && after : before && !after;
  }

  /** The migration at `index` and every one that follows it. */
  line(index: number): number[] {
    const line = new Set([index]);
    for (let it = index + 1; it < this.migrations.length; it++)
      if (this.parents(it)?.some((parent) => line.has(parent))) line.add(it);
    return [...line];
  }

  /** Whether another branch than that of the migration at `index` added or dropped a column. */
  elsewhere(
    index: number,
    change: "added" | "dropped",
    table: string,
    name: string,
  ): boolean {
    const own = this.history(index).union(new Set(this.line(index)));
    return this.migrations.some(
      (_, it) =>
        !own.has(it) && this.changes(it, change, "columns", table, name),
    );
  }
}

/** The part of drizzle's transaction that runs statements. */
interface Tx {
  run(query: SQL): Effect.Effect<unknown, unknown>;
  all(query: SQL): Effect.Effect<unknown[], unknown>;
}

/** The part of drizzle's Effect session that its migrator uses. */
interface Session {
  run(query: SQL): Effect.Effect<any, any>;
  objects(...args: any[]): Effect.Effect<any, any>;
  transaction(use: (tx: Tx) => Effect.Effect<any, any>): any;
}

interface LiveColumn {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  /** Not 0 for a column of the primary key. */
  pk: number;
  /** Not 0 for a generated column, which no rebuild copies. */
  hidden: number;
}

/** A default that `ADD COLUMN` takes without brackets: any other is an expression. */
const LITERAL =
  /^([+-]?[\d.]+(e[+-]?\d+)?|x?'([^']|'')*'|"[^"]*"|null|true|false|current_\w+)$/i;

/** Marks a statement with the migration it is from: the migrator hands over the text alone. */
const mark = (index: number, statement: string) =>
  `/*brick ${index}*/${statement}`;
const MARK = /^\/\*brick (\d+)\*\//;

/**
 * The migrations and the session to give drizzle's SQLite migrator, so that a
 * rebuild keeps the columns and indexes it never knew.
 */
export function keepingColumns(
  folder: string,
  migrations: readonly Migration[],
  session: Session,
): { migrations: MigrationMeta[]; session: Session } {
  const snapshots = new Snapshots(folder, migrations);
  /** The indexes to make again once a new table has its name. */
  const indexes = new Map<string, { sql: string; columns: string[] }[]>();

  const columnsOf = (tx: Tx, table: string) =>
    tx.all(
      sql`select name, type, "notnull", dflt_value, pk, hidden from pragma_table_xinfo(${table})`,
    ) as Effect.Effect<LiveColumn[], unknown>;

  /** Runs the copy of a rebuild with every column that the old and the new table should share. */
  const copy = (
    tx: Tx,
    index: number,
    [, table, into, from, old, rest]: string[],
  ) =>
    Effect.gen(function* () {
      const target = `__new_${table}`;
      const live = yield* columnsOf(tx, old!);
      const made = new Map(
        (yield* columnsOf(tx, target)).map((it) => [key(it.name), it]),
      );
      // A name can hold a comma or a bracket, so a quoted one is read as a whole.
      let names: string[] = into!.match(/[`"][^`"]+[`"]|[^\s,`"]+/g) ?? [];
      const plain = (it: string) => key(it.replace(/[`"]/g, ""));
      // A list that somebody changed can hold expressions: what is there stays, and columns are added.
      const same =
        plain(from!).replace(/\s/g, "") === plain(into!).replace(/\s/g, "");
      const copied = new Set(names.map(plain));

      const told = snapshots.known(index, "columns", key(old!));
      const known =
        told && snapshots.misplaced(index, key(table!), new Set(made.keys()))
          ? undefined
          : told;
      const { name: migration } = migrations[index]!;
      /** The tags with one number that hide the snapshot of this migration, or one it follows. */
      const shared = migrations
        .slice(0, index + 1)
        .findLast((it) => it.shared)?.shared;
      /** Whether the old table has a row, or one that `where` finds. */
      const some = (where = "") =>
        Effect.map(
          tx.all(sql.raw(`SELECT 1 FROM ${quote(old!)}${where} LIMIT 1`)),
          (rows) => rows.length > 0,
        );
      /** Stops before the rebuild loses or makes up a value, when no snapshot says what it knew. */
      const unsure = (what: string, does: string, unmerged: string) =>
        Effect.fail(
          new Error(
            `${migration} rebuilds ${table} and ${does} ${what}. Brick cannot tell whether that is on purpose or comes from another git branch, because ${
              shared
                ? `${shared.join(" and ")} in ${join(folder, "meta", "_journal.json")} have the same number and share one snapshot. Nothing was applied. Give each its own number, in the journal and in the names of its SQL file and its snapshot, and restore the snapshot of each from git.`
                : `the snapshot of ${migration}, or of the migration it follows, is missing in ${folder}. Nothing was applied.\n${snapshots.lost(index)}\nIf you never merged two git branches with migrations here, and nobody changed this table with \`brick db push\` or by hand, ${unmerged}`
            }`,
          ),
        );
      /** How to give a column of the new table a value before the rebuild copies it. */
      const addFirst = ({ name, type, notnull, dflt_value }: LiveColumn) => {
        const value =
          dflt_value !== null &&
          LITERAL.test(dflt_value) &&
          !/^(null|current_)/i.test(dflt_value)
            ? dflt_value
            : /int|real|num/i.test(type)
              ? "0"
              : "'a value'";
        return `add the column to this database, with the value that the old rows should have, and migrate again. For example: ALTER TABLE ${quote(old!)} ADD COLUMN ${quote(name)} ${type}${notnull ? ` NOT NULL DEFAULT ${value}` : ""};`;
      };
      const lacks = (column: LiveColumn) =>
        Effect.fail(
          new Error(
            `${migration} rebuilds ${table} and copies the column ${column.name}, which this database lacks. Nothing was applied. First ${addFirst(column)}`,
          ),
        );
      const merge = (snapshots.parents(index)?.length ?? 0) > 1;
      const extra: string[] = [];
      for (const column of live) {
        const name = key(column.name);
        if (column.hidden || copied.has(name)) continue;
        const there = made.get(name);
        if (
          there
            ? there.hidden || (!merge && known?.has(name))
            : known?.has(name)
        )
          continue;
        const holdsMoreThan = (value: string) =>
          some(` WHERE ${quote(column.name)} IS NOT (${value})`);
        if (!there && !known) {
          if (shared || (yield* holdsMoreThan("NULL"))) {
            // SQLite does not drop a column that has an index or a foreign key.
            const indexed = (yield* tx.all(
              sql`select distinct it.name from pragma_index_list(${old!}) it, pragma_index_info(it.name) on_column where it.origin = 'c' and lower(on_column.name) = ${name}`,
            )) as { name: string }[];
            return yield* unsure(
              column.name,
              "does not copy",
              `the migration drops the column on purpose: back up the database, ${
                column.notnull ? "drop" : "empty"
              } the column yourself, and migrate again. For example: ${
                column.notnull
                  ? [
                      ...indexed.map((it) => `DROP INDEX ${quote(it.name)};`),
                      `ALTER TABLE ${quote(old!)} DROP COLUMN ${quote(column.name)};`,
                    ].join(" ")
                  : `UPDATE ${quote(old!)} SET ${quote(column.name)} = NULL;`
              }`,
            );
          }
          // It holds no value, and a folder without a merge can drop it on purpose.
          yield* Effect.log(
            `${migration} rebuilds ${table} and drops the empty column ${column.name}. A snapshot is missing in ${folder}, so Brick cannot tell whether another git branch made it`,
          );
          continue;
        }
        const line = snapshots.line(index);
        const does = (it: number, change: "added" | "dropped") =>
          snapshots.changes(it, change, "columns", key(table!), name);
        const again = there ? undefined : line.find((it) => does(it, "added"));
        const gone =
          there &&
          line.some(
            (it) =>
              does(it, "dropped") &&
              snapshots.elsewhere(it, "added", key(table!), name),
          );
        if (again !== undefined || gone) {
          const used = yield* holdsMoreThan("NULL");
          if (again !== undefined) {
            const later = entriesIn(
              snapshots.at(again)!,
              "columns",
              key(table!),
            ).find((it) => key(it.name) === name);
            const value = column.dflt_value;
            // Its branch adds the column later, and that gives every row the value it has now.
            if (
              !used ||
              (value !== null &&
                later?.default === value &&
                !(yield* holdsMoreThan(value)))
            )
              continue;
          } else if (used)
            return yield* Effect.fail(
              new Error(
                `${migrations[index]!.name} adds ${table}.${column.name}, which another git branch added too, and a later migration drops it. The values that this database has in it would be lost, so nothing was applied.`,
              ),
            );
        }
        if (!there)
          yield* tx.run(sql.raw(yield* definition(tx, target, old!, column)));
        extra.push(quote(column.name));
      }

      const present = new Set(live.map((it) => key(it.name)));
      // drizzle-kit 0.31 copied a column that the rebuild adds from the old table
      // too, in double quotes: SQLite reads a missing name in those as a text.
      for (const name of copied) {
        const column = made.get(name);
        if (present.has(name) || !column) continue;
        const adds = known && !known.has(name);
        if (same) {
          if (adds) {
            // SQLite numbers an INTEGER PRIMARY KEY itself.
            const numbered = column.pk && /^integer$/i.test(column.type);
            if (
              column.notnull &&
              column.dflt_value === null &&
              !numbered &&
              (yield* some())
            )
              return yield* Effect.fail(
                new Error(
                  `${migration} adds the column ${column.name} to ${table}. It is NOT NULL and has no default, and ${table} has rows. Nothing was applied. First ${addFirst(column)}`,
                ),
              );
            names = names.filter((it) => plain(it) !== name);
            continue;
          }
          if (!known && (shared || (yield* some())))
            return yield* unsure(
              column.name,
              "copies the missing column",
              `the migration adds the column itself: ${addFirst(column)}`,
            );
          // An empty table gets nothing from a name in double quotes, and keeps the column.
          if (!known && key(into!).includes(`"${name}"`)) continue;
          // Another branch dropped the column or gave it another name. A merge
          // says that the app has it all the same; another rebuild did not know.
          if (
            !merge &&
            !snapshots.elsewhere(index, "dropped", key(old!), name)
          ) {
            if (yield* some()) return yield* lacks(column);
            continue;
          }
          names = names.filter((it) => plain(it) !== name);
          if (!merge)
            yield* tx.run(
              sql.raw(
                `ALTER TABLE ${quote(target)} DROP COLUMN ${quote(name)}`,
              ),
            );
        } else if (
          key(from!)
            // An alias reads no column.
            .replace(/\bas\s+"[^"]+"/g, "")
            .includes(`"${name}"`) &&
          (yield* some())
        )
          return yield* lacks(column);
      }

      const columns = [...names, ...extra].join(", ");
      const values = same ? columns : [from, ...extra].join(", ");
      yield* tx.run(
        sql.raw(
          `INSERT INTO ${quote(target)} (${columns}) SELECT ${values} FROM ${quote(old!)}${rest}`,
        ),
      );
      if (extra.length)
        yield* Effect.log(
          `${migrations[index]!.name} rebuilds ${table} and did not know ${extra.join(", ")}: kept. A UNIQUE, CHECK or COLLATE on them is gone until the migration of \`brick db generate --merge\` runs`,
        );

      const knownIndexes =
        known && snapshots.known(index, "indexes", key(old!));
      const found = (yield* tx.all(
        sql`select name, sql from sqlite_master where type = 'index' and sql is not null and lower(tbl_name) = ${key(old!)}`,
      )) as { name: string; sql: string }[];
      const unknown: { sql: string; columns: string[] }[] = [];
      for (const each of found) {
        const name = key(each.name);
        if (!knownIndexes) {
          const again = migrations[index]!.sql.some(
            (it) =>
              /^\s*CREATE\s+(UNIQUE\s+)?INDEX/i.test(it) &&
              it.toLowerCase().includes(`\`${name}\``),
          );
          if (again) continue;
          if (shared)
            return yield* unsure(
              each.name,
              "does not make again the index",
              "",
            );
          // It holds no value, and a folder without a merge can drop it on purpose.
          yield* Effect.log(
            `${migration} rebuilds ${table} and drops the index ${each.name}. A snapshot is missing in ${folder}, so Brick cannot tell whether another git branch made it`,
          );
          continue;
        }
        if (knownIndexes.has(name)) continue;
        const on = (yield* tx.all(
          sql`select name from pragma_index_info(${each.name}) where name is not null`,
        )) as { name: string }[];
        const columns = on.map((it) => key(it.name));
        // This migration or one that follows makes the index itself, or drops a column of it.
        const own = snapshots
          .line(index)
          .some(
            (it) =>
              snapshots.changes(it, "added", "indexes", key(table!), name) ||
              columns.some((column) =>
                snapshots.changes(
                  it,
                  "dropped",
                  "columns",
                  key(table!),
                  column,
                ),
              ),
          );
        if (!own) unknown.push({ sql: each.sql, columns });
      }
      indexes.set(key(table!), unknown);
    });

  /** Adds a column to the new, empty table as the old one has it. */
  const definition = (
    tx: Tx,
    target: string,
    old: string,
    column: LiveColumn,
  ) =>
    Effect.gen(function* () {
      const references = (yield* tx.all(
        sql`select id, "table" as target, "from" as source, "to" as reference, on_update, on_delete from pragma_foreign_key_list(${old})`,
      )) as {
        id: number;
        target: string;
        source: string;
        reference: string | null;
        on_update: string;
        on_delete: string;
      }[];
      const own = references.find((it) => key(it.source) === key(column.name));
      const alone =
        own && references.filter((it) => it.id === own.id).length === 1;
      const value = column.dflt_value;
      const literal = value !== null && LITERAL.test(value);
      return [
        `ALTER TABLE ${quote(target)} ADD COLUMN ${quote(column.name)} ${column.type}`,
        ...(column.notnull ? ["NOT NULL"] : []),
        ...(value === null
          ? []
          : [`DEFAULT ${literal ? value : `(${value})`}`]),
        ...(alone
          ? [
              `REFERENCES ${quote(own.target)}${own.reference ? ` (${quote(own.reference)})` : ""} ON UPDATE ${own.on_update} ON DELETE ${own.on_delete}`,
            ]
          : []),
      ].join(" ");
    });

  /** Makes the indexes again that went with the old table, except one on a column that is gone too. */
  const restoreIndexes = (tx: Tx, table: string) =>
    Effect.gen(function* () {
      const present = new Set(
        (yield* columnsOf(tx, table)).map((it) => key(it.name)),
      );
      for (const index of indexes.get(key(table)) ?? []) {
        // SQLite would read a missing name in double quotes as a text.
        if (!index.columns.every((name) => present.has(name))) continue;
        // An expression or a WHERE can name a column too, which only SQLite can tell.
        yield* Effect.catchIf(
          tx.run(sql.raw(index.sql)),
          (error) => /no such column/.test(String((error as Error).cause)),
          () => Effect.void,
        );
      }
      indexes.delete(key(table));
    });

  const step = (tx: Tx, query: SQL): Effect.Effect<unknown, unknown> => {
    const text = dialect.sqlToQuery(query).sql;
    const marked = MARK.exec(text);
    if (!marked) return tx.run(query);
    const statement = text.slice(marked[0].length);
    const index = Number(marked[1]);
    const run = tx.run(sql.raw(statement));

    const copying = COPY.exec(statement);
    if (copying && key(copying[1]!) === key(copying[4]!))
      return copy(tx, index, [...copying]);
    const renaming = RENAME.exec(statement);
    if (renaming) return Effect.andThen(run, restoreIndexes(tx, renaming[2]!));
    return run;
  };

  return {
    migrations: migrations.map((migration, index) => ({
      ...migration,
      sql: migration.sql.map((statement) =>
        [COPY, RENAME].some((it) => it.test(statement))
          ? mark(index, statement)
          : statement,
      ),
    })),
    session: {
      run: (query) => session.run(query),
      objects: (...args) => session.objects(...args),
      transaction: (use) =>
        session.transaction((tx) =>
          use({
            run: (query) => step(tx, query),
            all: (query) => tx.all(query),
          }),
        ),
    },
  };
}
