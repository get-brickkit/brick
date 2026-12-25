import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MigrationMeta } from "drizzle-orm/migrator";

/*
 * drizzle-kit changes some things of a SQLite table by rebuilding it: it makes
 * `__new_<table>`, copies the columns it knows, drops the old table and gives
 * the new one its name. A column that came from another git branch is not
 * copied, and is gone with its values. The snapshot that a migration follows
 * says which columns its rebuild knew, so one it left out on purpose is told
 * from one it never saw.
 */

/** The statement that copies the rows, as drizzle-kit writes it. A rebuild written another way is not checked. */
const COPY = /\bINSERT INTO\s+[`"]__new_([^`"]+)[`"]\s*\(([^)]*)\)/gi;

/** SQLite compares the names of tables and columns without case. */
const key = (name: string) => name.toLowerCase();

/** Columns by key, each with its name as written. */
export type Columns = ReadonlyMap<string, string>;
export const columnsNamed = (names: readonly string[]): Columns =>
  new Map(names.map((name) => [key(name), name]));

/** A migration's SQL without its comment lines. */
const sqlOf = (migration: MigrationMeta) =>
  migration.sql.join("\n").replace(/^\s*--.*$/gm, "");

/** The tables a migration rebuilds, each with the columns it copies. */
function copiesIn(migration: MigrationMeta): Map<string, Columns> {
  const copies = new Map<string, Columns>();
  const sql = sqlOf(migration);
  for (const [, table, list] of sql.matchAll(COPY))
    copies.set(
      key(table!),
      columnsNamed(
        list!.split(",").map((name) => name.replace(/[`"]/g, "").trim()),
      ),
    );
  return copies;
}

/**
 * Whether a migration adds a column to a table that lacks it: with `ADD`, or in
 * the new table of a rebuild. One that copies the column needs it to be there.
 */
function adds(migration: MigrationMeta, table: string, column: string) {
  const name = (text: string) =>
    `[\`"]?${text.replace(/[^\w\s]/g, "\\$&")}(?![\\w$])[\`"]?`;
  const sql = sqlOf(migration);
  const copied = copiesIn(migration).get(table);
  return copied
    ? !copied.has(column) &&
        new RegExp(
          `\\bCREATE TABLE\\s+${name(`__new_${table}`)}\\s*\\((?:(?!\\bINSERT INTO\\b)[^])*[\`"]${name(column)}`,
          "i",
        ).test(sql)
    : new RegExp(
        `\\bALTER TABLE\\s+${name(table)}\\s+ADD\\s+(COLUMN\\s+)?${name(column)}`,
        "i",
      ).test(sql);
}

/** Whether a migration writes rows with a statement that has the column's name in it. The copy of a rebuild is none. */
const fills = (migration: MigrationMeta, column: string) =>
  sqlOf(migration)
    .toLowerCase()
    .split(";")
    .some(
      (statement) =>
        /^\s*(update|insert|replace|with)\b/.test(statement) &&
        !/^\s*insert into\s+[`"]__new_/.test(statement) &&
        statement.includes(column),
    );

/** The tables that pending migrations rebuild. */
export const rebuiltTables = (pending: readonly MigrationMeta[]) =>
  new Set(pending.flatMap((migration) => [...copiesIn(migration).keys()]));

interface Snapshot {
  id: string;
  /** Missing in the snapshots of drizzle-kit 0.31, whose journal was one list. */
  prevIds?: string[];
  /** Every table and column, since drizzle-kit 1.0. */
  ddl?: {
    entityType: string;
    table?: string;
    name: string;
    generated?: unknown;
  }[];
  /** The tables, in drizzle-kit 0.31. */
  tables?: Record<
    string,
    {
      name: string;
      columns: Record<string, { name: string; generated?: unknown }>;
    }
  >;
}

/** The columns of a table in a snapshot, without the generated ones, which no rebuild copies. */
function columnsIn(snapshot: Snapshot, table: string): Columns {
  const columns =
    snapshot.ddl?.filter(
      (it) => it.entityType === "columns" && key(it.table!) === table,
    ) ??
    Object.values(snapshot.tables ?? {})
      .filter((it) => key(it.name) === table)
      .flatMap((it) => Object.values(it.columns));
  return columnsNamed(
    columns.filter((it) => !it.generated).map((it) => it.name),
  );
}

/** Reads the snapshots of a folder when they are asked for: a start with many old migrations reads few. */
class Snapshots {
  readonly #read = new Map<number, Snapshot | undefined>();
  constructor(
    readonly folder: string,
    readonly names: readonly string[],
  ) {}

  /** The snapshot of the migration at `index`, or `undefined` when there is none to read. */
  at(index: number): Snapshot | undefined {
    if (!this.#read.has(index)) {
      let snapshot: Snapshot | undefined;
      try {
        const file = join(this.folder, this.names[index]!, "snapshot.json");
        snapshot = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        // Not there, or not JSON: what the migration knew cannot be told.
      }
      this.#read.set(index, snapshot);
    }
    return this.#read.get(index);
  }

  /** The indexes of the migrations that the one at `index` follows, or `undefined` when one is missing. */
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

  /** The columns of `table` that the migration at `index` started from, or `undefined` when that cannot be told. */
  known(index: number, table: string): Columns | undefined {
    const parents = this.parents(index);
    if (!parents) return undefined;
    // A merge follows branches, and none of those follows another. An id added by hand to
    // settle a merge can: the migration was made without it, so it did not know that branch.
    const made = parents.filter((it) =>
      parents.some((other) => other !== it && this.#follows(other, it)),
    );
    return new Map(
      (made.length ? made : parents).flatMap((it) => [
        ...columnsIn(this.at(it)!, table),
      ]),
    );
  }

  #follows(index: number, ancestor: number): boolean {
    const seen = new Set([index]);
    // The loop also visits the indexes it adds.
    for (const each of seen)
      if (each > ancestor)
        for (const parent of this.parents(each) ?? []) seen.add(parent);
    return seen.has(ancestor);
  }
}

/** Columns of one table that a pending rebuild would drop, and never knew. */
export interface LostColumns {
  migration: string;
  table: string;
  columns: string[];
  /** The first migration with one of the columns, if any has. */
  added?: string;
}

/**
 * What the first pending migration loses that rebuilds a table without a column
 * the table has at that moment, and that the migration did not know. `live` holds the columns that the
 * rebuilt tables have now. What earlier pending migrations add or drop comes
 * from their snapshots; one without a snapshot counts as changing nothing.
 *
 * Without values to lose, a column that a later pending migration adds again is
 * no loss: `brick db generate` once settled a merge that way. `filled` holds the
 * rebuilt tables that have rows now.
 */
export function findLostColumns(
  folder: string,
  migrations: readonly MigrationMeta[],
  pending: ReadonlySet<string>,
  live: ReadonlyMap<string, Columns>,
  filled: ReadonlySet<string>,
): LostColumns[] {
  const names = migrations.map((migration) => migration.name!);
  const snapshots = new Snapshots(folder, names);
  const state = new Map(live);
  for (const [index, migration] of migrations.entries()) {
    if (!pending.has(migration.name!)) continue;
    const copies = copiesIn(migration);
    const snapshot = snapshots.at(index);
    const losses: LostColumns[] = [];
    for (const table of live.keys()) {
      const now = state.get(table)!;
      const known = snapshots.known(index, table);
      const after = snapshot && columnsIn(snapshot, table);
      const copied = copies.get(table);
      if (copied) {
        const returns = (column: string) =>
          !(filled.has(table) && live.get(table)!.has(column)) &&
          !migrations.some(
            (earlier, it) =>
              it < index &&
              pending.has(earlier.name!) &&
              fills(earlier, column),
          ) &&
          migrations.some(
            (later, it) =>
              it > index &&
              pending.has(later.name!) &&
              adds(later, table, column),
          );
        const lost =
          known &&
          [...now.keys()].filter(
            (it) => !copied.has(it) && !known.has(it) && !returns(it),
          );
        if (lost?.length) {
          const added = names.findIndex((_, it) => {
            const found = snapshots.at(it);
            return found && lost.some((c) => columnsIn(found, table).has(c));
          });
          losses.push({
            migration: migration.name!,
            table,
            columns: lost.map((it) => now.get(it)!),
            ...(added >= 0 && { added: names[added] }),
          });
        }
        state.set(table, new Map([...copied, ...(after ?? [])]));
      } else if (after) {
        const before = known ?? now;
        const kept = [...now].filter(
          ([it]) => after.has(it) || !before.has(it),
        );
        const added = [...after].filter(([it]) => !before.has(it));
        // A migration drops a table that it knew. One from a branch without it changes nothing.
        const dropped = before.size > 0 && !after.size;
        state.set(table, new Map(dropped ? [] : [...kept, ...added]));
      }
    }
    if (losses.length) return losses;
  }
  return [];
}

/** What to tell the user, and how to go on. */
export function lostColumnsMessage(lost: LostColumns): string {
  const { migration, table, added } = lost;
  const columns = lost.columns.join(", ");
  const what = `Brick: the migration ${migration} rebuilds the table ${table} and does not copy ${columns}, so ${columns} would be lost with the values. No migration was applied.`;
  if (!added)
    return `${what} No migration in the folder adds ${columns}. Drop ${columns} from this database if you do not need it, or save the values and drop it.`;
  if (added < migration)
    return `${what} ${added} added ${columns} in another git branch. Add ${columns} to the CREATE TABLE, INSERT and SELECT of the rebuild in ${migration}/migration.sql. Databases that ran ${migration} do not run it again.`;
  return `${what} ${added} added ${columns} in another git branch, and sorts later, so ${migration} cannot copy it on a new database. Move the rebuild out of ${migration}/migration.sql, and leave \`SELECT 1;\` when nothing remains. Put it at the end of a later migration that this database has not run, with ${columns} in its CREATE TABLE, INSERT and SELECT. \`brick db generate\` makes that migration when the branches are not settled yet.`;
}
