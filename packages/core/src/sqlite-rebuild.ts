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
/** A table that gets another name, and is not the new one of a rebuild. */
const MOVE = new RegExp(
  `${START}ALTER TABLE\\s+[\`"](?!__new_)([^\`"]+)[\`"]\\s+RENAME TO\\s+${NAME}`,
  "i",
);
/** How drizzle-kit starts a statement that makes a column. */
const KIT =
  /^\s*(CREATE TABLE `|ALTER TABLE `[^`]+` (ADD `|RENAME COLUMN ["`]))/;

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

  /** Whether the snapshots tell all that the migration at `index` follows, back to a first one. */
  whole(index: number): boolean {
    return [...this.history(index)].every((it) => {
      const snapshot = this.at(it);
      const id = snapshot?.prevIds?.[0] ?? snapshot?.prevId;
      return this.parents(it) || /^[0-]+$/.test(id ?? "");
    });
  }

  /** Whether the migration at `index` itself adds or drops a column of a table. */
  changes(
    index: number,
    change: "added" | "dropped",
    table: string,
    name: string,
  ): boolean {
    const snapshot = this.at(index);
    if (!snapshot) return false;
    const before = this.known(index, "columns", table)?.has(name) ?? false;
    const after = namesIn(snapshot, "columns", table).includes(name);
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
      (_, it) => !own.has(it) && this.changes(it, change, table, name),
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

/** What `COPY` finds: the statement, the table, the names, the SELECT, the old table and the rest. */
type Parts = readonly [string, string, string, string, string, string];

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

/** The tokens of SQLite's SQL. A name can be in double quotes, backticks or brackets. */
export const sqliteToken =
  /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|(;)|[\w$\u0080-\uffff]+|[\s\S]/g;

/** The names, texts and signs of SQL, without its comments. */
const tokensOf = (text: string) =>
  (text.match(sqliteToken) ?? []).filter((it) => !/^(\s|--|\/\*)/.test(it));

/** The key of one whole name, in quotes or not. */
const nameOf = (token = "") => {
  const quoted = /^["`'[]/.exec(token)?.[0];
  if (!quoted) return key(token);
  return key(token.slice(1, -1).replaceAll(quoted + quoted, quoted));
};

/**
 * What a statement does with a column or an index of a table: it adds or drops
 * it, or makes the table, or the new one of a rebuild, `with` or `without` it.
 */
const effectOn = (
  statement: string,
  kind: "index" | "column",
  table: string,
  name: string,
): "adds" | "drops" | "with" | "without" | undefined => {
  const tokens = tokensOf(statement);
  const next = (words: RegExp) =>
    words.test(tokens[0] ?? "") ? key(tokens.shift()!) : "";
  const nextName = () => {
    if (tokens[1] === ".") tokens.splice(0, 2);
    return nameOf(tokens.shift());
  };
  const verb = next(/^(create|drop|alter)$/i);
  next(/^unique$/i);
  if (!verb || next(/^(index|table)$/i) !== (kind === "index" ? kind : "table"))
    return undefined;
  while (next(/^(if|not|exists)$/i));
  const on = nextName();
  if (kind === "index") {
    if (on !== key(name)) return undefined;
    return verb === "create" ? "adds" : "drops";
  }
  if (verb === "create" && [key(table), `__new_${key(table)}`].includes(on)) {
    let depth = 0;
    const made = tokens.some((token, at) => {
      depth += token === "(" ? 1 : token === ")" ? -1 : 0;
      return (
        depth === 1 &&
        /^[(,]$/.test(token) &&
        nameOf(tokens[at + 1]) === key(name)
      );
    });
    return made ? "with" : "without";
  }
  if (verb !== "alter" || on !== key(table)) return undefined;
  const change = next(/^(add|drop|rename)$/i);
  next(/^column$/i);
  if (change && nextName() === key(name))
    return change === "add" ? "adds" : "drops";
  const renamed = change === "rename" && next(/^to$/i);
  return renamed && nextName() === key(name) ? "adds" : undefined;
};

/** A default that needs no brackets: anything else is an expression. */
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

  const isApplied = (index: number) =>
    before.applied.has(migrations[index]!.name!);

  /** The statements after a copy: those still to run, or those that ran before it. */
  const after = (index: number, copy: string, ran: boolean) =>
    migrations.flatMap(({ sql }, it) =>
      it < index || ran !== (it > index && isApplied(it))
        ? []
        : sql
            .slice(it === index ? sql.indexOf(copy) + 1 : 0)
            .map((statement) => ({ statement, index: it })),
    );

  /** The first of some statements that adds an index or a column of the table itself, before one that expects it to be there. */
  const addedBy = (
    statements: { statement: string }[],
    ...what: ["index" | "column", table: string, name: string]
  ): string | undefined => {
    const first = statements.find(({ statement }) =>
      /adds|drops/.test(effectOn(statement, ...what) ?? ""),
    )?.statement;
    return first && effectOn(first, ...what) === "adds" ? first : undefined;
  };

  /**
   * Whether the migrations before a rebuild leave a column that drizzle-kit
   * made in the table. Only then does the folder with its snapshot back keep
   * the column, or drop it on purpose.
   */
  const madeBefore = (index: number, table: string, name: string) => {
    for (let it = index - 1; it >= 0; it--)
      for (const statement of migrations[it]!.sql.toReversed()) {
        // Before this one, the table had another name.
        const [, from, to] = MOVE.exec(statement) ?? [];
        if (from && key(to!) === key(table)) table = from;
        const effect = effectOn(statement, "column", table, name);
        if (!effect) continue;
        const snapshot = snapshots.at(it);
        // Not a column that somebody wrote by hand, which no snapshot has.
        return (
          (effect === "adds" || effect === "with") &&
          (snapshot
            ? namesIn(snapshot, "columns", key(table)).includes(key(name))
            : KIT.test(statement))
        );
      }
    return false;
  };

  /** What a copy that is about to run finds. */
  const lookAt = (tx: Tx, index: number, parts: Parts) =>
    Effect.gen(function* () {
      const [statement, table, into, from, old, rest] = parts;
      const target = `__new_${table}`;
      const live = yield* columnsOf(tx, old);
      const present = new Set(live.map((it) => key(it.name)));
      const made = new Map(
        (yield* columnsOf(tx, target)).map((it) => [key(it.name), it]),
      );
      const later = (kind: "index" | "column", name: string) =>
        addedBy(after(index, statement, false), kind, table, name);
      const some = (where = "") =>
        Effect.map(
          tx.all(sql.raw(`SELECT 1 FROM ${quote(old)}${where} LIMIT 1`)),
          (rows) => rows.length > 0,
        );
      /** Whether a column has values, other than the default that a later statement gives every row again. */
      const holds = ({ name, dflt_value: value }: LiveColumn) =>
        Effect.gen(function* () {
          if (!(yield* some(` WHERE ${quote(name)} IS NOT NULL`))) return false;
          const adds = tokensOf(later("column", name) ?? "");
          const given = adds.slice(
            adds.findIndex((it) => key(it) === "default") + 1,
          );
          const same = [value, `(${value})`].some((it) => {
            const tokens = tokensOf(it ?? "");
            // Not the 1 of 1.5.
            return (
              tokens.length > 0 &&
              tokens.every((token, at) => token === given[at]) &&
              given[tokens.length] !== "."
            );
          });
          return (
            !same || (yield* some(` WHERE ${quote(name)} IS NOT (${value})`))
          );
        });

      const snapshot = snapshots.at(index);
      const misplaced =
        snapshot &&
        snapshots.misplaced(index, key(table), new Set(made.keys()));
      const own =
        snapshot && !misplaced ? namesIn(snapshot, "columns", key(table)) : [];
      const ran = after(index, statement, true);
      /**
       * The columns that the rebuild cannot drop on purpose. Its snapshot has
       * them, as when a person straightened a merge. Or a later migration made
       * them, and this database ran that one first.
       */
      const sure = [...present].filter(
        (it) =>
          !made.has(it) &&
          (addedBy(ran, "column", table, it) ||
            (own.includes(it) && !later("column", it))),
      );
      // Nothing was merged: the SQL has all that this rebuild has to do.
      const unmerged = snapshots.unmerged && !sure.length;
      /** The columns that the rebuild knew, or `undefined` when nothing tells. */
      const known =
        unmerged || misplaced
          ? undefined
          : snapshots.known(index, "columns", key(old));
      // A name can hold a comma or a bracket, so a quoted one is read as a whole.
      const names: string[] = into.match(/[`"][^`"]+[`"]|[^\s,`"]+/g) ?? [];
      // In a copy as drizzle-kit 0.31 wrote it: SQLite reads a missing name in double quotes as a text.
      const missing =
        into.trim() === from.trim() && tokensOf(rest).every((it) => it === ";")
          ? names.filter(
              (it) => it.startsWith('"') && !present.has(unquoted(it)),
            )
          : [];
      /** Whether it follows two migrations: `brick db generate --merge` wrote it. */
      const merge = (snapshots.parents(index)?.length ?? 0) > 1;
      return {
        index,
        name: migrations[index]!.name,
        statement,
        table,
        old,
        target,
        live,
        present,
        made,
        names,
        missing,
        later,
        some,
        holds,
        sure,
        unmerged,
        known,
        merge,
      };
    });
  type Rebuild = Effect.Success<ReturnType<typeof lookAt>>;

  /** What keeps a column that a restored snapshot does not: the line to add, and the statement that would add it again. */
  const adviceFor = (tx: Tx, of: Rebuild, column: LiveColumn) => {
    const files = [fileOf(of.index)];
    let again = "";
    for (const { statement, index } of after(of.index, of.statement, false)) {
      const effect = effectOn(statement, "column", of.table, column.name);
      if (effect === "without") files.push(fileOf(index));
      if (effect === "adds")
        again = ` Then put SELECT 1; in place of ${statement.trim().replace(/;?$/, ";")} in ${fileOf(index)}`;
      if (effect && effect !== "without") break;
    }
    // Without a default, a database without the column could not fill it.
    const notnull = column.dflt_value === null ? 0 : column.notnull;
    return Effect.map(
      definition(tx, of.old, { ...column, notnull }),
      (line) =>
        `To keep ${column.name} with its values, add this right after the bracket of CREATE TABLE \`${of.target}\` in ${files.join(" and ")}, and leave the copy as it is: ${line},${again}`,
    );
  };

  /**
   * Stops before a rebuild leaves out a column that has values, when no
   * snapshot says whether that is on purpose. A comment in the copy can say so.
   */
  const settled = (tx: Tx, of: Rebuild) =>
    Effect.gen(function* () {
      const { index, table, made, sure, missing } = of;
      const left = of.live.filter(({ name, hidden }) => {
        const it = key(name);
        return !hidden && !made.has(it) && !sure.includes(it);
      });
      const comment = of.statement
        .match(sqliteToken)!
        .find((it) => /^\/\*\s*without\b/i.test(it));
      const named = tokensOf(comment?.replace(/^..\s*without|..$/gi, "") ?? "")
        .join(" ")
        .split(" , ")
        .map(nameOf);
      const held = yield* Effect.filter(left, of.holds);
      const none = " (no values in this database)";
      const all = left
        .map((it) => it.name + (held.includes(it) ? "" : none))
        .join(", ");
      // Every row of a new database comes from the migrations.
      const isNew =
        !migrations.some((_, it) => isApplied(it)) &&
        !before.tables.has(key(table));
      if (isNew || held.every((it) => named.includes(key(it.name)))) {
        if (left.length)
          yield* Effect.log(`${of.name} rebuilds ${table} without ${all}`);
        return;
      }
      const isKnown = (it: LiveColumn) => madeBefore(index, table, it.name);
      const names = (some: LiveColumn[]) =>
        some.map((it) => it.name).join(", ");
      const known = left.filter(isKnown);
      const foreign = left.filter((it) => !isKnown(it));
      const lines = [
        `${of.name} rebuilds ${table} without these columns: ${all}. Nothing was applied.`,
      ];
      if (known.length)
        lines.push(
          `Brick cannot tell whether that is on purpose for ${names(known)}, or another git branch made it: ${snapshots.lost(index)}`,
        );
      if (foreign.length)
        lines.push(
          `No migration that this database ran makes ${names(foreign)}: \`brick db push\` did, SQL by hand, or a migration that is not here now. Restoring a snapshot does not keep them.`,
          ...(yield* Effect.forEach(foreign, (it) => adviceFor(tx, of, it))),
        );
      if (missing.length)
        lines.push(
          `The copy also adds ${missing.join(", ")}. If one is a new name for a column above, its values are lost. To keep them, write the old name in its place in the SELECT, in backticks, and also name the old one in the comment below.`,
        );
      lines.push(
        `Only when you never merged two git branches with migrations here, and nobody changed the table with \`brick db push\` or by hand, the migration drops them on purpose. Then, or when no database needs the values, name each one before the semicolon of the copy in ${fileOf(index)}, and migrate again: FROM \`${table}\` /* without ${left.map(({ name }) => (/^\w+$/.test(name) ? name : quote(name))).join(", ")} */;`,
      );
      return yield* Effect.fail(new Error(lines.join("\n")));
    });

  /** Whether a column of the old table that the copy does not have stays. */
  const stays = (of: Rebuild, column: LiveColumn) =>
    Effect.gen(function* () {
      const { table, known } = of;
      const name = key(column.name);
      if (column.hidden || of.names.some((it) => unquoted(it) === name))
        return false;
      const target = of.made.get(name);
      if (!target)
        return (
          (of.sure.includes(name) || (known && !known.has(name))) &&
          // A later statement makes it, and gives every row what it has now.
          (!of.later("column", name) || (yield* of.holds(column)))
        );
      if (target.hidden || (!of.merge && known?.has(name))) return false;
      const goes = snapshots
        .line(of.index)
        .some(
          (it) =>
            snapshots.changes(it, "dropped", key(table), name) &&
            snapshots.elsewhere(it, "added", key(table), name),
        );
      if (goes && (yield* of.holds(column)))
        return yield* Effect.fail(
          new Error(
            `${of.name} adds ${table}.${column.name}, which another git branch added too, and a later migration drops it. The values that this database has in it would be lost, so nothing was applied.`,
          ),
        );
      return true;
    });

  /** Whether a name in the copy goes, as another branch dropped or renamed the column. */
  const goes = (of: Rebuild, name: string) =>
    !of.present.has(unquoted(name)) &&
    // A merge says that the app has it all the same; another rebuild did not know.
    (of.merge ||
      // Without a snapshot, the drop can be of its own branch, and this copy adds the column again.
      (((of.known && snapshots.whole(of.index)) ||
        !of.missing.includes(name)) &&
        snapshots.elsewhere(of.index, "dropped", key(of.old), unquoted(name))));

  /** The indexes of the old table that the rebuild did not know, and nothing makes again. */
  const returning = (tx: Tx, of: Rebuild) =>
    Effect.gen(function* () {
      const found = (yield* tx.all(
        sql`select name, sql from sqlite_master where type = 'index' and sql is not null and lower(tbl_name) = ${key(of.old)}`,
      )) as { name: string; sql: string }[];
      const known =
        of.known && snapshots.known(of.index, "indexes", key(of.old));
      const back: { sql: string; columns: string[] }[] = [];
      for (const each of of.unmerged ? [] : found) {
        if (known?.has(key(each.name)) || of.later("index", each.name))
          continue;
        const on = (yield* tx.all(
          sql`select name from pragma_index_info(${each.name}) where name is not null`,
        )) as { name: string }[];
        const columns = on.map((it) => key(it.name));
        // SQLite does not drop a column that has an index.
        const dropped = (it: number) =>
          columns.some((column) =>
            snapshots.changes(it, "dropped", key(of.table), column),
          );
        if (!known)
          yield* Effect.logWarning(
            `${of.name} rebuilds ${of.table} without the index ${each.name}, and no snapshot says whether that is on purpose. If it should stay, add it in a later migration: ${each.sql};`,
          );
        else if (!snapshots.line(of.index).some(dropped))
          back.push({ sql: each.sql, columns });
      }
      return back;
    });

  /** Runs the copy of a rebuild with every column that the old and the new table should share. */
  const copy = (tx: Tx, index: number, parts: Parts) =>
    Effect.gen(function* () {
      const of = yield* lookAt(tx, index, parts);
      const { name, table, old, target, made } = of;
      const [, , into, from, , rest] = parts;
      if (!of.known && !of.unmerged) yield* settled(tx, of);

      const extra: string[] = [];
      for (const column of of.live) {
        if (!(yield* stays(of, column))) continue;
        if (!made.has(key(column.name)))
          yield* tx.run(
            sql.raw(
              `ALTER TABLE ${quote(target)} ADD COLUMN ${yield* definition(tx, old, column)}`,
            ),
          );
        extra.push(quote(column.name));
      }

      // A list that somebody changed can hold expressions: what is there stays, and columns are added.
      const same =
        unquoted(from).replace(/\s/g, "") === unquoted(into).replace(/\s/g, "");
      const gone = same ? of.names.filter((it) => goes(of, it)) : [];
      // SQLite refuses to write a generated column, which drizzle-kit 0.31 copied.
      const names = of.names.filter(
        (it) => !gone.includes(it) && !(same && made.get(unquoted(it))?.hidden),
      );
      for (const it of of.merge ? [] : gone)
        yield* tx.run(
          sql.raw(
            `ALTER TABLE ${quote(target)} DROP COLUMN ${quote(unquoted(it))}`,
          ),
        );

      const texts = of.missing.filter((it) => names.includes(it));
      if (texts.length && (yield* of.some()))
        yield* Effect.logWarning(
          `${fileOf(index)} copies ${texts.join(", ")} to ${table}, and the old table has no such column. Every old row gets the name of the column as a text. If the column was renamed, its old values are lost. See https://www.brickkit.dev/docs/cli/db#a-sqlite-migration-from-016-that-rebuilds-a-table-and-adds-a-column`,
        );

      const columns = [...names, ...extra].join(", ");
      const values = same ? columns : [from, ...extra].join(", ");
      yield* tx.run(
        sql.raw(
          `INSERT INTO ${quote(target)} (${columns}) SELECT ${values} FROM ${quote(old)}${rest}`,
        ),
      );
      if (extra.length)
        yield* Effect.log(
          `${name} rebuilds ${table} and did not know ${extra.join(", ")}: kept. A UNIQUE, CHECK or COLLATE on them is gone until the migration of \`brick db generate --merge\` runs`,
        );
      indexes.set(key(table), yield* returning(tx, of));
    });

  /** The SQL of a column as the old table has it. */
  const definition = (tx: Tx, old: string, column: LiveColumn) =>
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
      const value = column.dflt_value;
      const own = references.find((it) => key(it.source) === key(column.name));
      const alone =
        own && references.filter((it) => it.id === own.id).length === 1;
      return [
        `${quote(column.name)} ${column.type}${column.notnull ? " NOT NULL" : ""}`,
        ...(value === null
          ? []
          : [`DEFAULT ${LITERAL.test(value) ? value : `(${value})`}`]),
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
      return copy(tx, index, copying as unknown as Parts);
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
