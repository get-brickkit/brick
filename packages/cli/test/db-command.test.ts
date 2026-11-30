import { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { SQL } from "bun";
import {
  brick as createApp,
  defineDatabase,
  defineService,
  getTableName,
  resetGlobalRegistry,
  sqliteTable,
  text,
} from "@brickkit/core";
import { pgSchema, text as pgText } from "@brickkit/core/pg";
import { appDatabases } from "../src/db";
import app from "./fixtures/db-app";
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

const effectEntry = join(
  import.meta.dir,
  "../../effect/test/fixtures/cli-db-app.ts",
);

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
          path: ":memory:",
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
      database: defineDatabase({ name: "main", path: ":memory:" }),
    });
    const full = defineService("full", {
      database: defineDatabase({
        name: "main",
        path: ":memory:",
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
      path: ":memory:",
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
        engine: "postgres",
        url: "postgres://localhost/unused",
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
    expect((await brick(["generate", "--out", out], env)).code).toBe(0);
    const first = await readFile(join(notes, "0000_migration.sql"), "utf8");
    for (const table of ["notes", "tags", "tag_audit_log", "brick_outbox"])
      expect(first).toContain(`CREATE TABLE \`${table}\``);
    expect((await brick(["migrate", "--out", out], env)).code).toBe(0);

    const v2 = { ...env, BRICK_DB_V2: "1" };
    const second = await brick(
      ["generate", "--out", out, "--name", "add_title"],
      v2,
    );
    expect(second.out).toContain("0001_add_title.sql");
    expect(await readFile(join(notes, "0001_add_title.sql"), "utf8")).toBe(
      "ALTER TABLE `notes` ADD `title` text;",
    );
    expect((await brick(["migrate", "--out", out], v2)).code).toBe(0);
    expect((await brick(["generate", "--out", out], v2)).out).toContain(
      "no schema changes",
    );
    expect((await readdir(join(notes, "meta"))).sort()).toEqual([
      "0000_snapshot.json",
      "0001_snapshot.json",
      "_journal.json",
    ]);
    const db = new Database(env.BRICK_DB_FILE);
    db.run("INSERT INTO notes (id, body, title) VALUES ('1', 'b', 't')");
    db.close();
  });

  it("keeps a database's migrations folder when the app gains a second database", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const env = { BRICK_DB_FILE: join(root, "app.db") };
    expect((await brick(["generate", "--out", out], env)).out).toContain(
      join(out, "notes", "0000_migration.sql"),
    );
    const both = await brick(["generate", "--out", out], {
      ...env,
      BRICK_DB_BILLING: join(root, "billing.db"),
    });
    expect(both.out).toContain("notes (sqlite): no schema changes");
    expect(both.out).toContain(join(out, "billing", "0000_migration.sql"));
  });

  it("checks every database's migrations before it migrates any", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const file = join(root, "app.db");
    expect(
      (await brick(["generate", "--out", out], { BRICK_DB_FILE: file })).code,
    ).toBe(0);
    const result = await brick(["migrate", "--out", out], {
      BRICK_DB_FILE: file,
      BRICK_DB_BILLING: join(root, "billing.db"),
    });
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
    expect((await brick(["push"], env)).out).toContain("applied");
    expect((await brick(["push"], { ...env, BRICK_DB_V2: "1" })).code).toBe(0);
    db.run("INSERT INTO notes VALUES ('1', 'b', 't')");
    // Back to v1 drops the title column.
    const refused = await brick(["push"], env);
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
    expect((await brick(["generate", "--out", out], env)).code).toBe(0);
    const first = await readFile(
      join(out, "notes", "0000_migration.sql"),
      "utf8",
    );
    for (const table of ["notes", "tags", "tag_audit_log", "brick_outbox"])
      expect(first).toContain(`CREATE TABLE "${table}"`);
    const migrated = await brick(["migrate", "--out", out], env);
    expect(migrated.out).toContain("applied");

    const db = new SQL(target.href);
    try {
      await db.unsafe(`CREATE TABLE other (id int PRIMARY KEY)`);
      const v2 = { ...env, BRICK_DB_V2: "1" };
      expect((await brick(["push"], v2)).out).toContain("applied 1 change");
      await db.unsafe(`INSERT INTO notes VALUES ('1', 'b', 't')`);
      expect((await brick(["push"], env)).code).toBe(1);
      expect((await brick(["push", "--force"], env)).code).toBe(0);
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
});

const effectBrick = (args: string[], env: Record<string, string | undefined>) =>
  brick(args, env, effectEntry);

describe("brick db on an Effect app (SQLite)", () => {
  it("generates, migrates, pushes, and names the folder from defineDatabase({ name })", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const file = join(root, "app.db");
    const env = { BRICK_DB_FILE: file, BRICK_DB_NAME: "main" };
    const generated = await effectBrick(["generate", "--out", out], env);
    expect(generated.out).toContain(join(out, "main", "0000_migration.sql"));
    const first = await readFile(
      join(out, "main", "0000_migration.sql"),
      "utf8",
    );
    for (const table of ["notes", "tags", "brick_outbox"])
      expect(first).toContain(`CREATE TABLE \`${table}\``);

    expect((await effectBrick(["migrate", "--out", out], env)).out).toContain(
      "applied",
    );
    const db = new Database(file);
    expect(
      db.query("SELECT name FROM sqlite_master WHERE name = 'notes'").all(),
    ).toEqual([{ name: "notes" }]);

    // A second migration for a new column.
    const v2 = { ...env, BRICK_DB_V2: "1" };
    expect(
      (await effectBrick(["generate", "--out", out, "--name", "add_title"], v2))
        .out,
    ).toContain("0001_add_title.sql");
    expect((await effectBrick(["migrate", "--out", out], v2)).code).toBe(0);
    db.run("INSERT INTO notes (id, body, title) VALUES ('1', 'b', 't')");
    expect((await effectBrick(["generate", "--out", out], v2)).out).toContain(
      "no schema changes",
    );

    // Push brings a database that migrations never touched in line, leaves
    // other tables alone, and needs --force to drop the column again.
    const pushed = join(root, "pushed.db");
    const other = new Database(pushed);
    other.run("CREATE TABLE other (id INTEGER PRIMARY KEY)");
    const pushEnv = { BRICK_DB_FILE: pushed };
    expect((await effectBrick(["push"], pushEnv)).out).toContain("applied");
    expect((await effectBrick(["push"], pushEnv)).out).toContain(
      "no schema changes",
    );
    expect(
      (await effectBrick(["push"], { ...pushEnv, BRICK_DB_V2: "1" })).code,
    ).toBe(0);
    other.run("INSERT INTO notes VALUES ('1', 'b', 't')");
    const refused = await effectBrick(["push"], pushEnv);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("--force");
    expect((await effectBrick(["push", "--force"], pushEnv)).code).toBe(0);
    expect(other.query("SELECT * FROM notes").all()).toEqual([
      { id: "1", body: "b" },
    ]);
    expect(other.query("SELECT * FROM other").all()).toEqual([]);
    db.close();
    other.close();
  }, 60_000);

  it("names the folder after the first service without a database name", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const generated = await effectBrick(["generate", "--out", out], {
      BRICK_DB_FILE: join(root, "app.db"),
    });
    expect(generated.out).toContain(join(out, "notes", "0000_migration.sql"));
  }, 60_000);
});

