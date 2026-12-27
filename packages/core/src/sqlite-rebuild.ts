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
  `${START}INSERT INTO\\s+[\`"]__new_([^\`"]+)[\`"]\\s*\\(((?:[\`"][^\`"]+[\`"]|[^)\`"])*)\\)\\s*SELECT\\s+([^]*?)\\s+FROM\\s+[\`"](\\1)[\`"]([^]*)$`,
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

/** What a stop says: every column at stake, and the one place where a person settles it. */
function stopped(stop: {
  migration: string;
  table: string;
  file: string;
  copy: string;
  /** The columns that go with their values. */
  left: string[];
  missing: LiveColumn[];
  required: LiveColumn[];
  /** Why nothing tells what the rebuild knew. */
  unknown?: string;
  /** Whether two migrations share a number. */
  shared: boolean;
}): string {
  const { migration, table, file, copy, left, missing, required } = stop;
  const { unknown, shared } = stop;
  let line = "";
  try {
    const [start] = readFileSync(file, "utf8").split(copy.trim());
    if (start !== undefined) line = `:${start.split("\n").length}`;
  } catch {
    // The message names the file without the line.
  }
  const change = [
    ...(unknown
      ? [
          "Go on without that only when you never merged two git branches with migrations here, and nobody changed the table with `brick db push` or by hand.",
        ]
      : []),
    `Change the copy in ${file}${line}, and migrate again. Do not change the database.`,
    ...missing.map(({ name, dflt_value }) => {
      const needs = required.some((it) => it.name === name);
      return `  In the SELECT, in place of "${name}", write ${
        left.length
          ? `${left.map((it) => `\`${it}\``).join(" or ")} if that column was renamed to ${name}. Else write `
          : ""
      }${needs ? "a value or an expression for the old rows: it is NOT NULL and has no default. Each row needs a different one when it is UNIQUE" : (dflt_value ?? "NULL")}.`;
    }),
    ...(missing.length
      ? []
      : [
          `  If they go on purpose, say so before the semicolon: FROM \`${table}\` /* without ${left.join(", ")} */;`,
        ]),
  ];
  const list = (of: string[]) => of.map((it) => `\`${it}\``).join(", ");
  return [
    `${migration} rebuilds ${table}, and nothing was applied.`,
    ...(left.length
      ? [`These columns have values that would be lost: ${list(left)}.`]
      : []),
    ...(missing.length
      ? [
          `The old table does not have these columns: ${list(missing.map((it) => it.name))}.`,
        ]
      : []),
    ...(unknown
      ? [
          `Brick cannot tell whether this is on purpose or comes from another git branch. ${unknown}`,
        ]
      : []),
    // A shared number says that branches were merged: only their snapshots help.
    ...(shared ? [] : change),
  ].join("\n");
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

/** The names in SQL, in quotes or not, without its texts and comments. */
const wordsOf = (text: string) =>
  new Set(
    Array.from(
      text.matchAll(
        /'(?:[^']|'')*'|--[^\n]*|\/\*[^]*?\*\/|"[^"]+"|`[^`]+`|\w+/g,
      ),
      ([it]) => (/^('|--|\/\*)/.test(it) ? "" : key(it.replace(/["`]/g, ""))),
    ),
  );

/** SQL without its comments. */
const uncommented = (text: string) =>
  text.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[^]*?\*\//g, (it) =>
    it.startsWith("'") ? it : " ",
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
  /** The migrations that had run, and the words of their tables, before the first statement. */
  let before = { applied: new Set<string>(), tables: [] as string[] };
  /** The columns that got their own name as a text, for a person's own SQL to replace. */
  let unrepaired: {
    tables: Set<string>;
    column: string;
    text: string;
    stop: Error;
  }[] = [];
  /** The indexes to make again once a new table has its name. */
  const indexes = new Map<string, { sql: string; columns: string[] }[]>();

  const columnsOf = (tx: Tx, table: string) =>
    tx.all(
      sql`select name, type, "notnull", dflt_value, pk, hidden from pragma_table_xinfo(${table})`,
    ) as Effect.Effect<LiveColumn[], unknown>;

  const namesFrom = (tx: Tx, query: SQL) =>
    tx.all(query).pipe(
      Effect.map((rows) => (rows as { name: string }[]).map((it) => it.name)),
      // The record of a database that 0.16 made has no names until drizzle adds them.
      Effect.orElseSucceed(() => []),
    );
  const stateOf = (tx: Tx) =>
    Effect.gen(function* () {
      const applied = yield* namesFrom(
        tx,
        sql`select name from __drizzle_migrations`,
      );
      const tables = yield* namesFrom(
        tx,
        sql`select name from sqlite_master where type = 'table'`,
      );
      return { applied: new Set(applied), tables: tables.map(key) };
    });

  /** Whether every row of a table comes from the migrations: none had run, and no table that they name was there. */
  const isNew = (index: number) => {
    const words = wordsOf(
      migrations
        .slice(0, index + 1)
        .flatMap((it) => it.sql)
        .join("\n"),
    );
    return (
      !migrations.some((it) => before.applied.has(it.name!)) &&
      !before.tables.some((it) => words.has(it))
    );
  };

  /**
   * What a person's own SQL does with the columns of a rebuilt table after the
   * copy, in this migration or in a later one that is still to run. drizzle-kit
   * writes no such statement, and it can repair the copy. Whether it did for
   * every row is for the rows to say, once all has run.
   */
  const repairedBy = (index: number, copy: string, table: string) => {
    const tables = new Set([key(table), `__new_${key(table)}`]);
    const written = new Set<string>();
    /** The conditions. */
    let seen = "";
    let deletes = false;
    let renamed: [was: string, is: string][] = [];
    const own = migrations[index]!.sql;
    const later = migrations
      .slice(index + 1)
      .filter((it) => !before.applied.has(it.name!));
    for (const statement of [
      ...own.slice(own.indexOf(copy) + 1),
      ...later.flatMap((it) => it.sql),
    ]) {
      const [, from, to] =
        /^\s*ALTER TABLE\s+[`"]([^`"]+)[`"]\s+RENAME TO\s+[`"]([^`"]+)[`"]/i.exec(
          statement,
        ) ?? [];
      if (from && tables.has(key(from))) tables.add(key(to!));
      const [, on, was, is] =
        /^\s*ALTER TABLE\s+[`"]([^`"]+)[`"]\s+RENAME (?:COLUMN\s+)?[`"]([^`"]+)[`"]\s+TO\s+[`"]([^`"]+)[`"]/i.exec(
          statement,
        ) ?? [];
      if (on && tables.has(key(on))) renamed = [...renamed, [key(was!), is!]];
      // Another rebuild copies the rows that are left: it brings nothing back.
      if (COPY.test(statement)) continue;
      const sql = uncommented(statement);
      const [, verb, target, rest] =
        /(?:^|\))\s*(DELETE\s+FROM|UPDATE(?:\s+OR\s+\w+)?|INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO)\s+("[^"]+"|`[^`]+`|\w+)([^]*)$/i.exec(
          sql,
        ) ?? [];
      if (!verb || !tables.has(key(target!.replace(/["`]/g, "")))) continue;
      seen += /\b(WHERE|WHEN)\b[^]*$/i.exec(sql)?.[0] ?? "";
      if (/^DELETE/i.test(verb)) deletes = true;
      else if (/^UPDATE/i.test(verb)) {
        const [, set = ""] = /\bSET\b([^]*)$/i.exec(rest!) ?? [];
        for (const item of itemsOf(set)) {
          const at = item.indexOf("=");
          const value = item.slice(at);
          for (const word of wordsOf(item.slice(0, at)))
            // One that is made from the wrong text is as wrong, unless it looks for that text.
            if (!wordsOf(value).has(word) || key(value).includes(`'${word}'`))
              written.add(word);
        }
      } else if (/REPLACE/i.test(verb) || /\bCONFLICT\b/i.test(rest!))
        for (const word of wordsOf(rest!)) written.add(word);
    }
    return {
      tables,
      /** The name of a column in the end. */
      last: ({ name }: LiveColumn) =>
        renamed.reduce((now, [was, is]) => (key(now) === was ? is : now), name),
      /** Whether rows get a value in the column, or go. */
      writes: ({ name }: LiveColumn) => deletes || written.has(key(name)),
      /** Whether it looks for the text that the copy makes up. */
      finds: ({ name }: LiveColumn) => seen.includes(`'${name}'`),
    };
  };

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
      const { name: migration, file: tagged } = migrations[index]!;
      /** The tags with one number that hide the snapshot of this migration, or one it follows. */
      const shared = migrations
        .slice(0, index + 1)
        .findLast((_, it) => !snapshots.at(it))?.shared;
      /** What was there before the branches that share a number: a guess, for what holds no value. */
      const start = (kind: "columns" | "indexes") =>
        shared && snapshots.before(shared, kind, key(old!));
      const some = (where = "") =>
        Effect.map(
          tx.all(sql.raw(`SELECT 1 FROM ${quote(old!)}${where} LIMIT 1`)),
          (rows) => rows.length > 0,
        );
      const present = new Set(live.map((it) => key(it.name)));
      const reads = itemsOf(uncommented(from!));
      const writes = itemsOf(into!);
      /** Whether the copy reads the old table alone, with an item for each column. A comment after it changes nothing. */
      const alone =
        /^\s*;?\s*$/.test(uncommented(rest!)) && reads.length === writes.length;
      const missing = alone
        ? writes.flatMap((it, at) => {
            const column = made.get(plain(it));
            return column &&
              it === reads[at] &&
              quotedName(it) &&
              !present.has(key(column.name)) &&
              // Without a snapshot, a drop before it can be of its own branch.
              !(
                known &&
                snapshots.elsewhere(
                  index,
                  "dropped",
                  key(old!),
                  key(column.name),
                )
              )
              ? [column]
              : [];
          })
        : [];
      /** The columns that the rebuild adds. drizzle-kit 0.31 wrote a rename like this too. */
      const added = missing.filter((it) => !known?.has(key(it.name)));
      const untouched =
        reads.join() === writes.join() && /^\s*;?\s*$/.test(rest!);
      const words = wordsOf(from!);
      const left: string[] = [];
      if (added.length || (untouched && !known))
        for (const { name, hidden } of live)
          if (
            !hidden &&
            !words.has(key(name)) &&
            !made.has(key(name)) &&
            (!known || known.has(key(name))) &&
            (yield* some(` WHERE ${quote(name)} IS NOT NULL`))
          )
            left.push(name);
      const keys = [...made.values()].filter((it) => it.pk).length;
      /** The columns that need a value which nothing gives. SQLite numbers an INTEGER PRIMARY KEY itself. */
      const required = missing.filter(
        (it) =>
          it.notnull &&
          it.dflt_value === null &&
          !it.hidden &&
          !(it.pk && keys === 1 && /^integer$/i.test(it.type)),
      );
      const repair = repairedBy(index, statement!, table!);
      const makes = isNew(index);
      const lossy =
        left.length > 0 && !(added.length && added.every(repair.writes));
      const empty = required.some((it) => !repair.writes(it));
      const filled = missing.filter(
        (it) =>
          !(left.length && !makes) &&
          !required.includes(it) &&
          !repair.finds(it),
      );
      const stop = new Error(
        stopped({
          migration: migration!,
          table: table!,
          file: tagged ?? join(folder, migration!, "migration.sql"),
          copy: statement!,
          left,
          missing,
          required,
          shared: !known && shared !== undefined,
          unknown: known
            ? undefined
            : shared
              ? `${shared.join(" and ")} in ${join(folder, "meta", "_journal.json")} have the same number and share one snapshot. Give each its own number, in the journal and in the names of its SQL file and its snapshot, and restore the snapshot of each from git.`
              : `The snapshot of ${migration}, or of the migration it follows, is missing. ${snapshots.lost(index)}`,
        }),
      );
      if (!makes && (lossy || (empty && (yield* some()))))
        return yield* Effect.fail(stop);
      // A person can have written the rename, and another branch has dropped the column since.
      const lost =
        alone && !makes
          ? reads
              .map(quotedName)
              .find(
                (it, at) =>
                  it &&
                  reads[at] !== writes[at] &&
                  !present.has(key(it)) &&
                  known?.has(key(it)),
              )
          : undefined;
      if (lost && (yield* some()))
        return yield* Effect.fail(
          new Error(
            `${migration} rebuilds ${table}, and nothing was applied. Its SELECT reads "${lost}", which the table no longer has, and SQLite would write that name as a text in every row. Write a value or NULL there in ${tagged ?? join(folder, migration!, "migration.sql")}, and migrate again.`,
          ),
        );
      const texts = missing.filter((it) => !filled.includes(it));
      if (!makes)
        for (const it of texts)
          unrepaired.push({
            tables: repair.tables,
            column: repair.last(it),
            text: it.name,
            stop,
          });
      const warnings = [
        ...(left.length
          ? [
              `the values of ${left.join(", ")} go, unless your own SQL keeps them`,
            ]
          : []),
        ...(makes && texts.length
          ? [
              `every old row gets the name of the column as its value in ${texts.map((it) => it.name).join(", ")}`,
            ]
          : []),
      ];
      if (warnings.length && (yield* some()))
        yield* Effect.logWarning(
          `${migration} rebuilds ${table} as its SQL says: ${warnings.join(", and ")}`,
        );
      /** What the copy reads for a column that the old table lacks. */
      const values = new Map(
        filled.map((it) => [
          key(it.name),
          it.dflt_value === null ? "NULL" : `(${it.dflt_value})`,
        ]),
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
          if (words.has(name)) continue;
          const from = start("columns");
          if (!from || from.has(name)) {
            yield* Effect.log(
              `${migration} rebuilds ${table} and leaves out ${column.name}. A snapshot is missing or shared in ${folder}, so Brick cannot tell whether another git branch made it`,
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

      if (alone || same)
        for (const name of names.map(plain)) {
          if (present.has(name) || values.has(name)) continue;
          // A person wrote another value for it.
          if (alone && !reads.some((it) => plain(it) === name)) continue;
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

      // No statement writes a generated column.
      if (alone || same)
        names = names.filter((it) => !made.get(plain(it))?.hidden);
      const columns = [...names, ...extra].join(", ");
      const kept = alone
        ? reads.flatMap((it, at) => {
            if (!names.includes(writes[at]!)) return [];
            return it === writes[at] ? (values.get(plain(it)) ?? it) : it;
          })
        : same
          ? names
          : [from];
      const selected = [...kept, ...extra].join(", ");
      yield* tx.run(
        sql.raw(
          `INSERT INTO ${quote(target)} (${columns}) SELECT ${selected} FROM ${quote(old!)}${rest}`,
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
    if (copying) return copy(tx, index, [...copying]);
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
            unrepaired = [];
            const result = yield* use({
              run: (query) => step(tx, query),
              all: (query) => tx.all(query),
            });
            for (const { tables, column, text, stop } of unrepaired)
              for (const table of tables)
                if (
                  (yield* columnsOf(tx, table)).some(
                    (it) => key(it.name) === key(column),
                  ) &&
                  (yield* tx.all(
                    sql`select 1 from ${sql.identifier(table)} where ${sql.identifier(column)} = ${text} limit 1`,
                  )).length
                )
                  return yield* Effect.fail(stop);
            return result;
          }),
        ),
    },
  };
}
