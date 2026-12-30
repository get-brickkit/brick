import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineRelations, getTableName, sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgSchema,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import {
  Cause,
  Config,
  Duration,
  Effect,
  Exit,
  ManagedRuntime,
  Redacted,
  Result,
} from "effect";
import * as Brick from "../src";
import {
  cleanupAfterAll,
  messagesOf,
  requireDatabase,
  unique as suffixOf,
  useDatabase,
} from "./postgres";
import { scheduleTable } from "../../schedules/src";

const url = requireDatabase("database.postgres");
const suite = url ? describe : describe.skip;
useDatabase();

/** Runs `use` against a handle's database, and closes the connection after. */
async function using(
  database: Brick.AnyDatabaseHandle,
  use: (db: any) => Effect.Effect<any, any, any>,
): Promise<any> {
  const runtime = ManagedRuntime.make(database.layer);
  try {
    return await runtime.runPromise(
      Effect.flatMap(database.Database, use) as Effect.Effect<any, any, never>,
    );
  } finally {
    await runtime.dispose();
  }
}

suite("Brick.Database on Postgres", () => {
  it("connects, and runs queries as Effects", async () => {
    const database = Brick.Database("main", { postgres: url!, tables: {} });
    const rows = await using(database, (db) =>
      db.execute(sql`select 1 as one`),
    );
    expect(rows.rows).toEqual([{ one: 1 }]);
  });

  it("has the client on the database and none on a transaction, whose queries it joins", async () => {
    const database = Brick.Database("main", { postgres: url!, tables: {} });
    const seen = await using(database, (db) =>
      Brick.runInTransaction(db, (tx) =>
        Effect.gen(function* () {
          const id = sql`select pg_current_xact_id()::text as id`;
          const [client] =
            yield* db.$client`select pg_current_xact_id()::text as id`;
          return {
            onTx: "$client" in tx,
            same: client.id === (yield* tx.execute(id)).rows[0].id,
          };
        }),
      ),
    );
    expect(seen).toEqual({ onTx: false, same: true });
  });

  it("connects with a URL from a Config", async () => {
    const database = Brick.Database("main", {
      postgres: Config.succeed(Redacted.make(url!)),
      tables: {},
    });
    const rows = await using(database, (db) =>
      db.execute(sql`select 1 as one`),
    );
    expect(rows.rows).toEqual([{ one: 1 }]);
  });

  it("takes the pool's size, so no more connections than `max` run at once", async () => {
    const pids = async (max?: number) => {
      const database = Brick.Database("main", {
        postgres: url!,
        tables: {},
        ...(max && { max }),
      });
      const seen = await using(database, (db) =>
        Effect.forEach(
          Array.from({ length: 8 }, (_, index) => index),
          () => db.execute(sql`select pg_sleep(0.1), pg_backend_pid() as pid`),
          { concurrency: "unbounded" },
        ),
      );
      return new Set((seen as any[]).map((result) => result.rows[0].pid)).size;
    };
    expect(await pids(2)).toBeLessThanOrEqual(2);
    expect(await pids()).toBeGreaterThan(2);
  });

  it("takes `prepare: false`, `min` and `idleTimeout`", async () => {
    const database = Brick.Database("main", {
      postgres: url!,
      tables: {},
      prepare: false,
      min: 1,
      max: 2,
      idleTimeout: "5 seconds",
    });
    expect(
      (await using(database, (db) => db.execute(sql`select 2 as two`))).rows,
    ).toEqual([{ two: 2 }]);
  });

  it("sets `applicationName` and `statementTimeout` on every connection", async () => {
    const database = Brick.Database("main", {
      postgres: url!,
      tables: {},
      applicationName: "brick-db-test",
      statementTimeout: "1500 millis",
      connectTimeout: "10 seconds",
      max: 2,
    });
    const seen = await using(database, (db) =>
      Effect.gen(function* () {
        const settings: any = yield* db.execute(
          sql`select current_setting('statement_timeout') as timeout, current_setting('application_name') as app,
            (select application_name from pg_stat_activity where pid = pg_backend_pid()) as activity`,
        );
        const slow = yield* Effect.flip(db.execute(sql`select pg_sleep(5)`));
        return { row: settings.rows[0], slow };
      }),
    );
    expect(seen.row).toEqual({
      timeout: "1500ms",
      app: "brick-db-test",
      activity: "brick-db-test",
    });
    expect(messagesOf(seen.slow)).toContain("statement timeout");
  });

  it("takes an infinite `statementTimeout` as no timeout", async () => {
    for (const statementTimeout of [Duration.infinity, "Infinity"] as const) {
      const database = Brick.Database("main", {
        postgres: url!,
        tables: {},
        statementTimeout,
        max: 1,
      });
      const timeout = await using(database, (db) =>
        Effect.map(
          db.execute(
            sql`select current_setting('statement_timeout') as timeout`,
          ),
          (result: any) => result.rows[0].timeout,
        ),
      );
      expect(timeout).toBe("0");
    }
  });

  it("takes a positive `statementTimeout` below a millisecond as one millisecond, not as none", async () => {
    const database = Brick.Database("main", {
      postgres: url!,
      tables: {},
      statementTimeout: "400 micros",
      max: 1,
    });
    const seen = await using(database, (db) =>
      db
        .execute(sql`select current_setting('statement_timeout') as timeout`)
        .pipe(
          Effect.map((result: any) => result.rows[0].timeout),
          Effect.catch((error) => Effect.succeed(messagesOf(error))),
        ),
    );
    // A 1 ms timeout can cancel the probe itself while a new connection warms
    // up; that cancel proves a timeout is set, since "0" never cancels.
    if (seen !== "1ms") expect(seen).toContain("statement timeout");
  });

  it("replaces a connection older than `maxLifetime`", async () => {
    const database = Brick.Database("main", {
      postgres: url!,
      tables: {},
      max: 1,
      maxLifetime: "1 second",
    });
    const pids = await using(database, (db) =>
      Effect.gen(function* () {
        const pid = () =>
          Effect.map(
            db.execute(sql`select pg_backend_pid() as pid`),
            (result: any) => result.rows[0].pid as number,
          );
        const first = yield* pid();
        yield* Effect.sleep("2500 millis");
        return [first, yield* pid()];
      }),
    );
    expect(pids[1]).not.toBe(pids[0]);
  });

  it("takes `ssl`: `false` connects, and `true` fails with a typed error when the server's certificate cannot be trusted", async () => {
    const plain = Brick.Database("plain", {
      postgres: url!,
      tables: {},
      ssl: false,
    });
    expect(
      (await using(plain, (db) => db.execute(sql`select 3 as three`))).rows,
    ).toEqual([{ three: 3 }]);
    const strict = Brick.Database("strict", {
      postgres: url!,
      tables: {},
      ssl: true,
    });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.flatMap(strict.Database, (db) => db.execute(sql`select 1`)),
      ).pipe(Effect.provide(strict.layer)) as Effect.Effect<unknown>,
    );
    // A typed failure of the query, not a defect: callers can `catchTag` it.
    expect(Exit.isFailure(exit) && Cause.hasFails(exit.cause)).toBe(true);
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(false);
    const error: unknown = Exit.isFailure(exit)
      ? Result.getOrUndefined(Cause.findError(exit.cause))
      : undefined;
    expect((error as { _tag?: string } | undefined)?._tag).toBe(
      "EffectDrizzleQueryError",
    );
  });

  it("opens a database on its own, until the scope closes", async () => {
    const items = pgTable(`opened_${suffixOf()}`, {
      id: text("id").primaryKey(),
    });
    cleanupAfterAll(`drop table if exists "${getTableName(items)}"`);
    const program = Effect.scoped(
      Effect.gen(function* () {
        const db: any = yield* Brick.createPostgresDatabase({
          url: url!,
          tables: { items },
        });
        yield* Brick.syncSchema([items], db);
        yield* db.insert(items).values({ id: "a" });
        return yield* db.query.items.findMany();
      }),
    );
    expect(await Effect.runPromise(program as Effect.Effect<any>)).toEqual([
      { id: "a" },
    ]);
  });
});