(runsIf(Boolean(url), "set TEST_DATABASE_URL to run brick db on Postgres")
  ? describe
  : describe.skip)("brick db on an Effect app (Postgres)", () => {
  const name = `brick_db_fx_${randomUUID().slice(0, 8)}`;
  const admin = new SQL(url ?? "postgres://localhost/unused");
  const target = new URL(url ?? "postgres://localhost/unused");
  target.pathname = `/${name}`;
  const env = { BRICK_DB_URL: target.href, BRICK_DB_NAME: "main" };
  afterAll(async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.close();
  });

  it("generates, migrates and pushes against a real database", async () => {
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const root = await tempRoot();
    const out = join(root, "drizzle");
    expect((await effectBrick(["generate", "--out", out], env)).code).toBe(0);
    const first = await readFile(
      join(out, "main", "0000_migration.sql"),
      "utf8",
    );
    for (const table of ["notes", "tags", "brick_outbox"])
      expect(first).toContain(`CREATE TABLE "${table}"`);
    expect((await effectBrick(["migrate", "--out", out], env)).out).toContain(
      "applied",
    );

    const db = new SQL(target.href);
    try {
      await db.unsafe(`CREATE TABLE other (id int PRIMARY KEY)`);
      const v2 = { ...env, BRICK_DB_V2: "1" };
      expect((await effectBrick(["push"], v2)).out).toContain(
        "applied 1 change",
      );
      await db.unsafe(`INSERT INTO notes VALUES ('1', 'b', 't')`);
      expect((await effectBrick(["push"], env)).code).toBe(1);
      expect((await effectBrick(["push", "--force"], env)).code).toBe(0);
      expect(await db.unsafe(`SELECT * FROM notes`)).toEqual([
        { id: "1", body: "b" },
      ]);
      expect(await db.unsafe(`SELECT to_regclass('other') AS t`)).toEqual([
        { t: "other" },
      ]);
    } finally {
      await db.close();
    }
  }, 60_000);
});
