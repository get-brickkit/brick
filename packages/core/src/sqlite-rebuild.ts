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

  #fileOf(index: number): string {
    const { name, snapshot } = this.migrations[index]!;
    return snapshot ?? join(this.folder, name!, "snapshot.json");
  }

  /** The snapshot of the migration at `index`, or `undefined` when there is none to read. */
  at(index: number): Snapshot | undefined {
    if (!this.#read.has(index)) {
      let snapshot: Snapshot | undefined;
      try {
        if (!this.migrations[index]!.shared)
          snapshot = JSON.parse(readFileSync(this.#fileOf(index), "utf8"));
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
    // A copy, as 0.16 needed for a migration by hand at the end of its journal.
    const original = before.find((it) => this.at(it)?.id === snapshot.id);
    if (original !== undefined) return [original];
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

  /** Whether this is a journal in which nothing was merged: each snapshot is there, and follows the one before it or is a copy of it. */
  get unmerged(): boolean {
    return this.migrations.every(
      ({ file }, it) =>
        file &&
        this.at(it) &&
        (it === 0 || this.parents(it)?.join() === String(it - 1)),
    );
  }

  /**
   * Whether the snapshot at `index` can be that of another migration: one is
   * missing, and this one has other columns than the rebuild makes. `brick db
   * generate` up to 0.20.0 left that when two tags of a journal had one number.
   */
  misplaced(index: number, table: string, made: ReadonlySet<string>): boolean {
    const own = new Set(namesIn(this.at(index)!, "columns", table));
    return (
      own.symmetricDifference(made).size > 0 &&
      this.migrations.some((_, it) => !this.at(it))
    );
  }

  /** Whether drizzle-kit made a column of a table in this folder, as far as the snapshots and its SQL tell. */
  makes(table: string, name: string): boolean {
    const [on, column] = [`\`${table}\``, `\`${name}\``];
    return this.migrations.some((migration, it) => {
      const snapshot = this.at(it);
      if (snapshot)
        return namesIn(snapshot, "columns", key(table)).includes(key(name));
      return migration.sql.some(
        (sql) =>
          sql.includes(`ALTER TABLE ${on} ADD ${column} `) ||
          (sql.includes(`ALTER TABLE ${on} RENAME COLUMN `) &&
            // 0.31 has these names in double quotes.
            sql.replaceAll('"', "`").includes(` TO ${column}`)) ||
          (/^\s*CREATE TABLE `/.test(sql) &&
            [on, `\`__new_${table}\``].some((it) =>
              sql.includes(`TABLE ${it} (`),
            ) &&
            sql.includes(`\t${column} `)),
      );
    });
  }

  /** Why nothing tells what the migration at `index` started from, and what to restore. */
  lost(index: number): string {
    const missing = [...this.migrations.keys()].filter((it) => !this.at(it));
    // The nearest one before it is the likely one. A misplaced snapshot can belong to a later one.
    const file = missing.findLast((it) => it <= index) ?? missing[0];
    if (file === undefined)
      return `the snapshot that ${this.#fileOf(index)} follows is missing. Restore it from git, and deploy it with the SQL.`;
    const { shared, snapshot } = this.migrations[file]!;
    if (shared)
      return `${shared.join(" and ")} in ${join(this.folder, "meta", "_journal.json")} have the same number and share one snapshot. Give each its own number, in the journal and in the names of its SQL file and its snapshot, and restore the snapshot of each from git.`;
    // `brick db generate` can have moved the folder without it.
    const old = snapshot ? "" : ` ${join(this.folder, "meta")}`;
    return `${this.#fileOf(file)} is missing. Restore it from git, and deploy it with the SQL. This lists the commits that had it: git log --all -- ${this.#fileOf(file)}${old}`;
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
  /** Not 0 for a generated column, which no rebuild copies. */
  hidden: number;
}

/** The key of a name, in quotes or not. */
const unquoted = (name: string) => key(name.replace(/[`"]/g, ""));

/** The names, texts, numbers and signs of SQL, without its comments. */
const tokensOf = (text: string) =>
  Array.from(
    text.matchAll(
      /'(?:[^']|'')*'|--[^\n]*|\/\*[^]*?\*\/|"[^"]+"|`[^`]+`|\[[^\]]+\]|\d[\w.]*(?:(?<=[eE])[+-]\d+)?|[\p{L}\p{N}_$]+|\S/gu,
    ),
    ([it]) => it,
  ).filter((it) => !/^(--|\/\*)/.test(it));
/** The key of one whole name, in quotes or not. */
const nameOf = (token = "") => key(token.replace(/^["`[]([^]*)["`\]]$/, "$1"));

/** What can stand before a value: nothing, a sign or one of these words. A name after something else is an alias. */
const OPERAND_AFTER =
  /^([^\p{L}\p{N}_$'"`[)]?|distinct|all|case|when|then|else|and|or|not|is|in|like|glob|between|from|where|on|by)$/iu;

/** A column's default in SQL: an expression in brackets. */
const defaultOf = ({ dflt_value: value }: LiveColumn) => {
  if (value === null) return "";
  const literal =
    /^([+-]?[\d.]+(e[+-]?\d+)?|x?'([^']|'')*'|"[^"]*"|null|true|false|current_\w+)$/i.test(
      value,
    );
  return ` DEFAULT ${literal ? value : `(${value})`}`;
};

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
  /** What was there before the first statement: the tables, and the migrations that had run. */
  let before = { tables: new Set<string>(), applied: new Set<string>() };
  /** The indexes to make again once a new table has its name. */
  const indexes = new Map<string, { sql: string; columns: string[] }[]>();

  const columnsOf = (tx: Tx, table: string) =>
    tx.all(
      sql`select name, type, "notnull", dflt_value, hidden from pragma_table_xinfo(${table})`,
    ) as Effect.Effect<LiveColumn[], unknown>;

  const stateOf = (tx: Tx) =>
    Effect.gen(function* () {
      const names = (query: SQL) =>
        Effect.map(
          tx.all(query),
          (rows) => new Set((rows as { name: string }[]).map((it) => it.name)),
        );
      const tables = yield* names(
        sql`select lower(name) as name from sqlite_master where type = 'table'`,
      );
      const applied = yield* (
        names(sql`select name from __drizzle_migrations`)
          // The record of a database that 0.16 made has no names until drizzle adds them.
          .pipe(Effect.orElseSucceed(() => new Set<string>()))
      );
      return { tables, applied };
    });

  const fileOf = (index: number) =>
    migrations[index]!.file ??
    join(folder, migrations[index]!.name!, "migration.sql");

  /**
   * The statement still to run after a copy that makes an index or a column of
   * the table itself, before one that expects it to be there.
   */
  const madeLater = (
    index: number,
    copy: string,
    kind: "index" | "column",
    table: string,
    name: string,
  ): string | undefined => {
    const own = migrations[index]!.sql;
    for (const statement of [
      ...own.slice(own.indexOf(copy) + 1),
      ...migrations
        .slice(index + 1)
        .filter((it) => !before.applied.has(it.name!))
        .flatMap((it) => it.sql),
    ]) {
      const tokens = tokensOf(statement);
      const next = (...words: string[]) =>
        words.includes(key(tokens[0] ?? "")) ? key(tokens.shift()!) : undefined;
      const nextName = () => {
        if (tokens[1] === ".") tokens.splice(0, 2);
        return nameOf(tokens.shift());
      };
      let verb: string | undefined;
      if (kind === "index") {
        verb = next("create", "drop");
        next("unique");
        if (!verb || !next("index")) continue;
        if (next("if")) {
          next("not");
          next("exists");
        }
      } else {
        if (!next("alter") || !next("table") || nextName() !== key(table))
          continue;
        verb = next("add", "drop", "rename");
        next("column");
      }
      if (verb && nextName() === key(name))
        return /create|add/.test(verb) ? statement : undefined;
    }
    return undefined;
  };

  /** The rows with a value in a column, apart from the default that a later statement gives them again. */
  const valued = (column: LiveColumn, later: string | undefined) => {
    const name = quote(column.name);
    const value = column.dflt_value;
    const flat = (text: string) =>
      `${tokensOf(text)
        .map((it) => it.replace(/^default$/i, "DEFAULT"))
        .join(" ")} `;
    const again =
      value !== null &&
      later !== undefined &&
      [value, `(${value})`].some((it) =>
        flat(later).includes(` DEFAULT ${flat(it)}`),
      );
    return ` WHERE ${name} IS NOT NULL${again ? ` AND ${name} IS NOT (${value})` : ""}`;
  };

  /**
   * Stops before a rebuild leaves out a column that has values, when no
   * snapshot says whether that is on purpose. The copy itself can say so: it
   * reads the column, or names it in a comment.
   */
  const settled = (
    index: number,
    [statement, table, select, rest]: string[],
    live: LiveColumn[],
    made: ReadonlyMap<string, LiveColumn>,
    missing: string[],
    some: (where: string) => Effect.Effect<boolean, unknown>,
  ) =>
    Effect.gen(function* () {
      const comment =
        /\/\*\s*without\b([^]*?)\*\//i.exec(select! + rest!)?.[1] ?? "";
      const mentioned = new Set(
        comment
          .match(/"[^"]+"|`[^`]+`|[^,"`]+/g)
          ?.map((it) => nameOf(it.trim())),
      );
      const tokens = tokensOf(select!);
      // With a subquery, a name without its table can be of another one.
      const alone = tokens.some((it) => key(it) === "select") ? "" : table;
      for (const [at, token] of tokens.entries()) {
        const owner = tokens[at - 1] === "." ? tokens[at - 2] : alone;
        // Not a table or a function, and not a column of another table in a JOIN.
        if (
          !/^[.(]$/.test(tokens[at + 1] ?? "") &&
          OPERAND_AFTER.test(tokens[at - 1] ?? "") &&
          nameOf(owner) === key(table!)
        )
          mentioned.add(nameOf(token));
      }
      const left: { column: LiveColumn; held: boolean }[] = [];
      for (const column of live) {
        if (column.hidden || made.has(key(column.name))) continue;
        const later = madeLater(
          index,
          statement!,
          "column",
          table!,
          column.name,
        );
        left.push({ column, held: yield* some(valued(column, later)) });
      }
      const names = (of: typeof left, note = "") =>
        of.map((it) => it.column.name + (it.held ? "" : note)).join(", ");
      const all = names(left, " (no values in this database)");
      // Every row of a new database comes from the migrations.
      const isNew =
        !migrations.some((it) => before.applied.has(it.name!)) &&
        !before.tables.has(key(table!));
      if (
        isNew ||
        !left.some((it) => it.held && !mentioned.has(key(it.column.name)))
      ) {
        if (left.length)
          yield* Effect.log(
            `${migrations[index]!.name} rebuilds ${table} without ${all}`,
          );
        return;
      }
      const known = left.filter((it) =>
        snapshots.makes(table!, it.column.name),
      );
      const foreign = left.filter((it) => !known.includes(it));
      // Each rebuild that is still to run would leave the column out again.
      const files = migrations.flatMap(({ name, sql }, it) =>
        it >= index &&
        !before.applied.has(name!) &&
        sql.some((each) => key(COPY.exec(each)?.[1] ?? "") === key(table!))
          ? [fileOf(it)]
          : [],
      );
      return yield* Effect.fail(
        new Error(
          [
            `${migrations[index]!.name} rebuilds ${table} without these columns: ${all}. Nothing was applied.`,
            ...(known.length
              ? [
                  `Brick cannot tell whether that is on purpose for ${names(known)}, or another git branch made it: ${snapshots.lost(index)}`,
                ]
              : []),
            ...(foreign.length
              ? [
                  `No migration of drizzle-kit in this folder makes ${names(foreign)}: \`brick db push\` did, SQL by hand, or a migration that is not here. Restoring a snapshot does not keep them. To keep them with their values, add this right after the bracket of CREATE TABLE \`__new_${table}\` in ${files.join(" and ")}, and leave the copy as it is: ${foreign
                    .map(
                      ({ column }) =>
                        `\`${column.name}\` ${column.type}${column.notnull && column.dflt_value !== null ? " NOT NULL" : ""}${defaultOf(column)},`,
                    )
                    .join(" ")}`,
                ]
              : []),
            ...(missing.length
              ? [
                  `The copy also adds ${missing.join(", ")}. If one is a new name for a column above, write the old name in its place in the SELECT, in backticks, or its values are lost.`,
                ]
              : []),
            `Only when you never merged two git branches with migrations here, and nobody changed the table with \`brick db push\` or by hand, the migration drops them on purpose. Then, or when no database needs the values, name each one before the semicolon of the copy in ${fileOf(index)}, and migrate again: FROM \`${table}\` /* without ${left.map(({ column: { name } }) => (/^\w+$/.test(name) ? name : quote(name))).join(", ")} */;`,
          ].join("\n"),
        ),
      );
    });

  /** Runs the copy of a rebuild with every column that the old and the new table should share. */
  const copy = (
    tx: Tx,
    index: number,
    [statement, table, into, from, old, rest]: string[],
  ) =>
    Effect.gen(function* () {
      const target = `__new_${table}`;
      const live = yield* columnsOf(tx, old!);
      const made = new Map(
        (yield* columnsOf(tx, target)).map((it) => [key(it.name), it]),
      );
      // A name can hold a comma or a bracket, so a quoted one is read as a whole.
      let names: string[] = into!.match(/[`"][^`"]+[`"]|[^\s,`"]+/g) ?? [];
      // A list that somebody changed can hold expressions: what is there stays, and columns are added.
      const same =
        unquoted(from!).replace(/\s/g, "") ===
        unquoted(into!).replace(/\s/g, "");
      const copied = new Set(names.map(unquoted));

      const later = (kind: "index" | "column", name: string) =>
        madeLater(index, statement!, kind, table!, name);
      const present = new Set(live.map((it) => key(it.name)));
      const makes = new Set(made.keys());
      const own = snapshots.at(index);
      const misplaced = own && snapshots.misplaced(index, key(table!), makes);
      /** The columns that the snapshot of this rebuild has, and its SQL does not make: a merge that a person straightened. */
      const straightened = new Set(
        own && !misplaced
          ? namesIn(own, "columns", key(table!)).filter(
              (it) => present.has(it) && !makes.has(it) && !later("column", it),
            )
          : [],
      );
      // Nothing was merged: the SQL has all that this rebuild has to do.
      const unmerged = snapshots.unmerged && !straightened.size;
      const known =
        unmerged || misplaced
          ? undefined
          : snapshots.known(index, "columns", key(old!));
      const some = (where = "") =>
        Effect.map(
          tx.all(sql.raw(`SELECT 1 FROM ${quote(old!)}${where} LIMIT 1`)),
          (rows) => rows.length > 0,
        );
      // In a copy as drizzle-kit 0.31 wrote it: SQLite reads a missing name in double quotes as a text.
      const missing =
        into!.trim() === from!.trim() &&
        /^\s*;?\s*$/.test(rest!.replace(/--[^\n]*|\/\*[^]*?\*\//g, ""))
          ? names.filter(
              (it) => it.startsWith('"') && !present.has(unquoted(it)),
            )
          : [];
      if (!known && !unmerged)
        yield* settled(
          index,
          [statement!, table!, from!, rest!],
          live.filter((it) => !straightened.has(key(it.name))),
          made,
          missing,
          some,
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
            : !straightened.has(name) && (!known || known.has(name))
        )
          continue;
        if (!there) {
          const again = later("column", column.name);
          if (again && !(yield* some(valued(column, again)))) continue;
        }
        const line = snapshots.line(index);
        const does = (it: number, change: "added" | "dropped") =>
          snapshots.changes(it, change, "columns", key(table!), name);
        const again =
          there || straightened.has(name)
            ? undefined
            : line.find((it) => does(it, "added"));
        const gone =
          there &&
          line.some(
            (it) =>
              does(it, "dropped") &&
              snapshots.elsewhere(it, "added", key(table!), name),
          );
        if (again !== undefined || gone) {
          const holdsMoreThan = (value: string) =>
            some(` WHERE ${quote(column.name)} IS NOT (${value})`);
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

      if (same) {
        // SQLite refuses to write a generated column, which drizzle-kit 0.31 copied.
        names = names.filter((it) => !made.get(unquoted(it))?.hidden);
        for (const name of copied) {
          if (present.has(name)) continue;
          // Another branch dropped the column or gave it another name. A merge
          // says that the app has it all the same; another rebuild did not know.
          // Without a snapshot, the drop can be of its own branch, and this copy adds the column again.
          const again = !known && missing.some((it) => unquoted(it) === name);
          if (
            !merge &&
            (again || !snapshots.elsewhere(index, "dropped", key(old!), name))
          )
            continue;
          names = names.filter((it) => unquoted(it) !== name);
          if (!merge)
            yield* tx.run(
              sql.raw(
                `ALTER TABLE ${quote(target)} DROP COLUMN ${quote(name)}`,
              ),
            );
        }
      }

      const texts = missing.filter((it) => names.includes(it));
      if (texts.length && (yield* some()))
        yield* Effect.logWarning(
          `${fileOf(index)} copies ${texts.join(", ")} to ${table}, and the old table has no such column. Every old row gets the name of the column as a text. If the column was renamed, its old values are lost. See https://www.brickkit.dev/docs/cli/db#a-sqlite-migration-from-016-that-rebuilds-a-table-and-adds-a-column`,
        );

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
        if (!known && !unmerged && !later("index", each.name))
          yield* Effect.logWarning(
            `${migrations[index]!.name} rebuilds ${table} without the index ${each.name}, and no snapshot says whether that is on purpose. If it should stay, add it in a later migration: ${each.sql};`,
          );
        if (!knownIndexes || knownIndexes.has(name)) continue;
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
        if (!own && !later("index", each.name))
          unknown.push({ sql: each.sql, columns });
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
      return [
        `ALTER TABLE ${quote(target)} ADD COLUMN ${quote(column.name)} ${column.type}`,
        `${column.notnull ? "NOT NULL" : ""}${defaultOf(column)}`,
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
            before = yield* stateOf(tx);
            return yield* use({
              run: (query) => step(tx, query),
              all: (query) => tx.all(query),
            });
          }),
        ),
    },
  };
}
