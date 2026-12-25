import { afterAll, describe, expect, it, spyOn } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import {
  bigint,
  pgEnum,
  pgTable,
  text as pgText,
  timestamp,
} from "drizzle-orm/pg-core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import * as Brick from "../src";

const dir = mkdtempSync(join(tmpdir(), "brick-database-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const items = sqliteTable("items", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  quantity: integer("quantity").notNull().default(0),
  category: text("category").notNull().default("misc"),
  createdAt: integer("created_at"),
  ownerId: text("owner_id"),
});

/** Runs `effect` on a fresh database handle's layer. */
const on = <A, E>(
  database: Brick.AnyDatabaseHandle,
  effect: Effect.Effect<A, E, any>,
) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(database.layer)) as Effect.Effect<A, E>,
  );

describe("Brick.Database options", () => {
  it("is a handle, and nothing else is", () => {
    const database = Brick.Database("main", {
      tables: { items },
      sqlite: ":memory:",
    });
    expect(Brick.isDatabaseHandle(database)).toBe(true);
    expect(database.kind).toBe("brick-database");
    expect(Brick.isDatabaseHandle(null)).toBe(false);
    expect(Brick.isDatabaseHandle({ tables: {}, engine: "sqlite" })).toBe(
      false,
    );
    expect(Brick.isDatabaseHandle("brick-database")).toBe(false);
  });

  it("keeps its name and connection settings for brick db, out of sight", () => {
    const sqlite = Brick.Database("main", {
      tables: { items },
      sqlite: "./a.db",
      wal: false,
    });
    expect(sqlite.name).toBe("main");
    expect(Effect.runSync(sqlite.connection)).toEqual({
      engine: "sqlite",
      filename: "./a.db",
      foreignKeys: undefined,
      wal: false,
    });
    const postgres = Brick.Database("postgres", {
      tables: { items },
      postgres: "postgres://u:secret@h/db",
      max: 3,
    });
    expect(postgres.name).toBe("postgres");
    expect(Effect.runSync(postgres.connection)).toMatchObject({
      engine: "postgres",
      url: "postgres://u:secret@h/db",
      max: 3,
    });
    // The URL's password must not travel with the handle into a log.
    expect(Object.keys(postgres)).not.toContain("connection");
  });

  it("refuses a database without a name, and two of one name in an app", () => {
    expect(() =>
      // @ts-expect-error the config alone, as before 0.18
      Brick.Database({ tables: { items }, sqlite: ":memory:" }),
    ).toThrow("a database needs its name first");
    const make = () =>
      Brick.Database("main", { tables: { items }, sqlite: ":memory:" });
    const shared = make();
    const one = Brick.Service("one", { database: shared });
    const two = Brick.Service("two", { database: shared });
    const other = Brick.Service("other", { database: make() });
    expect(() => Brick.App({ services: [one, two] })).not.toThrow();
    expect(() => Brick.App({ services: [one, other] })).toThrow(
      'two databases are named "main"',
    );
  });

  it("enforces foreign keys unless told not to", async () => {
    const tables = {};
    const schema = (database: Brick.AnyDatabaseHandle) =>
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        yield* db.run(sql`create table parent (id integer primary key)`);
        yield* db.run(
          sql`create table child (parent_id integer references parent (id))`,
        );
        const [{ foreign_keys }] = yield* db.all(sql`pragma foreign_keys`);
        const insert = yield* Effect.result(
          db.run(sql`insert into child (parent_id) values (99)`),
        );
        return { foreign_keys, inserted: insert._tag === "Success" };
      });
    const enforced = Brick.Database("enforced", { tables, sqlite: ":memory:" });
    expect(await on(enforced, schema(enforced))).toEqual({
      foreign_keys: 1,
      inserted: false,
    });
    const lax = Brick.Database("lax", {
      tables,
      sqlite: ":memory:",
      foreignKeys: false,
    });
    expect(await on(lax, schema(lax))).toEqual({
      foreign_keys: 0,
      inserted: true,
    });
  });

  it("makes the folders of the SQLite file, and uses the write-ahead log unless told not to", async () => {
    const file = join(dir, "made", "deeper", "app.db");
    expect(existsSync(join(dir, "made"))).toBe(false);
    const journal = (database: Brick.AnyDatabaseHandle) =>
      on(
        database,
        Effect.gen(function* () {
          const db: any = yield* database.Database;
          const [{ journal_mode }] = yield* db.all(sql`pragma journal_mode`);
          return journal_mode;
        }),
      );
    expect(
      await journal(Brick.Database("main", { tables: {}, sqlite: file })),
    ).toBe("wal");
    expect(existsSync(file)).toBe(true);
    expect(
      await journal(
        Brick.Database("main", {
          tables: {},
          sqlite: join(dir, "plain", "app.db"),
          wal: false,
        }),
      ),
    ).toBe("delete");
  });

  it("fails with a typed error when the file's folder cannot be made", async () => {
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "a file, not a folder");
    const database = Brick.Database("main", {
      tables: {},
      sqlite: join(blocker, "inside", "app.db"),
    });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(Effect.flatMap(database.Database, () => Effect.void)).pipe(
        Effect.provide(database.layer),
      ),
    );
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("could not create the folder");
  });

  it("opens a database on its own, until the scope closes", async () => {
    const program = Effect.scoped(
      Effect.gen(function* () {
        const db: any = yield* Brick.createSQLiteDatabase({
          tables: { items },
        });
        yield* Brick.syncSchema([items], db);
        yield* db.insert(items).values({ id: "a", title: "A" });
        expect(yield* db.query.items.findMany()).toHaveLength(1);
        return db;
      }),
    );
    const db: any = await Effect.runPromise(program as Effect.Effect<any>);
    const after = await Effect.runPromise(
      Effect.result(db.select().from(items)),
    );
    expect(after._tag).toBe("Failure");
  });

  it("types the connection options of Postgres, and connects lazily", () => {
    // Nothing connects until the layer is built, so a URL nobody answers is fine.
    const database = Brick.Database("main", {
      tables: {},
      postgres: "postgres://nobody@localhost:1/none",
      ssl: { rejectUnauthorized: false },
      max: 3,
      min: 1,
      idleTimeout: "10 seconds",
      maxLifetime: "30 minutes",
      connectTimeout: 5000,
      statementTimeout: "30 seconds",
      applicationName: "my-app",
      prepare: false,
    });
    expect(database.engine).toBe("postgres");
    expect(Effect.runSync(database.connection)).toMatchObject({
      statementTimeout: "30 seconds",
      applicationName: "my-app",
    });
  });
});