suite("syncSchema on Postgres", () => {
  const name = suffixOf();
  const mood = pgEnum(`mood_${name}`, ["calm", "busy"]);
  const authors = pgTable(`authors_${name}`, {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
  });
  const posts = pgTable(`posts_${name}`, {
    id: serial("id").primaryKey(),
    authorId: integer("author_id").references(() => authors.id),
    mood: mood("mood").notNull().default("calm"),
  });
  const outbox = Brick.outboxTable("postgres", { name: `outbox_${name}` });
  const database = Brick.Database("main", {
    postgres: url!,
    tables: { authors, posts, outbox },
    max: 2,
  });
  cleanupAfterAll(
    `drop table if exists "posts_${name}", "authors_${name}", "outbox_${name}"`,
    `drop type if exists "mood_${name}"`,
  );

  it("creates the missing tables, enums and foreign keys, and keeps existing ones", async () => {
    await using(database, (db) =>
      Effect.gen(function* () {
        yield* db.execute(
          sql.raw(
            `create table "authors_${name}" (id serial primary key, name text not null, legacy text)`,
          ),
        );
        yield* db.execute(
          sql.raw(
            `insert into "authors_${name}" (name, legacy) values ('Ada', 'kept')`,
          ),
        );
        yield* Brick.syncSchema(database);
        yield* db.insert(posts).values({ authorId: 1 });
        expect(yield* db.select().from(posts)).toEqual([
          { id: 1, authorId: 1, mood: "calm" },
        ]);
        // The existing table was not altered: its extra column and row remain.
        const {
          rows: [author],
        } = yield* db.execute(sql.raw(`select legacy from "authors_${name}"`));
        expect(author.legacy).toBe("kept");
        // foreign_key_violation
        const refused = yield* Effect.flip(
          db.insert(posts).values({ authorId: 99 }),
        );
        const { reason } = (refused as any).cause.reasons[0].error;
        expect([reason._tag, reason.cause.code]).toEqual([
          "ConstraintError",
          "23503",
        ]);
        expect(yield* db.select().from(outbox)).toEqual([]);
        // Idempotent.
        yield* Brick.syncSchema(database);
      }),
    );
  });

  it("reuses an enum that exists while only missing tables use it", async () => {
    const tone = pgEnum(`tone_${name}`, ["warm", "cold"]);
    const notes = pgTable(`notes_${name}`, {
      id: serial("id").primaryKey(),
      tone: tone("tone").notNull(),
    });
    cleanupAfterAll(
      `drop table if exists "notes_${name}"`,
      `drop type if exists "tone_${name}"`,
    );
    await using(database, (db) =>
      Effect.gen(function* () {
        yield* db.execute(
          sql.raw(`create type "tone_${name}" as enum ('warm', 'cold')`),
        );
        yield* Brick.syncSchema([notes], db);
        yield* Brick.syncSchema([notes], db);
        yield* db.insert(notes).values({ tone: "cold" });
        expect(yield* db.select().from(notes)).toEqual([
          { id: 1, tone: "cold" },
        ]);
      }),
    );
  });

  it("creates a table's own Postgres schema, and reuses one that exists", async () => {
    const namespace = pgSchema(`ns_${name}`);
    const first = namespace.table("first", { id: text("id").primaryKey() });
    const second = namespace.table("second", { id: text("id").primaryKey() });
    const inside = namespace.enum("kind", ["a", "b"]);
    const third = namespace.table("third", {
      id: text("id").primaryKey(),
      kind: inside("kind"),
    });
    cleanupAfterAll(`drop schema if exists "ns_${name}" cascade`);
    await using(database, (db) =>
      Effect.gen(function* () {
        yield* Brick.syncSchema([first], db);
        // The schema exists now, without the second table.
        yield* Brick.syncSchema([second, third], db);
        yield* db.insert(second).values({ id: "x" });
        yield* db.insert(third).values({ id: "y", kind: "b" });
        expect(yield* db.select().from(second)).toEqual([{ id: "x" }]);
        expect(yield* db.select().from(third)).toEqual([
          { id: "y", kind: "b" },
        ]);
      }),
    );
  });

  it("creates the schema of an enum when no table is in it", async () => {
    const kind = pgSchema(`kinds_${name}`).enum("kind", ["a", "b"]);
    const typed = pgTable(`typed_${name}`, { kind: kind("kind") });
    cleanupAfterAll(
      `drop table if exists "typed_${name}"`,
      `drop schema if exists "kinds_${name}" cascade`,
    );
    await using(database, (db) =>
      Effect.gen(function* () {
        yield* Brick.syncSchema([typed], db);
        yield* db.insert(typed).values({ kind: "b" });
        expect(yield* db.select().from(typed)).toEqual([{ kind: "b" }]);
      }),
    );
  });

  it("works for a role that may not create schemas, when they exist", async () => {
    const role = `role_${name}`;
    const namespace = `held_${name}`;
    const own = pgSchema(namespace);
    const kind = own.enum("kind", ["a"]);
    const held = own.table("held", { kind: kind("kind") });
    cleanupAfterAll(
      `drop schema if exists "${namespace}" cascade`,
      `drop role if exists "${role}"`,
    );
    await using(database, (db) =>
      Effect.gen(function* () {
        for (const statement of [
          `create role "${role}" login password 'brick'`,
          `create schema "${namespace}" authorization "${role}"`,
        ])
          yield* db.execute(sql.raw(statement));
      }),
    );
    const at = new URL(url!);
    at.username = role;
    at.password = "brick";
    const limited = Brick.Database(`limited_${name}`, {
      postgres: at.href,
      tables: { held },
    });
    await using(limited, (db) =>
      Effect.gen(function* () {
        yield* Brick.syncSchema([held], db);
        expect(yield* db.select().from(held)).toEqual([]);
      }),
    );
  });

  it("writes defaults, arrays, identity, generated columns, keys, indexes and referential actions", async () => {
    const parents = pgTable(`parents_${name}`, {
      id: text("id").primaryKey(),
    });
    const kids = pgTable(
      `kids_${name}`,
      {
        id: integer("id").generatedAlwaysAsIdentity(),
        seq: bigserial("seq", { mode: "number" }),
        parentId: text("parent_id")
          .notNull()
          .references(() => parents.id, { onDelete: "cascade" }),
        label: text("label").notNull().default("it's"),
        email: text("email").unique(),
        tags: text("tags").array().notNull().default(["a", "b"]),
        none: text("none").array().default([]),
        settings: jsonb("settings").default({ theme: "dark" }),
        at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
        done: boolean("done").default(false),
        upper: text("upper").generatedAlwaysAs(sql`upper(label)`),
        rank: integer("rank").default(sql`40 + 2`),
      },
      (table) => [
        primaryKey({ columns: [table.id, table.seq] }),
        unique(`kids_pair_${name}`).on(table.parentId, table.label),
        index(`kids_label_${name}`).on(table.label),
        uniqueIndex(`kids_open_${name}`)
          .on(table.email)
          .where(sql`${table.done} = false`),
        index(`kids_tags_${name}`).using("gin", table.tags),
      ],
    );
    cleanupAfterAll(`drop table if exists "kids_${name}", "parents_${name}"`);
    await using(database, (db) =>
      Effect.gen(function* () {
        yield* Brick.syncSchema([kids, parents], db);
        yield* db.insert(parents).values({ id: "p" });
        yield* db.insert(kids).values({ parentId: "p", email: "a@x" });
        const [row] = yield* db.select().from(kids);
        expect(row).toMatchObject({
          id: 1,
          parentId: "p",
          label: "it's",
          tags: ["a", "b"],
          none: [],
          settings: { theme: "dark" },
          done: false,
          upper: "IT'S",
          rank: 42,
        });
        expect(row.at).toBeInstanceOf(Date);
        // unique column, composite unique, and the partial unique index
        expect(
          yield* Effect.result(
            db.insert(kids).values({ parentId: "p", email: "a@x", label: "z" }),
          ),
        ).toMatchObject({ _tag: "Failure" });
        expect(
          yield* Effect.result(db.insert(kids).values({ parentId: "p" })),
        ).toMatchObject({ _tag: "Failure" });
        // ON DELETE CASCADE
        yield* db.execute(sql.raw(`delete from "parents_${name}"`));
        expect(yield* db.select().from(kids)).toEqual([]);
        const indexes = yield* db.execute(
          sql.raw(
            `select indexname from pg_indexes where tablename = 'kids_${name}' order by indexname`,
          ),
        );
        expect(indexes.rows.map((row: any) => row.indexname)).toEqual(
          expect.arrayContaining([
            `kids_label_${name}`,
            `kids_open_${name}`,
            `kids_tags_${name}`,
          ]),
        );
      }),
    );
  });

  it("makes every framework table, so a migrating app and its tests start the same way", async () => {
    const log = Brick.auditTable("postgres", { name: `audit_${name}` });
    const schedules = scheduleTable("postgres", {
      name: `schedules_${name}`,
    });
    cleanupAfterAll(
      `drop table if exists "audit_${name}", "schedules_${name}"`,
    );
    const framework = Brick.Database("framework", {
      postgres: url!,
      tables: { log, schedules },
    });
    await using(framework, (db) =>
      Effect.gen(function* () {
        yield* Brick.syncSchema(framework);
        expect(yield* db.select().from(log)).toEqual([]);
        expect(yield* db.select().from(schedules)).toEqual([]);
      }),
    );
  });

  it("makes nothing for a failed statement: the tables are created together or not at all", async () => {
    const good = pgTable(`atomic_good_${name}`, {
      id: text("id").primaryKey(),
    });
    const bad = pgTable(`atomic_bad_${name}`, {
      id: text("id").primaryKey(),
      other: text("other").references((): any => missing.id),
    });
    const missing = pgTable(`atomic_missing_${name}`, {
      id: text("id").primaryKey(),
    });
    cleanupAfterAll(
      `drop table if exists "atomic_good_${name}", "atomic_bad_${name}"`,
    );
    await using(database, (db) =>
      Effect.gen(function* () {
        // The foreign key's table does not exist, so the last statement fails.
        const failed = yield* Effect.result(Brick.syncSchema([good, bad], db));
        expect(failed._tag).toBe("Failure");
        const found = yield* db.execute(
          sql.raw(
            `select table_name from information_schema.tables where table_name like 'atomic_%_${name}'`,
          ),
        );
        expect(found.rows).toEqual([]);
      }),
    );
  });
});

