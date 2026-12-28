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
import { isDeepStrictEqual } from "node:util";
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
const IS_PG_ENUM = Symbol.for("drizzle:isPgEnum");

interface Column {
  name: string;
  isUnique?: boolean;
  uniqueName?: string;
  enum?: unknown;
  getSQLType(): string;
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
  /** `generate`: follow every merged git branch, also when their changes touch. */
  merge?: boolean;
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
  const writes: (() => void)[] = [];
  for (const entry of databases) {
    // One layout for any database count, so adding a database never moves another's migrations.
    const folder = join(options.out, entry.name);
    const label = `${entry.name} (${entry.engine})`;
    if (command === "generate") {
      const write = await planMigration(entry, folder, options, label);
      writes.push(() =>
        console.log(
          write ? `${label}: wrote ${write()}` : `${label}: no schema changes`,
        ),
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
  // All or nothing: a folder that `generate` cannot read stops it before any migration is written.
  for (const write of writes) write();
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
 * record. It never moves a file onto one that is there, and moves nothing when
 * two migrations have one number: one snapshot is lost then. The journal goes last,
 * so a rerun after a crash finishes the move; `meta/` goes only when empty.
 * Returns whether it moved anything.
 */
function upgradeFolder(folder: string, label: string): boolean {
  const meta = join(folder, "meta");
  const journal = join(meta, "_journal.json");
  if (!existsSync(journal)) return false;
  const entries = journalEntries(folder);
  const numberOf = (tag: string) => tag.slice(0, tag.indexOf("_"));
  for (const [number, same] of Map.groupBy(entries, (it) => numberOf(it.tag)))
    if (same.length > 1)
      throw new ConfigError(
        `Brick: in ${journal}, ${same.map((it) => it.tag).join(" and ")} have the same number, as after a merge of two git branches, and share ${number}_snapshot.json. No migration was written. Give each its own number, in the journal and in the names of its SQL file and its snapshot, and restore the snapshot of each from git. Then run \`brick db generate\` again.`,
      );
  const moves = entries.flatMap(({ tag, name }) =>
    (
      [
        [join(folder, `${tag}.sql`), "migration.sql"],
        [join(meta, `${numberOf(tag)}_snapshot.json`), "snapshot.json"],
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

/** The copy of a rebuild that drizzle-kit 0.31 wrote. A person can have added a comment before its semicolon. */
const REBUILD_COPY =
  /^\s*INSERT INTO `__new_([^`]+)`\s*\(([^;]*?)\)\s*SELECT\s+([^;]*?)\s+FROM\s+`([^`]+)`(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/)*;/gm;

/**
 * The copies of a moved folder that read a column which the snapshot before
 * them does not have. SQLite reads such a name in double quotes as a text. This
 * only names them: SQL by hand can already repair the rows, and nothing in the
 * folder tells that for sure.
 */
function madeUpColumns(folder: string): string[] {
  type Columns = Record<string, { generated?: object }>;
  type Tables = Record<string, { columns: Columns }>;
  const before: (Snapshot & { tables?: Tables })[] = [];
  const ran: { sql: string; tables?: Tables }[] = [];
  const found: string[] = [];
  for (const name of migrationFolders(folder)) {
    const file = join(folder, name, "migration.sql");
    const snapshot = join(folder, name, "snapshot.json");
    let own: (typeof before)[number] | undefined;
    try {
      own = JSON.parse(readFileSync(snapshot, "utf8"));
    } catch {
      // Not there, or not JSON. This runs once, so it still names what it can.
    }
    const previous =
      // A copied snapshot, as 0.16 needed for a migration by hand.
      before.findLast((it) => it.id === own?.id) ??
      before.findLast((it) => it.id === own?.prevId) ??
      before.at(-1);
    if (own) before.push(own);
    const sql = readFileSync(file, "utf8");
    for (const copy of sql.matchAll(REBUILD_COPY)) {
      const [, table, into, from, old] = copy as unknown as string[];
      // A list that a person changed says what they want.
      if (table !== old || into!.trim() !== from!.trim()) continue;
      const altered = `ALTER TABLE ["\`]?${RegExp.escape(old!)}["\`]?\\s+`;
      const earlier = sql.slice(0, copy.index);
      const renamed = new RegExp(
        `ALTER TABLE \`(?!__new_)([^\`]+)\` RENAME TO \`${RegExp.escape(old!)}\``,
      ).exec(earlier)?.[1];
      const known = previous?.tables?.[renamed ?? old!]?.columns;
      if (!known) continue;
      const had = new Set(Object.keys(known).map((it) => it.toLowerCase()));
      const now = own?.tables?.[old!]?.columns;
      const names = (into!.match(/"[^"]+"/g) ?? []).filter((it) => {
        const column = it.slice(1, -1);
        // A person can have added or renamed the column before the copy.
        const made = new RegExp(
          `${altered}(ADD|RENAME\\s+(COLUMN\\s+)?\\S+\\s+TO)\\s+(COLUMN\\s+)?["\`]?${RegExp.escape(column)}(?![\\w$])`,
          "i",
        );
        return (
          !had.has(column.toLowerCase()) &&
          // `migrate` does not copy a generated column.
          !now?.[column]?.generated &&
          !made.test(earlier) &&
          // Or in an earlier file, by hand: then the snapshot of that file lacks it.
          !ran.some(
            (it) => !it.tables?.[old!]?.columns[column] && made.test(it.sql),
          )
        );
      });
      if (names.length)
        found.push(`${file} copies ${names.join(", ")} to ${old}`);
    }
    ran.push({ sql, tables: own?.tables });
  }
  return found;
}

type Snapshot = {
  id: string;
  version: string;
  prevIds?: string[];
  /** The one that it follows, in drizzle-kit 0.31. */
  prevId?: string;
};

/** A snapshot of drizzle-kit's own CLI on Postgres: what one migration changed, not the whole schema. */
type DiffSnapshot = Snapshot & { type: "diff"; prevIds: string[] };

/** One row of a whole-schema snapshot: a table, or a part of one, which names its `table`. */
interface Entity {
  entityType: string;
  schema?: string;
  table?: string;
  name?: string;
  /** Set on a Postgres column of an enum type, whose name is `type`. */
  typeSchema?: string | null;
  type?: string;
  /** Set on an enum. */
  values?: string[];
  /** Set on a foreign key. */
  schemaTo?: string;
  tableTo?: string;
}

type WholeSnapshot = Snapshot & { ddl: Entity[] };

/** A migration's snapshot, with its folder and the ids of the snapshots it followed. */
interface Migration {
  name: string;
  snapshot: Snapshot;
  parents: string[];
}

const isDiff = (snapshot: Snapshot): snapshot is DiffSnapshot =>
  (snapshot as Partial<DiffSnapshot>).type === "diff";

/**
 * The folder's snapshots by id, in folder order. One that drizzle-kit 0.31 wrote
 * names the one it follows in `prevId`. When that is missing and nothing says
 * that branches were merged, it follows the one before it, as the journal was
 * one ordered list.
 */
function readSnapshots(folder: string): Map<string, Migration> {
  const byId = new Map<string, Migration>();
  let before: string | undefined;
  const names = migrationFolders(folder);
  /** The last folder without a snapshot. */
  let lost = "";
  /**
   * Whether `prevId` says where a branch started: it is there, or none. Or it is
   * missing, and another names it too, or the folder that lost it is not the one before.
   */
  const branches = (prevId: string) =>
    byId.has(prevId) ||
    NO_SNAPSHOT.has(prevId) ||
    (lost && before && lost < byId.get(before)!.name) ||
    [...byId.values()].some((it) => it.snapshot.prevId === prevId);
  for (const name of names) {
    const file = join(folder, name, "snapshot.json");
    // Only the last may not lack one: its change would be written again.
    if (!existsSync(file)) {
      lost = name;
      if (name !== names.at(-1)) continue;
      throw new ConfigError(`Brick: ${file} is missing; restore it from git.`);
    }
    const snapshot: Snapshot = JSON.parse(readFileSync(file, "utf8"));
    const twin = byId.get(snapshot.id);
    if (twin && !isDeepStrictEqual(twin.snapshot, snapshot))
      throw new ConfigError(
        `Brick: in ${folder}, the snapshots of ${twin.name} and ${name} have the same id and differ. Give the one in ${file} an \`id\` of its own, a new UUID, and run \`brick db generate\` again.`,
      );
    const { prevId } = snapshot;
    const parents =
      snapshot.prevIds ??
      twin?.parents ??
      (prevId && branches(prevId) ? [prevId] : before ? [before] : []);
    // The earlier one that names the same missing snapshot follows it too.
    if (prevId && parents[0] === prevId && !byId.has(prevId))
      for (const each of byId.values())
        if (!each.snapshot.prevIds && each.snapshot.prevId === prevId)
          each.parents = [prevId];
    // The first follows an empty schema, as an id that is not in the folder does.
    byId.set(snapshot.id, {
      name,
      snapshot,
      parents: parents.length ? parents : [""],
    });
    before = snapshot.id;
  }
  return byId;
}

/** The parents of a first migration: ours, and drizzle-kit's. */
const NO_SNAPSHOT = new Set(["", "00000000-0000-0000-0000-000000000000"]);

/** `id` and every snapshot it follows, those missing from the folder included. */
function historyOf(byId: Map<string, Migration>, id: string): Set<string> {
  const history = new Set([id]);
  // The loop also visits the ids it adds.
  for (const each of history)
    for (const parent of byId.get(each)?.parents ?? []) history.add(parent);
  return history;
}

/**
 * The whole schema after the migration of a diff snapshot. drizzle-kit's
 * `reconstruct` refuses a folder that holds the whole-schema snapshots Brick
 * writes, so it gets only the diffs back to the last of those, which it takes
 * as the base they start from.
 */
async function wholeSnapshot(
  folder: string,
  byId: Map<string, Migration>,
  last: DiffSnapshot,
): Promise<Snapshot> {
  const { reconstruct, up } = await import("drizzle-kit/api-postgres");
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

/** The table an entity belongs to, or the entity itself when it is no part of a table. */
const ownerOf = ({ entityType, schema, table, name }: Entity) => {
  const path = [schema, table ?? name].filter(Boolean).join(".");
  return table || entityType === "tables"
    ? path
    : `${entityType.replace(/s$/, "")} ${path}`;
};

/** What an entity cannot be without: its Postgres schema, its column's enum, and the table its foreign key points at. */
const needsOf = (entity: Entity) => [
  ...(entity.schema ? [`schema ${entity.schema}`] : []),
  ...(entity.typeSchema ? [`enum ${entity.typeSchema}.${entity.type}`] : []),
  ...(entity.tableTo
    ? [[entity.schemaTo, entity.tableTo].filter(Boolean).join(".")]
    : []),
];

/** What the migrations of one branch did, by owner. */
interface Changes {
  changed: Set<string>;
  /** Those of `changed` that lost or altered a part they had, rather than only gained one. */
  altered: Set<string>;
  /** What those in `changed` need, before or after the change. */
  needed: Set<string>;
}

/** A schema's entities by owner. */
const byOwner = (ddl: readonly Entity[]) =>
  Map.groupBy(ddl, (entity) => ownerOf(entity));

/** Whether an enum has its values still, in their order, and more: every table that uses it works as before. */
const onlyGainedValues = ([before]: Entity[], [after]: Entity[]) => {
  if (before?.entityType !== "enums" || !after) return false;
  const old = new Set(before.values);
  return isDeepStrictEqual(
    after.values?.filter((value) => old.has(value)),
    before.values,
  );
};

/** An owner's entities, each as text that is equal when the entity is. */
const textsOf = (entities: readonly Entity[] = []) =>
  new Set(
    entities.map((entity) =>
      JSON.stringify(
        Object.entries(entity).sort(([a], [b]) => (a < b ? -1 : 1)),
      ),
    ),
  );

/**
 * The schema the folder's migrations lead to, and the ids of the snapshots that
 * no other follows, which the next one follows. Merged git branches leave
 * several of those. drizzle-kit combines them only inside its own CLI, and there
 * not from the whole-schema snapshots Brick writes. So take each table from the
 * branch that changed it, and stop when two branches changed the same one, or
 * when one altered what a table the other changed needs. The SQL of both then
 * may not run, or leaves another schema than the snapshots say, such as a SQLite
 * rebuild that drops a column the other branch added.
 */
async function previousSchema(
  folder: string,
  upgrade: (snapshot: Snapshot) => WholeSnapshot,
  merge: boolean,
): Promise<{
  snapshot?: WholeSnapshot;
  ids: string[];
  /** With `merge`: the owners that several branches changed, each with its entities in every branch. */
  shared?: Map<string, Entity[]>;
}> {
  const byId = readSnapshots(folder);
  const followed = new Set([...byId.values()].flatMap((it) => it.parents));
  const ids = [...byId.keys()].filter((id) => !followed.has(id));
  const circular = [...byId].some(([id, { parents }]) =>
    parents.some((parent) => historyOf(byId, parent).has(id)),
  );
  if (circular)
    throw new ConfigError(
      `Brick: the snapshots in ${folder} follow each other in a circle; restore their \`prevIds\` from git.`,
    );
  const read = new Map<string, WholeSnapshot>();
  const schemaOf = async (id: string) => {
    let whole = read.get(id);
    const snapshot = byId.get(id)?.snapshot;
    if (!whole && snapshot) {
      whole = upgrade(
        isDiff(snapshot)
          ? await wholeSnapshot(folder, byId, snapshot)
          : snapshot,
      );
      read.set(id, whole);
    }
    return whole;
  };
  if (ids.length < 2)
    return { snapshot: ids[0] ? await schemaOf(ids[0]) : undefined, ids };
  const orphan = [...byId].find(([, { parents }]) =>
    parents.some((parent) => !NO_SNAPSHOT.has(parent) && !byId.has(parent)),
  );
  if (orphan) {
    const [, { name, snapshot, parents }] = orphan;
    const without = migrationFolders(folder).filter(
      (each) => each < name && !existsSync(join(folder, each, "snapshot.json")),
    );
    const after = [...byId.keys()]
      // Another branch can follow the same missing snapshot.
      .filter((each) =>
        parents.some(
          (parent) =>
            !byId.has(parent) &&
            !NO_SNAPSHOT.has(parent) &&
            historyOf(byId, each).has(parent),
        ),
      )
      .map((each) => byId.get(each)!.name);
    const found = parents.filter((parent) => byId.has(parent));
    // The one before the folder that lost its snapshot, when that is still there.
    const lost = without.at(-1) ?? name;
    const before = [...byId].findLast(([, it]) => it.name < lost);
    const follow = found.length ? found : before ? [before[0]] : [];
    const doubt =
      !found.length && before
        ? ` That is the id of ${before[1].name}. If ${before[1].name} is from another git branch, take the id of the last migration before the point where the branches parted.`
        : "";
    throw new ConfigError(
      [
        `Brick: cannot read the snapshots in ${folder}: ${name} follows a snapshot that is missing. ${without.length ? `Without a snapshot.json: ${without.join(", ")}. ` : ""}Restore it from git.`,
        `When it is lost and no database you keep ran them, delete ${[...without, ...after].join(", ")} and run \`brick db generate\` again. Copy out SQL you wrote by hand first.`,
        // A diff says nothing without the snapshot it follows.
        ...(isDiff(snapshot)
          ? []
          : [
              `When it is lost and a database you keep ran them, set \`prevIds\` to ${JSON.stringify(follow)} in ${join(folder, name, "snapshot.json")} and run \`brick db generate\` again.${doubt} ${REPEATED}`,
              CHECK,
            ]),
      ].join("\n"),
    );
  }

  /** What the migrations in `history` and not in `other` did, one by one: a later one may undo another. */
  const changedIn = (history: Set<string>, other: Set<string>) => {
    const own = [...history.difference(other)].filter((id) => byId.has(id));
    const key = own.sort().join();
    const found = changes.get(key) ?? changedBy(own);
    changes.set(key, found);
    return found;
  };
  // A merge asks for the changes before it, so without this each merge doubles the work.
  const changes = new Map<string, Promise<Changes>>();
  const changedBy = async (ids: string[]): Promise<Changes> => {
    const changed = new Set<string>();
    const altered = new Set<string>();
    const needed = new Set<string>();
    for (const id of ids) {
      const migration = byId.get(id)!;
      const after = byOwner((await schemaOf(id))!.ddl);
      const parents = await Promise.all(
        migration.parents.map(async (parent) => ({
          history: historyOf(byId, parent),
          // An empty schema for the first migration.
          before: byOwner((await schemaOf(parent))?.ddl ?? []),
        })),
      );
      const owners = [after, ...parents.map((parent) => parent.before)];
      for (const owner of new Set(owners.flatMap((it) => [...it.keys()]))) {
        const now = textsOf(after.get(owner));
        const same = parents.filter(({ before }) =>
          isDeepStrictEqual(textsOf(before.get(owner)), now),
        );
        for (const parent of parents) {
          if (same.includes(parent)) continue;
          // After a merge, a difference from one parent is no change when the other parent made it.
          let inherited = false;
          for (const { history } of same)
            inherited ||= (
              await changedIn(history, parent.history)
            ).changed.has(owner);
          if (inherited) continue;
          changed.add(owner);
          const had = parent.before.get(owner) ?? [];
          const has = after.get(owner) ?? [];
          if (!textsOf(had).isSubsetOf(now) && !onlyGainedValues(had, has))
            altered.add(owner);
          for (const entity of [...had, ...has])
            for (const need of needsOf(entity)) needed.add(need);
        }
      }
    }
    return { changed, altered, needed };
  };

  const combined = new Map<string, Entity[]>();
  const shared = new Set<string>();
  let known = new Set<string>();
  for (const [index, id] of ids.entries()) {
    const schema = (await schemaOf(id))!;
    const history = historyOf(byId, id);
    for (const other of ids.slice(0, index)) {
      const otherHistory = historyOf(byId, other);
      const ours = await changedIn(history, otherHistory);
      const theirs = await changedIn(otherHistory, history);
      const clash = ours.changed
        .intersection(theirs.changed)
        .union(ours.altered.intersection(theirs.needed))
        .union(theirs.altered.intersection(ours.needed));
      if (clash.size && !merge)
        throw new ConfigError(branchConflict(folder, clash, byId, [other, id]));
      for (const owner of ours.changed.intersection(theirs.changed))
        shared.add(owner);
    }
    const own = byOwner(schema.ddl);
    for (const owner of (await changedIn(history, known)).changed) {
      const entities = own.get(owner);
      if (entities) combined.set(owner, entities);
      else combined.delete(owner);
    }
    known = known.union(history);
  }
  const last = (await schemaOf(ids.at(-1)!))!;
  const leaves = await Promise.all(ids.map(schemaOf));
  return {
    snapshot: { ...last, ddl: [...combined.values()].flat() },
    ids,
    shared: new Map(
      [...shared].map((owner) => [
        owner,
        leaves.flatMap((leaf) => byOwner(leaf!.ddl).get(owner) ?? []),
      ]),
    ),
  };
}

/** What to do with a migration written after snapshots that do not hold every change of their folders. */
const REPEATED =
  "If the new migration.sql repeats a change that those databases have, or get from a folder they have not run, delete it there, and leave `SELECT 1;` when none remains.";

/** How to tell that a folder settled by hand is right, and what to do when it is not. */
const CHECK =
  "Then run `brick db migrate` and `brick db push` on an empty database and on a copy of each one you keep. Push must print `no schema changes` on all of them. If it changes the empty one, the new migration.sql lacks that change. If it changes a copy, make that change by hand in the database it was made from, after you migrate it.";

/** What to do before the folders of a branch go: `generate` cannot know a rename. */
const BY_HAND =
  "Before you delete a folder, copy out the SQL you wrote by hand in it. A rename that you wrote comes back as a drop and an add, or as a new table and a `DROP TABLE`, which loses the rows: put your `RENAME` in their place before you migrate.";

/** What `--merge` cannot settle, and the way on that fits every such pair of branches. */
const CONTRADICTION =
  "`--merge` does not help when the branches contradict each other: one drops or renames what the other changes, or both add or both drop the same column. `brick db migrate` can then fail with the error of the database, and it changes nothing when it does. In that case, delete the folders of one branch and of the merge, run `brick db generate` again, and copy the rows of each database that ran a deleted folder into a new one. " +
  BY_HAND;

/** What to do about two branches that `previousSchema` cannot combine. */
function branchConflict(
  folder: string,
  owners: Set<string>,
  byId: Map<string, Migration>,
  [first, second]: [string, string],
): string {
  const nameOf = (id: string) => byId.get(id)!.name;
  const sqlite =
    (byId.get(first)!.snapshot as { dialect?: string }).dialect === "sqlite";
  /** The folders of `id`'s branch, with those that follow them. */
  const branch = (id: string, other: string) => {
    const own = historyOf(byId, id).difference(historyOf(byId, other));
    return [...byId.keys()]
      .filter((each) => !historyOf(byId, each).isDisjointFrom(own))
      .map(nameOf)
      .join(", ");
  };
  return [
    `Brick: two git branches with migrations were merged in ${folder}, and what they did to ${[...owners].sort().join(", ")} cannot be combined safely. Their last migrations are ${nameOf(first)} and ${nameOf(second)}. No migration was written.`,
    `First choice: delete the folders of a branch that no database you keep ran, either ${branch(first, second)}, or ${branch(second, first)}. Run \`brick db generate\` again. It writes that change again, after the other branch. ${BY_HAND}`,
    `If databases you keep ran both, or one ran each: keep every folder as it is, and run \`brick db generate --merge\`. ${
      sqlite
        ? "It writes one migration that follows both branches, and gives each table that both changed the columns that the app declares. Do not edit the older migrations."
        : `It writes one migration that follows both branches. ${REPEATED}`
    }`,
    CONTRADICTION,
    CHECK,
  ].join("\n");
}

/** What drizzle's `pgEnum(name, values)` returns. */
type PgEnum = (() => unknown) & { enumName: string; schema?: string };

/** Stands for drizzle's `pgSchema(name)`, which drizzle-kit takes by its entity kind. */
class PgSchema {
  static readonly [ENTITY_KIND] = "PgSchema";
  constructor(readonly schemaName: string) {}
}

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
 * The schema to compare a SQLite merge with, so that drizzle-kit rebuilds each
 * table that several branches changed. The databases ran the branches in
 * different orders, and a rebuild brings a table to one shape from any of them.
 * `migrate` keeps what a branch's own rebuild did not know, so every column of
 * every branch is there to copy.
 */
function rebuildShared(
  from: Entity[],
  to: Entity[],
  shared: Map<string, Entity[]>,
): Entity[] {
  const wanted = byOwner(to);
  return [
    ...from.filter((entity) => !shared.has(ownerOf(entity))),
    ...[...shared].flatMap(([owner, branches]) => {
      const now = wanted.get(owner);
      // The app has no such table: drop it.
      if (!now) return from.filter((entity) => ownerOf(entity) === owner);
      const there = new Set(
        branches
          .filter((it) => it.entityType === "columns")
          .map((it) => it.name),
      );
      // Another type is what makes drizzle-kit rebuild the table.
      return now
        .filter(
          (it) =>
            it.entityType === "tables" ||
            it.entityType === "pks" ||
            (it.entityType === "columns" && there.has(it.name)),
        )
        .map((it) =>
          it.entityType === "columns" ? { ...it, type: `${it.type}_` } : it,
        );
    }),
  ];
}

/**
 * Diff the tables against the schema of the folder's snapshots with drizzle-kit and write
 * the SQL and snapshot in drizzle-kit 1.0's layout, which `migrateDatabase`
 * reads: `<YYYYMMDDHHMMSS>_<name>/migration.sql` and `snapshot.json`. A folder
 * Brick 0.16 wrote is moved into that layout first. Returns what writes the
 * migration and gives its SQL file, if there is a change.
 */
async function planMigration(
  entry: AppDatabase,
  folder: string,
  { name = "migration", merge = false }: DbCommandOptions,
  label: string,
): Promise<(() => string) | undefined> {
  const postgres = entry.engine === "postgres";
  if (upgradeFolder(folder, label)) {
    console.log(`${label}: moved ${folder} to drizzle-kit 1.0's layout`);
    const copies = postgres ? [] : madeUpColumns(folder);
    if (copies.length)
      console.log(
        [
          `${label}: check these copies. The snapshot before each one does not have the columns it names:`,
          ...copies.map((it) => `  ${it}`),
          "Each row that is in the table when the copy runs gets the name of the column as a text, and a renamed column loses its old values. SQL that you wrote by hand can already repair that. Before a database that you keep runs the copy, look whether its table has the column. If it does not, correct the copy. Where it ran, look for wrong values: https://www.brickkit.dev/docs/cli/db#a-sqlite-migration-from-016-that-rebuilds-a-table-and-adds-a-column",
        ].join("\n"),
      );
  }
  const kit = postgres
    ? await import("drizzle-kit/api-postgres")
    : await import("drizzle-kit/payload/sqlite");
  const {
    snapshot: prev,
    ids,
    shared,
  } = await previousSchema(
    folder,
    (snapshot) =>
      postgres
        ? (kit as typeof import("drizzle-kit/api-postgres")).up(snapshot)
            .snapshot
        : ((snapshot.version === "6"
            ? (kit as typeof import("drizzle-kit/payload/sqlite")).up(
                snapshot as never,
              )
            : snapshot) as WholeSnapshot),
    merge,
  );
  const cur: Snapshot = await kit.generateDrizzleJson(
    drizzleSchema(entry.tables),
  );
  if (ids.length) cur.prevIds = ids;
  const from = prev ?? (await kit.generateDrizzleJson({}));
  if (shared && !postgres)
    (from as WholeSnapshot).ddl = rebuildShared(
      (from as WholeSnapshot).ddl,
      (cur as WholeSnapshot).ddl,
      shared,
    );
  const statements = await answering((hints) =>
    kit.generateMigration(from as never, cur as never, { hints }),
  );
  // A merge without a change of its own still follows the branches.
  if (!statements.length && merge && ids.length > 1)
    statements.push("SELECT 1;");
  if (!statements.length) return undefined;
  return () => {
    // A second after the last, as drizzle-kit does, so two made in one second keep their order.
    const last = migrationFolders(folder).at(-1);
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
  };
}

/** The SQL text of a drizzle `sql.raw(text)`, which is all drizzle-kit's Postgres push hands the database. */
function rawText(query: unknown): string {
  return (query as { queryChunks: { value?: string }[] }).queryChunks
    .map((chunk) => chunk.value ?? "")
    .join("");
}

/** The Postgres enums, each with its labels and the tables with a column of it, or of an array of it. */
const ENUMS = `
  SELECT nspname AS "schema", typname AS "name",
    (SELECT coalesce(json_agg(enumlabel ORDER BY enumsortorder), '[]') FROM pg_catalog.pg_enum WHERE enumtypid = pg_type.oid) AS "values",
    (
      SELECT coalesce(json_agg(homes.nspname || '.' || relname), '[]')
      FROM pg_catalog.pg_attribute
      JOIN pg_catalog.pg_class ON pg_class.oid = attrelid
      JOIN pg_catalog.pg_namespace homes ON homes.oid = relnamespace
      WHERE atttypid IN (pg_type.oid, typarray) AND relkind IN ('r', 'p') AND NOT attisdropped
    ) AS "tables"
  FROM pg_catalog.pg_type
  JOIN pg_catalog.pg_namespace ON pg_namespace.oid = typnamespace
  WHERE typtype = 'e'`;

interface EnumRow {
  schema: string;
  name: string;
  values: string[];
  tables: string[];
}

/** Drops an enum unless something still depends on it, or another role owns it. */
const dropUnused = ({ schema, name }: EnumRow) => {
  const type = [schema, name]
    .map((part) => `"${part.replaceAll('"', '""')}"`)
    .join(".");
  return `DO $brick$ BEGIN DROP TYPE ${type}; EXCEPTION WHEN dependent_objects_still_exist OR insufficient_privilege THEN NULL; END $brick$`;
};

/** The types that columns name themselves, such as a `customType`, as `<schema>.<name>` or a bare name. */
const typesNamed = (tables: readonly Table[]) =>
  new Set(
    tables
      .flatMap(columnsOf)
      .filter((column) => typeof column.enum !== "function")
      .map((column) => column.getSQLType().replace(/"|(\[\d*\])+$/g, "")),
  );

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
    const namespaces = namespacesOf(entry.tables);
    const enums = new Set(enumsOf(entry.tables).keys());
    const enumRows = async () =>
      (await connection.rows(ENUMS)) as unknown as EnumRow[];
    const inUse = ({ tables: users }: EnumRow) =>
      users.some((table) => tables.has(table));
    const named = typesNamed(entry.tables);
    // The enums the app no longer declares, and its tables have. drizzle-kit has
    // to see one to change its column, and drops what it is not handed: hand it
    // the enum and its schema. Whether to drop it, Postgres decides at the end.
    const givenUp = (await enumRows()).filter(
      (row) =>
        inUse(row) &&
        !enums.has(`${row.schema}.${row.name}`) &&
        !named.has(`${row.schema}.${row.name}`) &&
        !named.has(row.name),
    );
    for (const { schema: home, name, values } of givenUp) {
      // drizzle-kit does not see an enum without labels, and would create it again.
      if (!values.length) continue;
      if (!namespaces.has(home) && home !== "public")
        schema[`schema:${home}`] = new PgSchema(home);
      namespaces.add(home);
      enums.add(`${home}.${name}`);
      schema[`enum:${home}.${name}`] = Object.assign(() => {}, {
        [IS_PG_ENUM]: true,
        enumName: name,
        enumValues: values,
        schema: home === "public" ? undefined : home,
      });
    }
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
            schemas: [...namespaces],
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
    if (!statements.length) return 0;
    await connection.transaction([...statements, ...givenUp.map(dropUnused)]);
    if (givenUp.length) {
      const left = await enumRows();
      for (const { schema: home, name } of givenUp) {
        const row = left.find((it) => it.schema === home && it.name === name);
        if (row && !inUse(row))
          console.log(
            `enum ${home}.${name}: left in place, as something else still uses it or another role owns it`,
          );
      }
    }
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
