import { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { cp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { SQL } from "bun";
import {
  brick as createApp,
  defineDatabase,
  defineService,
  resetGlobalRegistry,
} from "@brickkit/core";
import { getTableName } from "../../core/node_modules/drizzle-orm";
import {
  pgSchema,
  text as pgText,
} from "../../core/node_modules/drizzle-orm/pg-core";
import {
  sqliteTable,
  text,
} from "../../core/node_modules/drizzle-orm/sqlite-core";
import { appDatabases, runDbCommand, type DbCommandOptions } from "../src/db";
import app, { dbApp } from "./fixtures/db-app";
import { runCli, runsIf, tempProject } from "./helpers";

// Other test files leave services in the shared registry; names here repeat.
beforeEach(resetGlobalRegistry);

const entry = join(import.meta.dir, "fixtures/db-app.ts");
const roots: string[] = [];
afterAll(() =>
  Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))),
);

async function tempRoot() {
  const root = await tempProject("db-test");
  roots.push(root);
  return root;
}

async function brick(
  args: string[],
  env: Record<string, string | undefined>,
  file = entry,
) {
  const { code, stdout, stderr } = await runCli(["db", ...args, file], {
    env: { BRICK_DB_V2: undefined, ...env },
  });
  return { code, out: stdout + stderr };
}

/**
 * `brick db <command>` on the fixture, in this process. Each `brick` call starts
 * a Bun process that loads effect, core and drizzle-kit, ~370 ms of CPU, so the
 * tests spawn the CLI only where they check the command line itself.
 */
async function runDb(
  command: "generate" | "migrate" | "push",
  env: Record<string, string | undefined>,
  options: Partial<DbCommandOptions> = {},
) {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation(
    (...args) => void lines.push(args.join(" ")),
  );
  try {
    await runDbCommand(command, dbApp(env), { out: "", ...options });
    return { code: 0, out: lines.join("\n") };
  } catch (error) {
    return { code: 1, out: [...lines, String(error)].join("\n") };
  } finally {
    log.mockRestore();
  }
}

/** The SQL of a folder's migration at `index`, in the order of their names. */
const migrationSql = async (folder: string, index: number) =>
  readFile(
    join(folder, (await readdir(folder)).sort()[index]!, "migration.sql"),
    "utf8",
  );

/** What generate prints when it writes a migration called `name` to `folder`. */
const wrote = (folder: string, name = "migration") =>
  new RegExp(
    `wrote ${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\d{14}_${name}/migration\\.sql`,
  );

/** Start the fixture app with `migrateDatabase(folder)` in its layer, as an app that migrates at startup does, and stop it. */
async function start(env: Record<string, string | undefined>, folder: string) {
  const app = dbApp({ ...env, BRICK_DB_MIGRATIONS: folder });
  try {
    await app.start();
  } finally {
    await app.stop();
  }
}

/**
 * Apply a 0.16 migrations folder as Brick 0.16 did: run each journal entry's
 * SQL, and record it in a `__drizzle_migrations` table of `hash` and
 * `created_at` (the entry's `when`), with no `name` column.
 */
