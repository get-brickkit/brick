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
 * from one it never saw. In the same way, a column or an index that two branches
 * both added or both dropped is changed once.
 */

const dialect = /* @__PURE__ */ new SQLiteDialect();
const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
/** SQLite compares the names of tables and columns without case. */
const key = (name: string) => name.toLowerCase();
const NAME = '[`"]([^`"]+)[`"]';
const START = "^(?:\\s|--[^\\n]*\\n)*";

/** The statements this file acts on, as drizzle-kit writes them. A rebuild written another way runs as it is. */
const COPY = new RegExp(
  `${START}INSERT INTO\\s+[\`"]__new_([^\`"]+)[\`"]\\s*\\(([^)]*)\\)\\s*SELECT\\s+([^]*?)\\s+FROM\\s+${NAME}([^]*)$`,
  "i",
);
const RENAME = new RegExp(
  `${START}ALTER TABLE\\s+[\`"]__new_([^\`"]+)[\`"]\\s+RENAME TO\\s+${NAME}\\s*;?\\s*$`,
  "i",
);
const INDEX = new RegExp(
  `${START}CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+${NAME}\\s+ON\\s+${NAME}\\s*\\(([^)]*)\\)`,
  "i",
);

/** One change of a column or an index, which two branches can both have made. */
const CHANGES = (
  [
    [
      "columns",
      "added",
      `ALTER TABLE\\s+${NAME}\\s+ADD\\s+(?:COLUMN\\s+)?${NAME}`,
    ],
    [
      "columns",
      "dropped",
      `ALTER TABLE\\s+${NAME}\\s+DROP\\s+(?:COLUMN\\s+)?${NAME}`,
    ],
    ["indexes", "added", `CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+${NAME}`],
    ["indexes", "dropped", `DROP INDEX\\s+${NAME}`],
  ] as const
).map(
  ([kind, change, form]) =>
    [kind, change, new RegExp(`${START}${form}`, "i")] as const,
);

interface Snapshot {
  id: string;
  /** Missing in the snapshots of drizzle-kit 0.31, whose journal was one list. */
  prevIds?: string[];
  /** Every table, column and index, since drizzle-kit 1.0. */
  ddl?: { entityType: string; table?: string; name: string }[];
  /** The tables, in drizzle-kit 0.31. */
  tables?: Record<
    string,
    {
      name: string;
      columns: Record<string, { name: string }>;
      indexes?: Record<string, { name: string }>;
    }
  >;
}

/** The names of a table's columns or indexes in a snapshot, or nothing when it has no such table. */
function namesIn(
  snapshot: Snapshot,
  kind: "columns" | "indexes",
  table: string,
): string[] {
  const found =
    snapshot.ddl?.filter(
      (it) => it.entityType === kind && key(it.table!) === table,
    ) ??
    Object.values(snapshot.tables ?? {})
      .filter((it) => key(it.name) === table)
      .flatMap((it) => Object.values(it[kind] ?? {}));
  return found.map((it) => key(it.name));
}

const tablesIn = (snapshot: Snapshot) =>
  (
    snapshot.ddl?.filter((it) => it.entityType === "tables") ??
    Object.values(snapshot.tables ?? {})
  ).map((it) => key(it.name));

/** Reads the snapshots of a folder when they are asked for, so most migrations read none. */
class Snapshots {
  readonly #read = new Map<number, Snapshot | undefined>();
  constructor(
    readonly folder: string,
    readonly migrations: readonly MigrationMeta[],
  ) {}