describe("syncSchema on SQLite", () => {
  it("creates the missing tables from a handle, a record or a list, and keeps existing ones", async () => {
    const database = Brick.Database("main", {
      tables: { items },
      sqlite: ":memory:",
    });
    await on(
      database,
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        yield* Brick.syncSchema(database);
        yield* db.insert(items).values({ id: "a", title: "A" });
        yield* Brick.syncSchema(database);
        yield* Brick.syncSchema({ items }, db);
        yield* Brick.syncSchema([items], db);
        const rows = yield* db.select().from(items);
        expect(rows).toEqual([
          {
            id: "a",
            title: "A",
            quantity: 0,
            category: "misc",
            createdAt: null,
            ownerId: null,
          },
        ]);
      }),
    );
  });

  it("makes tables whose defaults are SQL, dates or JSON", async () => {
    const stamped = sqliteTable("stamped", {
      id: text("id").primaryKey(),
      at: integer("at")
        .notNull()
        .default(sql`(unixepoch())`),
      since: integer("since", { mode: "timestamp" }).default(new Date(1000)),
      meta: text("meta", { mode: "json" }).default({ a: 1 }),
    });
    const database = Brick.Database("main", {
      tables: { stamped },
      sqlite: ":memory:",
    });
    await on(
      database,
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        yield* Brick.syncSchema(database);
        yield* db.insert(stamped).values({ id: "a" });
        const [row] = yield* db.select().from(stamped);
        expect(row.at).toBeGreaterThan(0);
        expect(row.since).toEqual(new Date(1000));
        expect(row.meta).toEqual({ a: 1 });
      }),
    );
  });

  it("skips enums in a schema record, on SQLite and Postgres", async () => {
    const mood = pgEnum("mood", ["a", "b"]);
    const things = pgTable("things", { id: pgText("id").primaryKey() });
    const executed: string[] = [];
    const exec = (query: any) => {
      executed.push(JSON.stringify(query.queryChunks));
      return Effect.succeed({ rows: [{ locked: true }] });
    };
    const pg = {
      execute: exec,
      transaction: (body: (tx: unknown) => unknown) => body({ execute: exec }),
    };
    await Effect.runPromise(Brick.syncSchema({ mood, things }, pg));
    expect(executed.some((s) => s.includes("CREATE TABLE"))).toBe(true);

    const sqlite = {
      all: () => Effect.succeed([]),
      run: () => Effect.void,
      transaction: (body: (tx: unknown) => unknown) => body(sqlite),
    };
    await Effect.runPromise(Brick.syncSchema({ mood, items }, sqlite));
  });

  it("makes the framework tables, and does nothing without tables", async () => {
    const outbox = Brick.outboxTable("sqlite");
    const database = Brick.Database("main", {
      tables: { outbox },
      sqlite: ":memory:",
    });
    await on(
      database,
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        yield* Brick.syncSchema(database);
        yield* Brick.syncSchema([], db);
        expect(yield* db.select().from(outbox)).toEqual([]);
      }),
    );
  });

  it("warns, and goes on, when a table cannot be made", async () => {
    const database = Brick.Database("main", {
      tables: { items },
      sqlite: ":memory:",
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    await on(
      database,
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        const broken = sqliteTable("broken", { id: text("id").primaryKey() });
        Object.defineProperty(broken, Symbol.for("drizzle:Name"), {
          value: 'bad"name',
        });
        yield* Brick.syncSchema([broken, items], db);
        // The second table was still made.
        yield* db.insert(items).values({ id: "x", title: "X" });
      }),
    );
    expect(String(warn.mock.calls[0]?.[0])).toContain("Failed to create table");
  });
});