async function migrateAs016(
  exec: (statement: string) => Promise<unknown>,
  folder: string,
  table: string,
) {
  const journal = JSON.parse(
    await readFile(join(folder, "meta", "_journal.json"), "utf8"),
  );
  await exec(
    `CREATE TABLE ${table} (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
  );
  for (const { tag, when } of journal.entries) {
    const text = await readFile(join(folder, `${tag}.sql`), "utf8");
    for (const statement of text.split("--> statement-breakpoint"))
      await exec(statement);
    const hash = createHash("sha256").update(text).digest("hex");
    await exec(
      `INSERT INTO ${table} (hash, created_at) VALUES ('${hash}', ${when})`,
    );
  }
}

describe("brick db: table discovery", () => {
  it("finds declared, resource, plugin and outbox tables per database", () => {
    const [found, ...rest] = appDatabases(app);
    expect(rest).toEqual([]);
    expect(found.name).toBe("notes");
    expect(found.tables.map((table) => getTableName(table)).sort()).toEqual([
      "brick_outbox",
      "notes",
      "tag_audit_log",
      "tags",
    ]);
  });

  it("refuses two databases with one name, which would share a migrations folder", () => {
    const service = (name: string) =>
      defineService(name, {
        database: defineDatabase({
          name: "main",
          sqlite: ":memory:",
          tables: { t: sqliteTable(name, { id: text("id").primaryKey() }) },
        }),
      });
    expect(() =>
      appDatabases(
        createApp({
          services: [service("a"), service("b")],
          requestLogging: false,
        }),
      ),
    ).toThrow('two databases are named "main"');
  });

  it("ignores a database without tables when it checks names", () => {
    const empty = defineService("empty", {
      database: defineDatabase({
        name: "main",
        sqlite: ":memory:",
        tables: {},
      }),
    });
    const full = defineService("full", {
      database: defineDatabase({
        name: "main",
        sqlite: ":memory:",
        tables: { t: sqliteTable("t", { id: text("id").primaryKey() }) },
      }),
    });
    const found = appDatabases(
      createApp({ services: [empty, full], requestLogging: false }),
    );
    expect(found.map((entry) => entry.name)).toEqual(["main"]);
  });

  it("refuses an unnamed database that several services share, whose folder would follow service order", () => {
    const database = defineDatabase({
      sqlite: ":memory:",
      tables: { t: sqliteTable("t", { id: text("id").primaryKey() }) },
    });
    const services = [
      defineService("one", { database }),
      defineService("two", { database }),
    ];
    expect(() =>
      appDatabases(createApp({ services, requestLogging: false })),
    ).toThrow("defineDatabase({ name })");
  });

  it("keeps same-named tables in different Postgres schemas apart", () => {
    const a = pgSchema("ns_a").table("items", {
      id: pgText("id").primaryKey(),
    });
    const b = pgSchema("ns_b").table("items", {
      id: pgText("id").primaryKey(),
    });
    const service = defineService("namespaced", {
      database: defineDatabase({
        postgres: "postgres://localhost/unused",
        tables: { a, b },
      }),
    });
    const [found] = appDatabases(
      createApp({ services: [service], requestLogging: false }),
    );
    expect(found.tables).toEqual([a, b]);
  });

  it("lists the db commands in help", async () => {
    const help = (await runCli(["db", "--help"])).stdout;
    for (const command of ["generate", "migrate", "push"])
      expect(help).toContain(command);
  });
});

describe("brick db on SQLite", () => {
  it("generates, migrates, and generates only the change next time", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const notes = join(out, "notes");
    const env = { BRICK_DB_FILE: join(root, "app.db") };
    expect((await runDb("generate", env, { out })).code).toBe(0);
    const first = await migrationSql(notes, 0);
    for (const table of ["notes", "tags", "tag_audit_log", "brick_outbox"])
      expect(first).toContain(`CREATE TABLE \`${table}\``);
    // Through the CLI: migrate's exit code, and generate's --name and output.
    expect((await brick(["migrate", "--out", out], env)).code).toBe(0);

    const v2 = { ...env, BRICK_DB_V2: "1" };
    const second = await brick(
      ["generate", "--out", out, "--name", "add_title"],
      v2,
    );
    expect(second.out).toMatch(wrote(notes, "add_title"));
    expect(await migrationSql(notes, 1)).toBe(
      "ALTER TABLE `notes` ADD `title` text;",
    );
    expect((await runDb("migrate", v2, { out })).code).toBe(0);
    expect((await runDb("generate", v2, { out })).out).toContain(
      "no schema changes",
    );
    // drizzle-kit 1.0's layout: a folder per migration, in the order they were made.
    const folders = (await readdir(notes)).sort();
    expect(folders).toEqual([
      expect.stringMatching(/^\d{14}_migration$/),
      expect.stringMatching(/^\d{14}_add_title$/),
    ]);
    for (const folder of folders)
      expect((await readdir(join(notes, folder))).sort()).toEqual([
        "migration.sql",
        "snapshot.json",
      ]);
    const db = new Database(env.BRICK_DB_FILE);
    db.run("INSERT INTO notes (id, body, title) VALUES ('1', 'b', 't')");
    db.close();
  });

  it("writes migrations that the app applies when it starts, sharing their record with migrate", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const notes = join(out, "notes");
    const env = { BRICK_DB_FILE: join(root, "app.db") };
    expect((await runDb("generate", env, { out })).code).toBe(0);
    expect((await runDb("migrate", env, { out })).code).toBe(0);
    const v2 = { ...env, BRICK_DB_V2: "1" };
    expect((await runDb("generate", v2, { out, name: "add_title" })).code).toBe(
      0,
    );
    // The first migration is recorded: running its CREATE TABLE again would fail.
    await start(v2, notes);
    await start(v2, notes);
    const db = new Database(env.BRICK_DB_FILE);
    db.run("INSERT INTO notes (id, body, title) VALUES ('1', 'b', 't')");
    expect(
      db.query("SELECT name FROM __drizzle_migrations ORDER BY id").all(),
    ).toEqual([
      { name: expect.stringMatching(/^\d{14}_migration$/) },
      { name: expect.stringMatching(/^\d{14}_add_title$/) },
    ]);
    db.close();
  });

  it("keeps a database's migrations folder when the app gains a second database", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const env = { BRICK_DB_FILE: join(root, "app.db") };
    expect((await runDb("generate", env, { out })).out).toMatch(
      wrote(join(out, "notes")),
    );
    const both = await runDb(
      "generate",
      {
        ...env,
        BRICK_DB_BILLING: join(root, "billing.db"),
      },
      { out },
    );
    expect(both.out).toContain("notes (sqlite): no schema changes");
    expect(both.out).toMatch(wrote(join(out, "billing")));
  });

  it("names the folder from defineDatabase({ name }), else after the first service", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const file = join(root, "app.db");
    const main = { BRICK_DB_FILE: file, BRICK_DB_NAME: "main" };
    const named = await runDb("generate", main, { out });
    expect(named.out).toMatch(wrote(join(out, "main")));
    expect((await runDb("migrate", main, { out })).out).toContain("applied");
    const unnamed = await runDb(
      "generate",
      {
        BRICK_DB_FILE: file,
      },
      { out: join(root, "other") },
    );
    expect(unnamed.out).toMatch(wrote(join(root, "other", "notes")));
  });

  it("checks every database's migrations before it migrates any", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const file = join(root, "app.db");
    expect(
      (await runDb("generate", { BRICK_DB_FILE: file }, { out })).code,
    ).toBe(0);
    const result = await runDb(
      "migrate",
      {
        BRICK_DB_FILE: file,
        BRICK_DB_BILLING: join(root, "billing.db"),
      },
      { out },
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain(join(out, "billing"));
    const db = new Database(file);
    expect(
      db.query("SELECT name FROM sqlite_master WHERE name = 'notes'").all(),
    ).toEqual([]);
    db.close();
  });

  it("refuses to migrate without migrations", async () => {
    const root = await tempRoot();
    const result = await brick(["migrate", "--out", join(root, "none")], {
      BRICK_DB_FILE: join(root, "app.db"),
    });
    expect(result.code).toBe(1);
    expect(result.out).toContain("run `brick db generate` first");
  });

  it("pushes changes, leaves unknown tables alone, and needs --force to drop data", async () => {
    const root = await tempRoot();
    const file = join(root, "app.db");
    const db = new Database(file);
    db.run("CREATE TABLE other (id INTEGER PRIMARY KEY)");
    db.run("INSERT INTO other VALUES (1)");
    db.run("CREATE VIRTUAL TABLE notes_fts USING fts5(body)");
    const env = { BRICK_DB_FILE: file };
    // push writes no files, so it takes no --out.
    expect((await brick(["push", "--out", root], env)).out).toContain(
      "unknown option '--out'",
    );
    expect((await runDb("push", env)).out).toContain("applied");
    expect((await runDb("push", { ...env, BRICK_DB_V2: "1" })).code).toBe(0);
    db.run("INSERT INTO notes VALUES ('1', 'b', 't')");
    // Back to v1 drops the title column.
    const refused = await runDb("push", env);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("--force");
    expect((await brick(["push", "--force"], env)).code).toBe(0);
    expect(db.query("SELECT * FROM notes").all()).toEqual([
      { id: "1", body: "b" },
    ]);
    expect(db.query("SELECT * FROM other").all()).toEqual([{ id: 1 }]);
    db.query("SELECT * FROM notes_fts").all();
    db.close();
  });
});

