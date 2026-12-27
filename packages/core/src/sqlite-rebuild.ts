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
  /** The files of its SQL and its snapshot, when they are not in the migration's own folder. */
  file?: string;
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

  /** What a table had before the first of the migrations that share a number, when that can be read. */
  before(shared: string[], kind: "columns" | "indexes", table: string) {
    let index = this.migrations.findIndex((it) => it.shared === shared);
    while (index >= 0 && !this.at(index)) index--;
    return index < 0
      ? undefined
      : new Set(namesIn(this.at(index)!, kind, table));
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

/** An empty value that fits a column. */
const blank = ({ type }: LiveColumn) =>
  /int|real|num/i.test(type) ? "0" : "''";

/** A default that `ADD COLUMN` takes without brackets: any other is an expression. */
const LITERAL =
  /^([+-]?[\d.]+(e[+-]?\d+)?|x?'([^']|'')*'|"[^"]*"|null|true|false|current_\w+)$/i;

/** The items of a list in SQL: a comma in quotes or in brackets is part of one. */
function itemsOf(list: string): string[] {
  const items: string[] = [];
  let item = "";
  let depth = 0;
  for (const [token] of list.matchAll(
    /'(?:[^']|'')*'|"[^"]*"|`[^`]*`|\[[^\]]*\]|[^]/g,
  )) {
    if (token === "(") depth++;
    if (token === ")") depth--;
    if (token === "," && !depth) {
      items.push(item.trim());
      item = "";
    } else item += token;
  }
  return [...items, item.trim()];
}