describe("DDL generators", () => {
  it("writes an idempotent CREATE TABLE from the columns", () => {
    expect(Brick.generateSQLiteTableDdl(items)).toBe(
      `CREATE TABLE IF NOT EXISTS "items" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "title" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL DEFAULT 0,
  "category" TEXT NOT NULL DEFAULT 'misc',
  "created_at" INTEGER,
  "owner_id" TEXT
);`,
    );
    const flags = sqliteTable("flags", {
      on: integer("on", { mode: "boolean" }).default(true),
      note: text("note").default("it's").unique(),
    });
    expect(Brick.generateSQLiteTableDdl(flags)).toContain(
      `"on" INTEGER DEFAULT 1`,
    );
    expect(Brick.generateSQLiteTableDdl(flags)).toContain(
      `"note" TEXT UNIQUE DEFAULT 'it''s'`,
    );
  });

  it("writes the owner, sort and composite indexes, skipping what the table lacks", () => {
    expect(
      Brick.generateSQLiteIndexDdl(items, {
        ownerField: "ownerId",
        sortFields: ["createdAt", "missing"],
      }),
    ).toEqual([
      `CREATE INDEX IF NOT EXISTS "idx_items_owner_id" ON "items" ("owner_id");`,
      `CREATE INDEX IF NOT EXISTS "idx_items_created_at" ON "items" ("created_at");`,
      `CREATE INDEX IF NOT EXISTS "idx_items_owner_id_created_at" ON "items" ("owner_id", "created_at");`,
    ]);
    expect(Brick.generateSQLiteIndexDdl(items)).toEqual([
      `CREATE INDEX IF NOT EXISTS "idx_items_created_at" ON "items" ("created_at");`,
    ]);
  });
});