// fixtures/db-0.16 holds what Brick 0.16 (drizzle-kit 0.31) generated for the v1 fixture.
describe("brick db on a migrations folder Brick 0.16 wrote", () => {
  const copy = async (engine: string) => {
    const out = join(await tempRoot(), "drizzle");
    await cp(join(import.meta.dir, "fixtures/db-0.16", engine), out, {
      recursive: true,
    });
    return out;
  };

  it("migrates it, pushes nothing, and generates only the change on SQLite", async () => {
    const out = await copy("sqlite");
    const env = { BRICK_DB_FILE: join(out, "..", "app.db") };
    expect((await runDb("migrate", env, { out })).code).toBe(0);
    // 0.16 made `.unique()` a unique index; nothing may rebuild the table for it.
    expect((await runDb("push", env)).out).toContain("no schema changes");
    const v2 = { ...env, BRICK_DB_V2: "1" };
    expect((await runDb("generate", v2, { out })).code).toBe(0);
    expect(await migrationSql(join(out, "notes"), 1)).toBe(
      "ALTER TABLE `notes` ADD `title` text;",
    );
    expect((await runDb("migrate", v2, { out })).code).toBe(0);
  });

  it("keeps the record of a database 0.16 migrated, at startup and after generate moves the folder, on SQLite", async () => {
    const out = await copy("sqlite");
    const notes = join(out, "notes");
    const env = { BRICK_DB_FILE: join(out, "..", "app.db") };
    const db = new Database(env.BRICK_DB_FILE);
    await migrateAs016(
      async (statement) => db.run(statement),
      notes,
      "__drizzle_migrations",
    );
    // The app runs nothing again from the folder as 0.16 left it.
    await start(env, notes);
    const v2 = { ...env, BRICK_DB_V2: "1" };
    expect((await runDb("generate", v2, { out })).out).toContain("moved");
    // drizzle-kit up's names: the journal's `when` (2026-12-07T16:12:51Z here) and the tag's name.
    expect((await readdir(notes)).sort()).toEqual([
      "20261207161251_migration",
      expect.stringMatching(/^\d{14}_migration$/),
    ]);
    expect(await migrationSql(notes, 1)).toBe(
      "ALTER TABLE `notes` ADD `title` text;",
    );
    await start(v2, notes);
    db.run("INSERT INTO notes (id, body, title) VALUES ('1', 'b', 't')");
    expect(
      db.query("SELECT count(*) AS n FROM __drizzle_migrations").get(),
    ).toEqual({ n: 2 });
    db.close();
  });

  it("generates only the change on Postgres", async () => {
    const out = await copy("postgres");
    // generate reads no database.
    const env = {
      BRICK_DB_URL: "postgres://localhost/unused",
      BRICK_DB_V2: "1",
    };
    expect((await runDb("generate", env, { out })).code).toBe(0);
    expect(await migrationSql(join(out, "notes"), 1)).toBe(
      'ALTER TABLE "notes" ADD COLUMN "title" text;',
    );
  });
});