suite("migrateDatabase on Postgres", () => {
  /** Writes one migration per entry into a folder, and runs `use` on a database that migrates it. */
  async function migrating(
    name: string,
    files: Record<string, string>,
    use: (
      db: any,
      migrate: () => Effect.Effect<void, unknown, any>,
    ) => Effect.Effect<any, any, any>,
    options: { statementTimeout?: Duration.Input; max?: number } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "brick-migrations-"));
    try {
      for (const [tag, text] of Object.entries(files)) {
        mkdirSync(join(dir, tag), { recursive: true });
        writeFileSync(join(dir, tag, "migration.sql"), text);
      }
      cleanupAfterAll(
        `drop table if exists "${name}", "${name}_b" cascade`,
        `drop function if exists "${name}_f"()`,
        `delete from drizzle."__drizzle_migrations" where name like '%${name}'`,
      );
      const database = Brick.Database("main", {
        postgres: url!,
        tables: {},
        ...options,
      });
      return await using(database, (db) =>
        use(db, () => Brick.migrateDatabase(database, dir)),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("applies the migrations that have not run, in order, once", async () => {
    const name = `pages_${suffixOf()}`;
    const rows = await migrating(
      name,
      {
        [`20260101000000_create_${name}`]: `CREATE TABLE "${name}" ("id" text PRIMARY KEY);`,
        [`20260102000000_title_${name}`]: `ALTER TABLE "${name}" ADD COLUMN "title" text;\n--> statement-breakpoint\nINSERT INTO "${name}" ("id", "title") VALUES ('a', 'First');`,
      },
      (db, migrate) =>
        Effect.gen(function* () {
          yield* migrate();
          yield* migrate();
          return (yield* db.execute(sql.raw(`select * from "${name}"`))).rows;
        }),
    );
    expect(rows).toEqual([{ id: "a", title: "First" }]);
  });

  it("runs a hand-written migration of several statements, and records the file's hash", async () => {
    const name = `multi_${suffixOf()}`;
    const text = `-- a baseline
CREATE TABLE "${name}" ("id" text PRIMARY KEY, "note" text DEFAULT 'a;b');
CREATE TABLE "${name}_b" ("id" text PRIMARY KEY);
CREATE FUNCTION "${name}_f"() RETURNS int LANGUAGE plpgsql AS $$ BEGIN PERFORM 1; RETURN 7; END $$;
INSERT INTO "${name}" ("id") VALUES ('x');
`;
    await migrating(name, { [`20260101000000_${name}`]: text }, (db, migrate) =>
      Effect.gen(function* () {
        yield* migrate();
        const seen = yield* db.execute(
          sql.raw(
            `select (select count(*) from "${name}_b")::int as b, (select "note" from "${name}") as note, "${name}_f"() as f,
                (select hash from drizzle."__drizzle_migrations" where name like '%${name}') as hash`,
          ),
        );
        expect(seen.rows[0]).toEqual({
          b: 0,
          note: "a;b",
          f: 7,
          hash: createHash("sha256").update(text).digest("hex"),
        });
      }),
    );
  });

  it("keeps a migration atomic, and runs a statement that holds the wrapper's own words", async () => {
    const name = `atomic_${suffixOf()}`;
    const failed = await migrating(
      name,
      {
        [`20260101000000_${name}`]: `CREATE TABLE "${name}" ("id" text);
INSERT INTO "${name}" VALUES ('$brick_migration$');
INSERT INTO "${name}_missing" VALUES ('x');`,
      },
      (db, migrate) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(migrate());
          const table = yield* db.execute(
            sql.raw(`select to_regclass('"${name}"') as t`),
          );
          return { failed: Exit.isFailure(exit), table: table.rows[0].t };
        }),
    );
    expect(failed).toEqual({ failed: true, table: null });
    const text = `CREATE TABLE "${name}" ("id" text);
INSERT INTO "${name}" VALUES ('$brick_migration$ and $brick_migration_do$');`;
    const rows = await migrating(
      name,
      { [`20260101000000_${name}`]: text },
      (db, migrate) =>
        Effect.gen(function* () {
          yield* migrate();
          return (yield* db.execute(sql.raw(`select * from "${name}"`))).rows;
        }),
    );
    expect(rows).toEqual([
      { id: "$brick_migration$ and $brick_migration_do$" },
    ]);
  });

  it("runs a single statement whose only `;` ends it, or sits in a comment, as it is written", async () => {
    // `EXECUTE` cannot run SELECT ... INTO, so none of these may be wrapped.
    for (const text of [
      (name: string) => `select 'one'::text as v into "${name}"; -- copy;`,
      (name: string) =>
        `select 'one'::text as v into "${name}" /* a; b */;\n-- done`,
      (name: string) =>
        `select replace($é$one;x$é$, ';x', '') as v into "${name}";`,
    ]) {
      const name = `into_${suffixOf()}`;
      const rows = await migrating(
        name,
        { [`20260101000000_${name}`]: text(name) },
        (db, migrate) =>
          Effect.gen(function* () {
            yield* migrate();
            return (yield* db.execute(sql.raw(`select * from "${name}"`))).rows;
          }),
      );
      expect(rows).toEqual([{ v: "one" }]);
    }
  });

  it("reads a `$` inside a name as part of the name, not as a dollar quote", async () => {
    for (const end of ["", "é"]) {
      const name = `dollar_${suffixOf()}`;
      const rows = await migrating(
        name,
        {
          [`20260101000000_${name}`]: `create table ${name}${end}$x$(v text); create table "${name}"(v text); insert into "${name}" select 'b$x$';`,
        },
        (db, migrate) =>
          Effect.gen(function* () {
            yield* migrate();
            const rows = (yield* db.execute(sql.raw(`select * from "${name}"`)))
              .rows;
            yield* db.execute(sql.raw(`drop table "${name}${end}$x$"`));
            return rows;
          }),
      );
      expect(rows).toEqual([{ v: "b$x$" }]);
    }
  });

  it("fails a file of several statements that holds SELECT ... INTO with a message that names CREATE TABLE ... AS, and runs it split at a breakpoint", async () => {
    const name = `into_${suffixOf()}`;
    const failed = await migrating(
      name,
      {
        [`20260101000000_${name}`]: `create table "${name}_b"(v text); insert into "${name}_b" values ('si'); select v into "${name}" from "${name}_b";`,
      },
      (db, migrate) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(migrate());
          const table = yield* db.execute(
            sql.raw(`select to_regclass('"${name}_b"') as t`),
          );
          return { message: messagesOf(error), table: table.rows[0].t };
        }),
    );
    expect(failed.message).toContain("CREATE TABLE ... AS");
    expect(failed.message).toContain("statement-breakpoint");
    expect(failed.table).toBeNull();
    const rows = await migrating(
      name,
      {
        [`20260101000000_${name}`]: `create table "${name}_b"(v text); insert into "${name}_b" values ('si');\n--> statement-breakpoint\nselect v into "${name}" from "${name}_b";`,
      },
      (db, migrate) =>
        Effect.gen(function* () {
          yield* migrate();
          return (yield* db.execute(sql.raw(`select * from "${name}"`))).rows;
        }),
    );
    expect(rows).toEqual([{ v: "si" }]);
  });

  it("migrates without the app's `statementTimeout`, and keeps it for the app after", async () => {
    const name = `slow_${suffixOf()}`;
    const timeout = await migrating(
      name,
      {
        [`20260101000000_${name}`]: `select pg_sleep(2);\ncreate table "${name}"(id text);`,
      },
      (db, migrate) =>
        Effect.gen(function* () {
          yield* migrate();
          const seen = yield* db.execute(
            sql`select current_setting('statement_timeout') as timeout`,
          );
          return seen.rows[0].timeout;
        }),
      { statementTimeout: "1 second", max: 1 },
    );
    expect(timeout).toBe("1s");
  });
});