describe("ensureResourceIndexes", () => {
  it("creates the indexes of a SQLite table, and runs again without harm", async () => {
    const database = Brick.Database("main", {
      tables: { items },
      sqlite: ":memory:",
    });
    await on(
      database,
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        yield* Brick.syncSchema(database);
        const opts = { ownerField: "ownerId", sortFields: ["createdAt"] };
        yield* Brick.ensureResourceIndexes(db, items, opts);
        yield* Brick.ensureResourceIndexes(db, items, opts);
        const found = yield* db.all(
          sql`select name from sqlite_master where type = 'index' and name like 'idx_items_%' order by name`,
        );
        expect(found.map((row: any) => row.name)).toEqual([
          "idx_items_created_at",
          "idx_items_owner_id",
          "idx_items_owner_id_created_at",
        ]);
      }),
    );
  });

  it("creates Postgres indexes one after another, the extension first, and warns on a failure", async () => {
    const pages = pgTable("pages", {
      id: pgText("id").primaryKey(),
      title: pgText("title"),
      createdAt: pgText("created_at"),
    });
    const ran: string[] = [];
    let running = 0;
    const db = {
      execute: (query: any) =>
        Effect.promise(async () => {
          expect(++running).toBe(1);
          await Bun.sleep(1);
          running--;
          const text = query.queryChunks
            .map((chunk: any) => chunk.value)
            .join("");
          if (text.includes("created_at")) throw new Error("read-only");
          ran.push(text);
        }),
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    await Effect.runPromise(
      Brick.ensureResourceIndexes(db, pages, {
        sortFields: ["createdAt"],
        searchFields: ["title"],
      }),
    );
    expect(ran[0]).toBe("CREATE EXTENSION IF NOT EXISTS pg_trgm;");
    expect(ran.at(-1)).toContain("gin_trgm_ops");
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("full-text search", () => {
  it("builds a MATCH query of prefix terms, or none", () => {
    expect(Brick.buildFtsMatchQuery("red  chair")).toBe('"red"* AND "chair"*');
    expect(Brick.buildFtsMatchQuery('say "hi"')).toBe('"say"* AND "hi"*');
    expect(Brick.buildFtsMatchQuery(' "" ')).toBeNull();
    expect(Brick.buildFtsMatchQuery("")).toBeNull();
    expect(
      Brick.buildFtsMatchQuery(Array(15).fill("a").join(" "))!.split(" AND "),
    ).toHaveLength(10);
  });

  it("indexes the rows that exist and the ones written later, in step with the table", async () => {
    const database = Brick.Database("main", {
      tables: { items },
      sqlite: ":memory:",
    });
    await on(
      database,
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        yield* Brick.syncSchema(database);
        yield* db
          .insert(items)
          .values({ id: "1", title: "Mechanical Keyboard" });
        yield* Brick.ensureSQLiteFts(db, items, ["title", "category"]);
        yield* Brick.ensureSQLiteFts(db, items, ["title", "category"]);
        yield* db.insert(items).values({ id: "2", title: "Ergonomic Chairs" });
        const search = (term: string) =>
          db
            .all(
              sql`select id from items_fts where items_fts match ${Brick.buildFtsMatchQuery(term)} order by id`,
            )
            .pipe(Effect.map((rows: any[]) => rows.map((row) => row.id)));
        expect(yield* search("keyb")).toEqual(["1"]);
        // The porter tokenizer finds "Chairs" by "chair".
        expect(yield* search("chair")).toEqual(["2"]);
        yield* db
          .update(items)
          .set({ title: "Standing Desk" })
          .where(sql`id = '1'`);
        expect(yield* search("keyb")).toEqual([]);
        expect(yield* search("desk")).toEqual(["1"]);
        yield* db.delete(items).where(sql`id = '2'`);
        expect(yield* search("chair")).toEqual([]);
      }),
    );
  });

  it("does nothing for no columns, columns the table lacks, or a Postgres table", async () => {
    const database = Brick.Database("main", {
      tables: { items },
      sqlite: ":memory:",
    });
    await on(
      database,
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        yield* Brick.syncSchema(database);
        yield* Brick.ensureSQLiteFts(db, items, []);
        yield* Brick.ensureSQLiteFts(db, items, ["nope"]);
        yield* Brick.ensureSQLiteFts(
          db,
          pgTable("pg_things", { id: pgText("id").primaryKey() }),
          ["id"],
        );
        const tables = yield* db.all(
          sql`select name from sqlite_master where name like '%_fts%'`,
        );
        expect(tables).toEqual([]);
      }),
    );
  });

  it("warns when full-text search can't be set up, instead of failing silently", async () => {
    const database = Brick.Database("main", {
      tables: { items },
      sqlite: ":memory:",
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    await on(
      database,
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        // The table was never created, so its triggers can't be.
        yield* Brick.ensureSQLiteFts(db, items, ["title"]);
      }),
    );
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      "Skipped full-text search for items",
    );
  });
});