const url = process.env.TEST_DATABASE_URL;
// describe.skip still runs this body, so it must not connect without a URL.
(runsIf(Boolean(url), "set TEST_DATABASE_URL to run brick db on Postgres")
  ? describe
  : describe.skip)("brick db on Postgres", () => {
  const name = `brick_db_${randomUUID().slice(0, 8)}`;
  const admin = new SQL(url ?? "postgres://localhost/unused");
  const target = new URL(url ?? "postgres://localhost/unused");
  target.pathname = `/${name}`;
  const env = { BRICK_DB_URL: target.href };
  afterAll(async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.close();
  });

  it("generates, migrates and pushes against a real database", async () => {
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const root = await tempRoot();
    const out = join(root, "drizzle");
    expect((await runDb("generate", env, { out })).code).toBe(0);
    const first = await migrationSql(join(out, "notes"), 0);
    for (const table of ["notes", "tags", "tag_audit_log", "brick_outbox"])
      expect(first).toContain(`CREATE TABLE "${table}"`);
    const migrated = await runDb("migrate", env, { out });
    expect(migrated.out).toContain("applied");

    const db = new SQL(target.href);
    try {
      await db.unsafe(`CREATE TABLE other (id int PRIMARY KEY)`);
      const v2 = { ...env, BRICK_DB_V2: "1" };
      expect((await runDb("push", v2)).out).toContain("applied 1 change");
      await db.unsafe(`INSERT INTO notes VALUES ('1', 'b', 't')`);
      expect((await runDb("push", env)).code).toBe(1);
      expect((await runDb("push", env, { force: true })).code).toBe(0);
      expect(await db.unsafe(`SELECT * FROM notes`)).toEqual([
        { id: "1", body: "b" },
      ]);
      // A table the app does not know survives push.
      expect(await db.unsafe(`SELECT to_regclass('other') AS t`)).toEqual([
        { t: "other" },
      ]);
    } finally {
      await db.close();
    }
  });

  it("keeps the record of a database 0.16 migrated, and the app applies what generate adds when it starts", async () => {
    const upgraded = `${name}_up`;
    await admin.unsafe(`CREATE DATABASE ${upgraded}`);
    const at = new URL(target.href);
    at.pathname = `/${upgraded}`;
    const env = { BRICK_DB_URL: at.href };
    const out = join(await tempRoot(), "drizzle");
    const notes = join(out, "notes");
    await cp(join(import.meta.dir, "fixtures/db-0.16/postgres"), out, {
      recursive: true,
    });
    const db = new SQL(at.href);
    try {
      await db.unsafe(`CREATE SCHEMA drizzle`);
      await migrateAs016(
        (statement) => db.unsafe(statement),
        notes,
        `"drizzle"."__drizzle_migrations"`,
      );
      await start(env, notes);
      const v2 = { ...env, BRICK_DB_V2: "1" };
      expect((await runDb("generate", v2, { out })).code).toBe(0);
      await start(v2, notes);
      await start(v2, notes);
      await db.unsafe(`INSERT INTO notes VALUES ('1', 'b', 't')`);
      expect(
        await db.unsafe(
          `SELECT name FROM drizzle.__drizzle_migrations ORDER BY id`,
        ),
      ).toEqual([
        { name: "20261207161251_migration" },
        { name: expect.stringMatching(/^\d{14}_migration$/) },
      ]);
    } finally {
      await db.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${upgraded} WITH (FORCE)`);
    }
  });
});