suite("timestamps and raw results on Postgres", () => {
  const name = `stamps_${suffixOf()}`;
  const stamps = pgTable(name, {
    id: serial("id").primaryKey(),
    at: Brick.timestamptzText("at", { precision: 6 }),
    drizzleAt: timestamp("drizzle_at", { mode: "string", withTimezone: true }),
  });
  cleanupAfterAll(`drop table if exists "${name}"`);
  const database = Brick.Database("main", {
    postgres: url!,
    tables: { stamps },
  });

  it("reads `timestamptzText` as text in UTC, and writes the offset and digits it is given", async () => {
    await using(database, (db) =>
      Effect.gen(function* () {
        yield* Brick.syncSchema(database);
        const column = yield* db.execute(
          sql.raw(
            `select format_type(atttypid, atttypmod) as type from pg_attribute where attrelid = '"${name}"'::regclass and attname = 'at'`,
          ),
        );
        expect(column.rows[0].type).toBe("timestamp(6) with time zone");
        const [inserted] = yield* db
          .insert(stamps)
          .values({ at: "2026-12-01 15:41:12.123456+05:30" })
          .returning();
        expect(inserted.at).toBe("2026-12-01 10:11:12.123+00");
        yield* db.insert(stamps).values({ at: null });
        yield* db.insert(stamps).values({ at: "2026-12-01 10:11:13+00" });
        const read = yield* db
          .select({ at: stamps.at })
          .from(stamps)
          .where(sql`${stamps.at} > '2026-12-01 10:11:12.5+00'`);
        expect(read).toEqual([{ at: "2026-12-01 10:11:13+00" }]);
        const all = yield* db
          .select({ at: stamps.at })
          .from(stamps)
          .orderBy(stamps.id);
        expect(all.map((row: any) => row.at)).toEqual([
          "2026-12-01 10:11:12.123+00",
          null,
          "2026-12-01 10:11:13+00",
        ]);
        // The server kept every digit.
        const stored = yield* db.execute(
          sql.raw(
            `select extract(microseconds from "at") as micros from "${name}" where id = ${inserted.id}`,
          ),
        );
        expect(stored.rows[0].micros).toBe("12123456");
      }),
    );
  });

  it("reads `timestamptzText` through a relational query's JSON the same as a direct read", async () => {
    // `Brick.Database` carries no relations, so this opens drizzle's driver with them.
    const owners = pgTable(`${name}_owners`, { id: serial("id").primaryKey() });
    const events = pgTable(`${name}_events`, {
      id: serial("id").primaryKey(),
      ownerId: integer("owner_id").notNull(),
      at: Brick.timestamptzText("at", { precision: 6 }),
    });
    cleanupAfterAll(`drop table if exists "${name}_events"`);
    cleanupAfterAll(`drop table if exists "${name}_owners"`);
    const relations = defineRelations({ owners, events }, (r) => ({
      owners: {
        events: r.many.events({ from: r.owners.id, to: r.events.ownerId }),
      },
    }));
    const [client, drizzle] = await Promise.all([
      import("@effect/sql-pg/PgClient"),
      import("drizzle-orm/effect-postgres"),
    ]);
    const runtime = ManagedRuntime.make(
      client.layer({ url: Redacted.make(url!) }),
    );
    try {
      const { direct, nested } = await runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* drizzle.makeWithDefaults({ relations });
          yield* db.execute(
            sql.raw(`create table "${name}_owners" (id serial primary key)`),
          );
          yield* db.execute(
            sql.raw(
              `create table "${name}_events" (id serial primary key, owner_id integer not null, at timestamp(6) with time zone)`,
            ),
          );
          yield* db.insert(owners).values({});
          yield* db.insert(events).values([
            { ownerId: 1, at: "2026-12-01 15:41:12.123456+05:30" },
            { ownerId: 1, at: "2026-12-01 10:11:13+00" },
            { ownerId: 1, at: "2026-12-01 10:11:14.999999+00" },
            { ownerId: 1, at: null },
            // JSON writes these in the session's zone, which may have an offset in seconds, and in forms `Date` cannot parse.
            { ownerId: 1, at: "0044-03-15 12:00:00+00 BC" },
            { ownerId: 1, at: "12345-01-01 00:00:00.5+00" },
            // The driver drops microseconds toward 2000-01-01, so before it they round up.
            { ownerId: 1, at: "1999-12-31 23:59:59.9995+00" },
            { ownerId: 1, at: "1969-06-01 00:00:00.0005+00" },
            { ownerId: 1, at: "1999-06-01 00:00:00.123456+00" },
          ]);
          const direct = yield* db
            .select({ at: events.at })
            .from(events)
            .orderBy(events.id);
          const nested = yield* db.query.owners.findFirst({
            with: { events: { orderBy: { id: "asc" } } },
          });
          return { direct, nested };
        }) as Effect.Effect<any, any, any>,
      );
      expect(direct.map((row: any) => row.at).slice(0, 4)).toEqual([
        "2026-12-01 10:11:12.123+00",
        "2026-12-01 10:11:13+00",
        "2026-12-01 10:11:14.999+00",
        null,
      ]);
      expect(nested.events.map((row: any) => row.at)).toEqual(
        direct.map((row: any) => row.at),
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("fails to read an `infinity` timestamp, with a message that says so, rather than returning garbage", async () => {
    const exit = await using(database, (db) =>
      Effect.exit(
        Effect.gen(function* () {
          yield* db.execute(
            sql.raw(`insert into "${name}" (at) values ('infinity')`),
          );
          return yield* db
            .select({ at: stamps.at })
            .from(stamps)
            .where(sql`${stamps.at} = 'infinity'`);
        }),
      ),
    );
    await using(database, (db) =>
      db.execute(sql.raw(`delete from "${name}" where at = 'infinity'`)),
    );
    expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain(
      "timestamptzText cannot read infinity or -infinity",
    );
  });

  it("dies on a `timestamptz` in `string` mode, which `timestamptzText` replaces", async () => {
    const exit = await using(database, (db) =>
      Effect.exit(
        Effect.gen(function* () {
          yield* db.execute(
            sql.raw(
              `insert into "${name}" (drizzle_at) values ('2026-12-01 10:11:12+00')`,
            ),
          );
          return yield* db
            .select({ at: stamps.drizzleAt })
            .from(stamps)
            .where(sql`${stamps.drizzleAt} is not null`);
        }),
      ),
    );
    // A defect, not a failure: `catchTag` cannot reach it.
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    expect(Exit.isFailure(exit) && Cause.hasFails(exit.cause)).toBe(false);
    expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain(
      'Column type "timestamp with time zone" is not supported with the @effect/sql-pg driver',
    );
  });

  it("returns a result object from `execute`, and `Date`s and `bigint`s where postgres-js gives text", async () => {
    const result = await using(database, (db) =>
      db.execute(
        sql.raw(
          `select count(*) as c, count(*)::int as ci, sum(id) as s, avg(id) as av, now() as n, '2026-12-01 10:11:12.123456'::timestamp as ts, '2026-12-01'::date as d from "${name}"`,
        ),
      ),
    );
    expect(Array.isArray(result)).toBe(false);
    expect(Object.keys(result)).toEqual([
      "command",
      "rowCount",
      "oid",
      "rows",
      "fields",
    ]);
    const [row] = result.rows;
    expect(typeof row.c).toBe("bigint");
    expect(typeof row.s).toBe("bigint");
    expect(typeof row.ci).toBe("number");
    expect(typeof row.av).toBe("string");
    expect(row.n).toBeInstanceOf(Date);
    expect(row.ts).toEqual(new Date("2026-12-01T10:11:12.123Z"));
    expect(row.d).toBe("2026-12-01");
  });
});

suite("ensureResourceIndexes on Postgres", () => {
  it("creates the B-tree and trigram indexes, and runs again without harm", async () => {
    const name = `pages_${suffixOf()}`;
    const pages = pgTable(name, {
      id: text("id").primaryKey(),
      title: text("title"),
      createdAt: timestamp("created_at"),
    });
    cleanupAfterAll(`drop table if exists "${name}"`);
    const database = Brick.Database("main", {
      postgres: url!,
      tables: { pages },
    });
    await using(database, (db) =>
      Effect.gen(function* () {
        yield* Brick.syncSchema([pages], db);
        const opts = { sortFields: ["createdAt"], searchFields: ["title"] };
        yield* Brick.ensureResourceIndexes(db, pages, opts);
        yield* Brick.ensureResourceIndexes(db, pages, opts);
        const found = yield* db.execute(
          sql.raw(
            `select indexname from pg_indexes where tablename = '${name}' order by indexname`,
          ),
        );
        expect(found.rows.map((row: any) => row.indexname)).toEqual([
          `idx_${name}_created_at`,
          `idx_${name}_title_trgm`,
          `${name}_pkey`,
        ]);
      }),
    );
  });

  it("indexes a table in its own schema, not one of its name in public", async () => {
    const name = `pages_${suffixOf()}`;
    const pages = pgSchema(`own_${name}`).table(name, {
      id: text("id").primaryKey(),
      title: text("title"),
      createdAt: timestamp("created_at"),
    });
    cleanupAfterAll(
      `drop table if exists "${name}"`,
      `drop schema if exists "own_${name}" cascade`,
    );
    const database = Brick.Database("main", {
      postgres: url!,
      tables: { pages },
    });
    await using(database, (db) =>
      Effect.gen(function* () {
        yield* Brick.syncSchema([pages], db);
        yield* db.execute(
          sql.raw(`create table "${name}" (title text, created_at timestamp)`),
        );
        yield* Brick.ensureResourceIndexes(db, pages, {
          sortFields: ["createdAt"],
          searchFields: ["title"],
        });
        const found = yield* db.execute(
          sql.raw(
            `select schemaname, indexname from pg_indexes where tablename = '${name}' order by indexname`,
          ),
        );
        expect(found.rows).toEqual(
          [
            `idx_${name}_created_at`,
            `idx_${name}_title_trgm`,
            `${name}_pkey`,
          ].map((indexname) => ({ schemaname: `own_${name}`, indexname })),
        );
      }),
    );
  });
});