describe("migrateDatabase", () => {
  /** A drizzle 1.0 migrations folder: one folder per migration, each with a migration.sql. */
  const folder = (name: string, migrations: Record<string, string>) => {
    const path = join(dir, name);
    for (const [tag, text] of Object.entries(migrations)) {
      mkdirSync(join(path, tag), { recursive: true });
      writeFileSync(join(path, tag, "migration.sql"), text);
    }
    return path;
  };

  it("names a folder that is not there, and where it looked", async () => {
    const database = Brick.Database("main", { tables: {}, sqlite: ":memory:" });
    const error = await on(
      database,
      Effect.flip(Brick.migrateDatabase(database, "no/such-folder")),
    );
    expect(String(error)).toContain(
      `the migrations folder 'no/such-folder' does not exist`,
    );
    expect(String(error)).toContain(`it is ${process.cwd()} now`);
    expect(String(error)).toContain("`brick build` does not include it");
    const absolute = await on(
      database,
      Effect.flip(Brick.migrateDatabase(database, join(dir, "gone"))),
    );
    expect(String(absolute)).toContain("does not exist");
    expect(String(absolute)).not.toContain("relative to");
  });

  it("applies the migrations that have not run, in order, once", async () => {
    const migrations = folder("migrations", {
      "20260101000000_pages": 'CREATE TABLE "pages" ("id" text PRIMARY KEY);',
      "20260102000000_title": [
        'ALTER TABLE "pages" ADD COLUMN "title" text;',
        'INSERT INTO "pages" ("id", "title") VALUES (\'a\', \'First\');',
      ].join("\n--> statement-breakpoint\n"),
    });
    const database = Brick.Database("main", { tables: {}, sqlite: ":memory:" });
    await on(
      database,
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        yield* Brick.migrateDatabase(database, migrations);
        yield* Brick.migrateDatabase(database, migrations);
        expect(yield* db.all(sql`select * from pages`)).toEqual([
          { id: "a", title: "First" },
        ]);
        const applied = yield* db.all(
          sql`select count(*) as n from __drizzle_migrations`,
        );
        expect(applied[0].n).toBe(2);
      }),
    );
  });

  it("runs every command of a hand-written migration, and none when one fails", async () => {
    const database = Brick.Database("main", { sqlite: ":memory:", tables: {} });
    const good = `
-- several commands; no breakpoint
CREATE TABLE \`a;b\` (\`id\` integer PRIMARY KEY, note text DEFAULT 'x;y');
CREATE TABLE [c;d] (id integer PRIMARY KEY, parent integer REFERENCES \`a;b\`(id) ON DELETE CASCADE);
CREATE TEMP TRIGGER IF NOT EXISTS copy AFTER INSERT ON \`a;b\` BEGIN
  UPDATE \`a;b\` SET note = CASE WHEN new.id = 1 THEN 'one' ELSE 'more' END;
  INSERT INTO [c;d] (parent) VALUES (new.id);
END;
INSERT INTO \`a;b\` (id) VALUES (1);;
/* last; */ INSERT INTO [c;d] (parent) VALUES (1)`;
    // As drizzle-kit rebuilds a table, but in one piece.
    const rebuild = `PRAGMA foreign_keys=OFF;
CREATE TABLE new_a (id integer PRIMARY KEY, note text, extra text);
INSERT INTO new_a (id, note) SELECT id, note FROM \`a;b\`;
DROP TABLE \`a;b\`;
ALTER TABLE new_a RENAME TO \`a;b\`;
PRAGMA foreign_keys=ON;`;
    const result = await on(
      database,
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        yield* Brick.migrateDatabase(
          database,
          folder("pieces", { "20260101000000_init": good }),
        );
        yield* Brick.migrateDatabase(
          database,
          folder("pieces", { "20260102000000_rebuild": rebuild }),
        );
        const failed = yield* Effect.exit(
          Brick.migrateDatabase(
            database,
            folder("pieces", {
              "20260103000000_bad":
                "CREATE TABLE half (id integer);\nthis is not sql;",
            }),
          ),
        );
        return {
          failed: failed._tag,
          a: yield* db.all(sql.raw("select id, note from `a;b`")),
          c: yield* db.all(sql.raw("select parent from [c;d]")),
          half: yield* db.all(
            sql`select name from sqlite_master where name = 'half'`,
          ),
          recorded: (yield* db.all(sql`select name from __drizzle_migrations`))
            .length,
        };
      }),
    );
    expect(result).toEqual({
      failed: "Failure",
      a: [{ id: 1, note: "one" }],
      c: [{ parent: 1 }, { parent: 1 }],
      half: [],
      recorded: 2,
    });
  });

  it("rolls back a migration that turns foreign keys off and leaves a row pointing at nothing, and turns them back on", async () => {
    const tables = {
      "20260101000000_tables": [
        'CREATE TABLE "notes" ("id" text PRIMARY KEY);',
        'CREATE TABLE "comments" ("id" text PRIMARY KEY, "note_id" text REFERENCES "notes"("id") ON DELETE CASCADE);',
        "INSERT INTO \"notes\" VALUES ('n');",
        "INSERT INTO \"comments\" VALUES ('c', 'n');",
      ].join("\n--> statement-breakpoint\n"),
    };
    const orphan = {
      "20260102000000_orphan": [
        "PRAGMA foreign_keys=OFF;",
        'DELETE FROM "notes";',
        "PRAGMA foreign_keys=ON;",
      ].join("\n--> statement-breakpoint\n"),
    };
    const database = Brick.Database("main", { tables: {}, sqlite: ":memory:" });
    await on(
      database,
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        yield* Brick.migrateDatabase(database, folder("orphans", tables));
        const error = yield* Effect.flip(
          Brick.migrateDatabase(database, folder("orphans", orphan)),
        );
        expect(String(error)).toContain(
          "1 row(s) whose foreign key points at no row, such as comments rowid 1 -> notes",
        );
        expect(yield* db.all(sql`select * from notes`)).toEqual([{ id: "n" }]);
        expect(yield* db.all(sql`select * from comments`)).toEqual([
          { id: "c", note_id: "n" },
        ]);
        expect(yield* db.all(sql`PRAGMA foreign_keys`)).toEqual([
          { foreign_keys: 1 },
        ]);
      }),
    );
  });

  it("applies a folder Brick 0.16 wrote, under the names drizzle-kit up gives its migrations", async () => {
    const path = join(dir, "old");
    mkdirSync(join(path, "meta"), { recursive: true });
    writeFileSync(
      join(path, "meta", "_journal.json"),
      JSON.stringify({
        entries: [{ idx: 0, when: 1796659971578, tag: "0000_pages" }],
      }),
    );
    writeFileSync(
      join(path, "0000_pages.sql"),
      'CREATE TABLE "pages" ("id" text PRIMARY KEY);',
    );
    const database = Brick.Database("main", { tables: {}, sqlite: ":memory:" });
    await on(
      database,
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        yield* Brick.migrateDatabase(database, path);
        yield* Brick.migrateDatabase(database, path);
        expect(
          yield* db.all(sql`select name, created_at from __drizzle_migrations`),
        ).toEqual([
          { name: "20261207161251_pages", created_at: 1796659971000 },
        ]);
      }),
    );
  });
});

describe("columnValue", () => {
  const events = pgTable("column_values", {
    at: timestamp("at"),
    big: bigint("big", { mode: "bigint" }),
    name: pgText("name"),
  });

  it("turns an ISO string into a Date and an integer string into a BigInt", () => {
    expect(Brick.columnValue(events.at, "2026-01-02T03:04:05.000Z")).toEqual(
      new Date("2026-01-02T03:04:05.000Z"),
    );
    expect(Brick.columnValue(events.big, "-12")).toBe(-12n);
    expect(Brick.columnValue(events.name, "text")).toBe("text");
    expect(Brick.columnValue(events.name, 5)).toBe(5);
  });

  it("is undefined for a string the column cannot hold", () => {
    expect(Brick.columnValue(events.at, "not a date")).toBeUndefined();
    expect(Brick.columnValue(events.big, "1.5")).toBeUndefined();
  });
});