  /** The snapshot of the migration at `index`, or `undefined` when there is none to read. */
  at(index: number): Snapshot | undefined {
    if (!this.#read.has(index)) {
      let snapshot: Snapshot | undefined;
      try {
        const { name } = this.migrations[index]!;
        const file = join(this.folder, name!, "snapshot.json");
        snapshot = JSON.parse(readFileSync(file, "utf8"));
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
    if (!snapshot.prevIds) {
      const previous = before.find((it) => this.at(it));
      return previous === undefined ? undefined : [previous];
    }
    const parents = snapshot.prevIds.map((id) =>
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

  /** The migration at `index` and every one that it follows. */
  history(index: number): Set<number> {
    const history = new Set([index]);
    // The loop also visits the indexes it adds.
    for (const each of history)
      for (const parent of this.parents(each) ?? []) history.add(parent);
    return history;
  }

  /** Whether the folder has a migration of another branch than that of the one at `index`. */
  forked(index: number): boolean {
    const own = this.history(index);
    return this.migrations.some(
      (_, it) => !own.has(it) && this.at(it) && !this.history(it).has(index),
    );
  }

  /**
   * Whether another branch than that of the migration at `index` added a column
   * or an index, or dropped it. A new name counts as both. An index is looked
   * for in every table.
   */
  elsewhere(
    index: number,
    change: "added" | "dropped",
    kind: "columns" | "indexes",
    name: string,
    table?: string,
  ): boolean {
    const own = this.history(index);
    return this.migrations.some((_, it) => {
      const snapshot = own.has(it) ? undefined : this.at(it);
      if (!snapshot) return false;
      const has = (each: string) => {
        const before = this.known(it, kind, each)?.has(name) ?? false;
        const after = namesIn(snapshot, kind, each).includes(name);
        return change === "added" ? !before && after : before && !after;
      };
      return (
        (table ? [table] : tablesIn(snapshot)).some(has) &&
        !this.history(it).has(index)
      );
    });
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
  /** Not 0 for a generated column, which no rebuild copies. */
  hidden: number;
}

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
  migrations: readonly MigrationMeta[],
  session: Session,
): { migrations: MigrationMeta[]; session: Session } {
  const snapshots = new Snapshots(folder, migrations);
  /** The indexes to make again once a new table has its name. */
  const indexes = new Map<string, { sql: string; columns: string[] }[]>();

  const columnsOf = (tx: Tx, table: string) =>
    tx.all(
      sql`select name, type, "notnull", dflt_value, hidden from pragma_table_xinfo(${table})`,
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
      const names = (list: string) => list.split(",").map((it) => it.trim());
      const plain = (it: string) => key(it.replace(/^[`"]|[`"]$/g, ""));
      let pairs = names(into!).map((name) => [name, name]);
      // A list that somebody changed can hold expressions: what is there stays, and columns are added.
      const same =
        names(from!).map(plain).join() === names(into!).map(plain).join();
      const copied = new Set(names(into!).map(plain));

      const known = snapshots.known(index, "columns", key(old!));
      const merge = (snapshots.parents(index)?.length ?? 0) > 1;
      const extra: string[] = [];
      for (const column of live) {
        const name = key(column.name);
        if (column.hidden || copied.has(name)) continue;
        const there = made.get(name);
        if (
          there
            ? there.hidden || (!merge && known?.has(name))
            : !known || known.has(name)
        )
          continue;
        if (!there)
          yield* tx.run(sql.raw(yield* definition(tx, target, old!, column)));
        extra.push(quote(column.name));
      }

      if (same) {
        const present = new Set(live.map((it) => key(it.name)));
        for (const name of copied) {
          if (present.has(name)) continue;
          // Another branch dropped the column or gave it another name. A merge
          // says that the app has it all the same; another rebuild did not know.
          if (merge) pairs = pairs.filter(([it]) => plain(it!) !== name);
          else if (
            snapshots.elsewhere(index, "dropped", "columns", name, key(old!))
          ) {
            pairs = pairs.filter(([it]) => plain(it!) !== name);
            yield* tx.run(
              sql.raw(
                `ALTER TABLE ${quote(target)} DROP COLUMN ${quote(name)}`,
              ),
            );
          }
        }
      }

      const columns = [...pairs.map(([it]) => it!), ...extra].join(", ");
      const values = same ? columns : [from, ...extra].join(", ");
      yield* tx.run(
        sql.raw(
          `INSERT INTO ${quote(target)} (${columns}) SELECT ${values} FROM ${quote(old!)}${rest}`,
        ),
      );
      if (extra.length)
        yield* Effect.log(
          `${migrations[index]!.name} rebuilds ${table} and did not know ${extra.join(", ")}: kept`,
        );

      const knownIndexes = snapshots.known(index, "indexes", key(old!));
      const found = (yield* tx.all(
        sql`select name, sql from sqlite_master where type = 'index' and sql is not null and lower(tbl_name) = ${key(old!)}`,
      )) as { name: string; sql: string }[];
      const unknown: { sql: string; columns: string[] }[] = [];
      for (const index of found) {
        if (!knownIndexes || knownIndexes.has(key(index.name))) continue;
        const on = (yield* tx.all(
          sql`select name from pragma_index_info(${index.name}) where name is not null`,
        )) as { name: string }[];
        unknown.push({ sql: index.sql, columns: on.map((it) => key(it.name)) });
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
      const literal =
        value !== null &&
        /^([+-]?[\d.]+(e[+-]?\d+)?|x?'([^']|'')*'|"[^"]*"|null|true|false|current_\w+)$/i.test(
          value,
        );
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
    const indexing = INDEX.exec(statement);
    if (indexing) {
      // A rebuild makes the indexes it knew again, also on a column that another branch dropped.
      const [, , table, list] = indexing.map((it) => key(it));
      return Effect.flatMap(columnsOf(tx, table!), (columns) => {
        const there = new Set(columns.map((it) => key(it.name)));
        return [...list!.matchAll(new RegExp(NAME, "g"))].some(
          ([, name]) =>
            !there.has(name!) &&
            snapshots.elsewhere(index, "dropped", "columns", name!, table),
        )
          ? Effect.void
          : once(tx, index, statement);
      });
    }
    return once(tx, index, statement);
  };

  /** Runs a statement, unless another branch did the same and this database ran it. */
  const once = (tx: Tx, index: number, statement: string) => {
    const run = tx.run(sql.raw(statement));
    for (const [kind, change, form] of CHANGES) {
      const found = form.exec(statement);
      if (!found) continue;
      const [table, name] =
        kind === "columns" ? [found[1]!, found[2]!] : [undefined, found[1]!];
      return Effect.flatMap(
        table
          ? Effect.map(columnsOf(tx, table), (columns) =>
              columns.some((it) => key(it.name) === key(name)),
            )
          : Effect.map(
              tx.all(
                sql`select 1 from sqlite_master where type = 'index' and lower(name) = ${key(name)}`,
              ),
              (rows) => rows.length > 0,
            ),
        (there) =>
          there === (change === "added") &&
          // An index can also be gone because a column went, so any other branch explains it.
          (kind === "indexes" && change === "dropped"
            ? snapshots.forked(index)
            : snapshots.elsewhere(
                index,
                change,
                kind,
                key(name),
                table && key(table),
              ))
            ? Effect.void
            : kind === "columns" && change === "dropped"
              ? Effect.andThen(dropIndexes(tx, index, table!, name), run)
              : run,
      );
    }
    return run;
  };

  /** Drops the indexes that another branch made on a column, which SQLite asks for before the column goes. */
  const dropIndexes = (tx: Tx, index: number, table: string, column: string) =>
    Effect.gen(function* () {
      const found = (yield* tx.all(
        sql`select distinct list.name as name from pragma_index_list(${table}) list, pragma_index_info(list.name) info where lower(info.name) = ${key(column)}`,
      )) as { name: string }[];
      for (const { name } of found)
        if (snapshots.elsewhere(index, "added", "indexes", key(name)))
          yield* tx.run(sql.raw(`DROP INDEX ${quote(name)}`));
    });

  return {
    migrations: migrations.map((migration, index) => ({
      ...migration,
      sql: migration.sql.map((statement) =>
        [COPY, RENAME, ...CHANGES.map(([, , form]) => form)].some((it) =>
          it.test(statement),
        )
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