/** The names that SQL reads, in quotes or not. */
const namesRead = (text: string) =>
  new Set(
    Array.from(text.matchAll(/'(?:[^']|'')*'|"[^"]+"|`[^`]+`|\w+/g), ([it]) =>
      it.startsWith("'") ? "" : key(it.replace(/["`]/g, "")),
    ),
  );

/** The name, when an item is nothing but one in double quotes. SQLite reads it as a text when no column has it. */
const quotedName = (item: string) => /^"([^"]+)"$/.exec(item)?.[1];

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
  /** The tables before the first statement, each with its SQL. A new database has none. */
  let before = new Map<string, string>();
  /** The indexes to make again once a new table has its name. */
  const indexes = new Map<string, { sql: string; columns: string[] }[]>();

  const columnsOf = (tx: Tx, table: string) =>
    tx.all(
      sql`select name, type, "notnull", dflt_value, pk, hidden from pragma_table_xinfo(${table})`,
    ) as Effect.Effect<LiveColumn[], unknown>;

  const tablesOf = (tx: Tx) =>
    Effect.map(
      tx.all(
        sql`select name, sql from sqlite_master where type = 'table' and name not like 'sqlite\\_%' escape '\\' and name != '__drizzle_migrations'`,
      ),
      (tables) =>
        new Map(
          (tables as { name: string; sql: string }[]).map((it) => [
            key(it.name),
            it.sql,
          ]),
        ),
    );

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
      const { name: migration, file } = migrations[index]!;
      /** The tags with one number that hide the snapshot of this migration, or one it follows. */
      const shared = migrations
        .slice(0, index + 1)
        .findLast((_, it) => !snapshots.at(it))?.shared;
      /** What was there before the branches that share a number: a guess, for what holds no value. */
      const start = (kind: "columns" | "indexes") =>
        shared && snapshots.before(shared, kind, key(old!));
      /** Every row of a new database comes from the migrations. */
      const fresh = before.size === 0;
      const some = (where = "") =>
        Effect.map(
          tx.all(sql.raw(`SELECT 1 FROM ${quote(old!)}${where} LIMIT 1`)),
          (rows) => rows.length > 0,
        );
      const present = new Set(live.map((it) => key(it.name)));
      const reads = itemsOf(from!);
      const writes = itemsOf(into!);
      /** The columns that a copy which somebody changed reads, such as one that it renames. */
      const used = same ? copied : namesRead(from!);
      const alone = /^\s*;?\s*$/.test(rest!);
      /** Whether the copy is as drizzle-kit 0.31 wrote it. */
      const written =
        alone &&
        reads.length === writes.length &&
        reads.every((it, at) => it === writes[at] && quotedName(it));

      /** Names SQL to run before the rebuild. When this run changed the table already, that is only possible in the file. */
      const first = (statements: string[], now?: string) =>
        now === before.get(key(old!))
          ? `run this on the database, and migrate again:\n${statements.map((it) => `  ${it}`).join("\n")}`
          : `put this in ${file ?? join(folder, migration!, "migration.sql")}, right before the CREATE TABLE of __new_${table}, as an earlier migration that changes ${old} has to run first. Then migrate again:\n${statements.map((it) => `  ${it}\n  --> statement-breakpoint`).join("\n")}`;
      const now = (yield* tablesOf(tx)).get(key(old!));
      const alter = `ALTER TABLE ${quote(old!)}`;

      const isUnique = (column: LiveColumn) =>
        column.pk > 0 ||
        migrations[index]!.sql.some((it) =>
          /^\s*CREATE\s+UNIQUE\s+INDEX[^(]*\(([^)]*)\)/i
            .exec(it)?.[1]
            ?.toLowerCase()
            .includes(`\`${key(column.name)}\``),
        );
      /** The SQL that gives the old table a column of the new one, and what to change in it. */
      const adding = (column: LiveColumn) =>
        Effect.gen(function* () {
          const name = quote(column.name);
          const add = `${alter} ADD COLUMN ${name} ${column.type}`;
          const value = column.dflt_value;
          if (value !== null)
            return {
              statements: [
                `${add};`,
                `UPDATE ${quote(old!)} SET ${name} = (${value});`,
              ],
              hint: "",
            };
          if (!column.notnull) return { statements: [`${add};`], hint: "" };
          const [reference] = (yield* tx.all(
            sql`select "table" as target from pragma_foreign_key_list(${target}) where lower("from") = ${key(column.name)}`,
          )) as { target: string }[];
          const unique = isUnique(column);
          const example = blank(column) === "''" ? "'a value'" : blank(column);
          return reference || unique
            ? {
                statements: [
                  `${add};`,
                  `UPDATE ${quote(old!)} SET ${name} = ${example} WHERE rowid = 1;`,
                ],
                hint: ` Write one UPDATE for each row, with a value ${[
                  ...(unique ? ["that no other row has"] : []),
                  ...(reference ? [`that ${reference.target} has`] : []),
                ].join(" and ")}.`,
              }
            : {
                statements: [`${add} NOT NULL DEFAULT ${example};`],
                hint: ` Write the value that the old rows should have in place of ${example}.`,
              };
        });
      const stop = (...lines: string[]) =>
        Effect.fail(new Error(lines.join("\n")));

      // The columns that the new table has and the old one lacks. drizzle-kit 0.31
      // copied them too, and a rename in the same migration looks the same.
      const missing = written
        ? writes
            .map((it) => made.get(plain(it)))
            .filter((it) => it !== undefined)
            .filter(
              ({ name }) =>
                !present.has(key(name)) &&
                // Without a snapshot, a drop before it can be of its own branch.
                !(
                  known &&
                  snapshots.elsewhere(index, "dropped", key(old!), key(name))
                ),
            )
        : [];
      const added = missing.filter((it) => !known?.has(key(it.name)));
      for (const column of live) {
        const name = key(column.name);
        if (column.hidden || used.has(name) || made.has(name)) continue;
        if (known ? !(known.has(name) && added.length) : fresh) continue;
        if (!(yield* some(` WHERE ${quote(column.name)} IS NOT NULL`)))
          continue;
        if (fresh) {
          yield* Effect.log(
            `${migration} rebuilds ${table}, adds ${added.map((it) => it.name).join(", ")} and leaves out ${column.name}, with the values that an earlier migration gave it. If this was a rename, write them again in a new migration`,
          );
          continue;
        }
        const [next] = added;
        const rename = next && [
          `If ${column.name} was renamed to ${next.name}, keep its values: ${first([`${alter} RENAME COLUMN ${quote(column.name)} TO ${quote(next.name)};`], now)}`,
        ];
        if (known) {
          const adds = yield* Effect.forEach(added, adding);
          return yield* stop(
            `${migration} rebuilds ${table}, adds ${added.map((it) => it.name).join(", ")} and leaves out ${column.name}, which has values. drizzle-kit 0.31 wrote a rename like this too, and the values would be lost. Nothing was applied.`,
            ...rename!,
            `If ${column.name} goes on purpose, back up the database.${adds.map((it) => it.hint).join("")} Then ${first(
              adds.flatMap((it) => it.statements),
              now,
            )}`,
          );
        }
        // SQLite does not drop a column that has an index, and never one of a key.
        const indexed = (yield* tx.all(
          sql`select distinct it.name from pragma_index_list(${old!}) it, pragma_index_info(it.name) on_column where it.origin = 'c' and lower(on_column.name) = ${name}`,
        )) as { name: string }[];
        const keyed =
          column.pk ||
          (yield* tx.all(
            sql`select 1 from pragma_foreign_key_list(${old!}) where lower("from") = ${name}`,
          )).length > 0;
        return yield* stop(
          `${migration} rebuilds ${table} and does not copy ${column.name}, which has values. Brick cannot tell whether that is on purpose or comes from another git branch, because ${
            shared
              ? `${shared.join(" and ")} in ${join(folder, "meta", "_journal.json")} have the same number and share one snapshot`
              : `the snapshot of ${migration}, or of the migration it follows, is missing in ${folder}`
          }. Nothing was applied.`,
          ...(shared
            ? [
                "Give each its own number, in the journal and in the names of its SQL file and its snapshot, and restore the snapshot of each from git.",
              ]
            : [
                snapshots.lost(index),
                "The next steps are only for a folder in which you never merged two git branches with migrations, and a table that nobody changed with `brick db push` or by hand.",
                ...(rename ?? []),
                column.notnull && keyed
                  ? `If ${column.name} goes on purpose, no SQL can empty or drop it first, as it is part of a key: restore the snapshot.`
                  : `If ${column.name} goes on purpose, back up the database. Then ${first(
                      column.notnull
                        ? [
                            ...indexed.map(
                              (it) => `DROP INDEX ${quote(it.name)};`,
                            ),
                            `${alter} DROP COLUMN ${quote(column.name)};`,
                          ]
                        : [
                            `UPDATE ${quote(old!)} SET ${quote(column.name)} = NULL;`,
                          ],
                      now,
                    )}`,
              ]),
        );
      }
      /** The values of the copy that are not a column of the old table. */
      const blanks: [name: string, value: string][] = [];
      for (const column of missing) {
        names = names.filter((it) => plain(it) !== key(column.name));
        // SQLite numbers an INTEGER PRIMARY KEY itself.
        const numbered =
          column.pk &&
          /^integer$/i.test(column.type) &&
          [...made.values()].filter((it) => it.pk).length === 1;
        if (!column.notnull || column.dflt_value !== null || numbered) continue;
        if (!fresh && (yield* some())) {
          const { statements, hint } = yield* adding(column);
          return yield* stop(
            `${migration} rebuilds ${table} and adds ${column.name}, which is NOT NULL and has no default, and ${table} has rows. Nothing was applied.`,
            `Give the old rows a value.${hint} Then ${first(statements, now)}`,
          );
        }
        blanks.push([
          quote(column.name),
          isUnique(column) ? "CAST(rowid AS TEXT)" : blank(column),
        ]);
      }
      // In a copy that somebody changed, an item that is only a name, of a column that is gone.
      if (!written && alone && reads.length === writes.length && !fresh)
        for (const [at, item] of reads.entries()) {
          const name = quotedName(item);
          if (!name || present.has(key(name))) continue;
          if (!known?.has(key(name)) && plain(writes[at]!) !== key(name))
            continue;
          if (yield* some())
            return yield* stop(
              `${migration} rebuilds ${table} and copies "${name}", a column that this database lacks: SQLite would write the text ${name} in every row. Nothing was applied.`,
              `Somebody changed this copy. In ${file ?? join(folder, migration!, "migration.sql")}, write a value such as NULL in place of "${name}" in the SELECT, and migrate again.`,
            );
        }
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
          if (used.has(name)) continue;
          const from = start("columns");
          if (!from || from.has(name)) {
            yield* Effect.log(
              `${migration} rebuilds ${table} and drops ${column.name}, ${fresh ? "with the values that an earlier migration gave it, if any" : "which has no value"}. A snapshot is missing or shared in ${folder}, so Brick cannot tell whether another git branch made it`,
            );
            continue;
          }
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
          const holds = yield* holdsMoreThan("NULL");
          if (again !== undefined) {
            const later = entriesIn(
              snapshots.at(again)!,
              "columns",
              key(table!),
            ).find((it) => key(it.name) === name);
            const value = column.dflt_value;
            // Its branch adds the column later, and that gives every row the value it has now.
            if (
              !holds ||
              (value !== null &&
                later?.default === value &&
                !(yield* holdsMoreThan(value)))
            )
              continue;
          } else if (holds)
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

      if (same)
        for (const name of names.map(plain)) {
          if (present.has(name)) continue;
          // Another branch dropped the column or gave it another name. A merge
          // says that the app has it all the same; another rebuild did not know.
          if (!merge && !snapshots.elsewhere(index, "dropped", key(old!), name))
            continue;
          names = names.filter((it) => plain(it) !== name);
          if (!merge)
            yield* tx.run(
              sql.raw(
                `ALTER TABLE ${quote(target)} DROP COLUMN ${quote(name)}`,
              ),
            );
        }

      // Every old column goes: each row still needs one to be made with.
      if (same && names.length + extra.length + blanks.length === 0) {
        const [column] = missing;
        if (column)
          blanks.push([quote(column.name), `(${column.dflt_value ?? "NULL"})`]);
      }
      const columns = [...names, ...extra, ...blanks.map(([name]) => name)];
      const values = [
        ...(same ? names : [from]),
        ...extra,
        ...blanks.map(([, value]) => value),
      ].join(", ");
      yield* tx.run(
        sql.raw(
          `INSERT INTO ${quote(target)} (${columns.join(", ")}) SELECT ${values} FROM ${quote(old!)}${rest}`,
        ),
      );
      if (extra.length)
        yield* Effect.log(
          `${migrations[index]!.name} rebuilds ${table} and did not know ${extra.join(", ")}: kept. A UNIQUE, CHECK or COLLATE on them is gone until the migration of \`brick db generate --merge\` runs`,
        );

      const knownIndexes = known
        ? snapshots.known(index, "indexes", key(old!))
        : start("indexes");
      const found = (yield* tx.all(
        sql`select name, sql from sqlite_master where type = 'index' and sql is not null and lower(tbl_name) = ${key(old!)}`,
      )) as { name: string; sql: string }[];
      const unknown: { sql: string; columns: string[] }[] = [];
      for (const each of found) {
        const name = key(each.name);
        const again = migrations[index]!.sql.some(
          (it) =>
            /^\s*CREATE\s+(UNIQUE\s+)?INDEX/i.test(it) &&
            it.toLowerCase().includes(`\`${name}\``),
        );
        if (!known && again) continue;
        if (!knownIndexes) {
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
          Effect.gen(function* () {
            before = yield* tablesOf(tx);
            return yield* use({
              run: (query) => step(tx, query),
              all: (query) => tx.all(query),
            });
          }),
        ),
    },
  };
}
