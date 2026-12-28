import { Database } from "bun:sqlite";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
  spyOn,
} from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";
import * as Brick from "@brickkit/core";
import { getTableName } from "../../core/node_modules/drizzle-orm";
import {
  pgSchema,
  text as pgText,
} from "../../core/node_modules/drizzle-orm/pg-core";
import { appDatabases, runDbCommand, type DbCommandOptions } from "../src/db";
import app, { dbApp } from "./fixtures/db-app";
import { runCli, runsIf, tempProject } from "./helpers";

setDefaultTimeout(60_000); // The tests start processes.

// Other test files leave services in the shared registry; names here repeat.
beforeEach(Brick.resetGlobalRegistry);

const entry = join(import.meta.dir, "fixtures/db-app.ts");

const tempRoot = () => tempProject("db-test");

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
    await runDbCommand(command, dbApp(env), {
      entry,
      out: "",
      ...options,
    });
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

  it("keeps same-named tables in different Postgres schemas apart", () => {
    const a = pgSchema("ns_a").table("items", {
      id: pgText("id").primaryKey(),
    });
    const b = pgSchema("ns_b").table("items", {
      id: pgText("id").primaryKey(),
    });
    const service = Brick.Service("namespaced", {
      database: Brick.Database("namespaced", {
        postgres: "postgres://localhost/unused",
        tables: { a, b },
      }),
    });
    const [found] = appDatabases(
      Brick.App({ services: [service], requestLogging: false }),
    );
    expect(found.tables).toEqual([a, b]);
  });

  it("lists the db commands in help", async () => {
    const help = (await runCli(["db", "--help"])).stdout;
    for (const command of ["generate", "migrate", "push"])
      expect(help).toContain(command);
  });
});

describe("brick db on a database without a URL", () => {
  const hosted = () => {
    const users = pgSchema("shop").table("users", { id: pgText("id") });
    return Brick.App({
      services: [
        Brick.Service("shop", {
          database: Brick.Database("shop", {
            engine: "postgres",
            tables: { users },
          }),
        }),
      ],
    });
  };

  it("generates its migrations, and says why it cannot apply them", async () => {
    const out = await tempRoot();
    spyOn(console, "log").mockImplementation(() => {});
    await runDbCommand("generate", hosted(), { entry, out });
    expect(await readdir(join(out, "shop"))).toHaveLength(1);
    for (const command of ["migrate", "push"] as const)
      await expect(
        runDbCommand(command, hosted(), { entry, out }),
      ).rejects.toThrow(
        `Brick: the database "shop" has no URL (\`engine: "postgres"\` in Brick.Database), so \`brick db ${command}\` cannot connect to it.`,
      );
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
    expect((await runDb("migrate", env, { out })).code).toBe(0);

    const v2 = { ...env, BRICK_DB_V2: "1" };
    // Through the CLI: generate's --name, --out and output. Other tests spawn migrate.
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

  it("keeps the rows that reference a table a migration rebuilds, through migrate and at startup", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const notes = join(out, "notes");
    const env = { BRICK_DB_CHILDREN: "1", BRICK_DB_FILE: join(root, "gen.db") };
    expect((await runDb("generate", env, { out })).code).toBe(0);
    const first = join(root, "first");
    await cp(notes, join(first, "notes"), { recursive: true });
    const rebuild = { ...env, BRICK_DB_REBUILD: "1" };
    expect(
      (await runDb("generate", rebuild, { out, name: "rebuild" })).code,
    ).toBe(0);
    const rebuilt = await migrationSql(notes, 1);
    expect(rebuilt).toContain("PRAGMA foreign_keys=OFF");
    expect(rebuilt).toContain("DROP TABLE `notes`");

    const children = ["comments", "pins", "links"];
    const applies = {
      migrate: async (file: string) =>
        expect(
          await runDb("migrate", { ...rebuild, BRICK_DB_FILE: file }, { out }),
        ).toMatchObject({ code: 0 }),
      startup: (file: string) =>
        start({ ...rebuild, BRICK_DB_FILE: file }, notes),
    };
    for (const [how, apply] of Object.entries(applies)) {
      const file = join(root, `${how}.db`);
      expect(
        (
          await runDb(
            "migrate",
            { ...env, BRICK_DB_FILE: file },
            { out: first },
          )
        ).code,
      ).toBe(0);
      const db = new Database(file);
      db.run("INSERT INTO notes VALUES ('n', 'b')");
      for (const table of children)
        db.run(
          `INSERT INTO ${table} VALUES ('${table}1', 'n'), ('${table}2', 'n')`,
        );
      db.close();

      await apply(file);
      const after = new Database(file);
      for (const table of children)
        expect({
          how,
          rows: after.query(`SELECT * FROM ${table} ORDER BY id`).all(),
        }).toEqual({
          how,
          rows: [
            { id: `${table}1`, note_id: "n" },
            { id: `${table}2`, note_id: "n" },
          ],
        });
      expect(after.query("SELECT * FROM notes").all()).toEqual([
        { id: "n", body: "b" },
      ]);
      after.close();
    }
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

  it("reads the address from a Config, and names the variable when it is missing", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const file = join(root, "config.db");
    const env = { BRICK_DB_CONFIG: "BRICK_TEST_DB_ADDRESS" };
    // `generate` reads the tables alone.
    expect((await brick(["generate", "--out", out], env)).code).toBe(0);
    for (const command of [["migrate", "--out", out], ["push"]]) {
      const missing = await brick(command, env);
      expect(missing.code).toBe(1);
      expect(missing.out).toContain(
        "Missing required config: BRICK_TEST_DB_ADDRESS.",
      );
    }
    const set = { ...env, BRICK_TEST_DB_ADDRESS: file };
    expect((await brick(["migrate", "--out", out], set)).out).toContain(
      "applied",
    );
    expect((await brick(["push"], set)).out).toContain("no schema changes");
    expect(existsSync(file)).toBe(true);
  });

  it("names the folder after the database", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const file = join(root, "app.db");
    const main = { BRICK_DB_FILE: file, BRICK_DB_NAME: "main" };
    const named = await runDb("generate", main, { out });
    expect(named.out).toMatch(wrote(join(out, "main")));
    expect((await runDb("migrate", main, { out })).out).toContain("applied");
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
    // A user's mistake prints one line, not a stack.
    expect(result.out.trim()).toBe(
      `Brick: no migrations in ${join(root, "none", "notes")}; run \`brick db generate\` first.`,
    );
  });

  it("keeps the rows that reference a table a push rebuilds", async () => {
    const root = await tempRoot();
    const env = { BRICK_DB_CHILDREN: "1", BRICK_DB_FILE: join(root, "app.db") };
    expect((await runDb("push", env)).code).toBe(0);
    const db = new Database(env.BRICK_DB_FILE);
    db.run("INSERT INTO notes VALUES ('n', 'b')");
    for (const table of ["comments", "pins", "links"])
      db.run(`INSERT INTO ${table} VALUES ('${table}1', 'n')`);
    expect(
      await runDb("push", { ...env, BRICK_DB_REBUILD: "1" }),
    ).toMatchObject({ code: 0 });
    // The push rebuilt notes: body takes null now.
    db.run("INSERT INTO notes (id) VALUES ('m')");
    for (const table of ["comments", "pins", "links"])
      expect(db.query(`SELECT * FROM ${table}`).all()).toEqual([
        { id: `${table}1`, note_id: "n" },
      ]);
    db.close();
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
    const refused = await brick(["push"], env);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("--force");
    expect(refused.out).not.toContain("Fatal error");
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
const copy = async (engine: string) => {
  const out = join(await tempRoot(), "drizzle");
  await cp(join(import.meta.dir, "fixtures/db-0.16", engine), out, {
    recursive: true,
  });
  return out;
};

/** What an older migrations folder gets: the outbox's index on waiting rows, and no other change to a framework table. */
const waitingIndex = {
  sqlite:
    "CREATE INDEX `brick_outbox_waiting` ON `brick_outbox` (`listener`,`available_at`) WHERE status = 'pending';",
  postgres: `CREATE INDEX "brick_outbox_waiting" ON "brick_outbox" ("listener","available_at") WHERE status = 'pending';`,
};
const BREAKPOINT = "\n--> statement-breakpoint\n";

describe("brick db on a migrations folder Brick 0.16 wrote", () => {
  it("migrates it, adds the new index, then pushes nothing, and generates only the change on SQLite", async () => {
    const out = await copy("sqlite");
    const env = { BRICK_DB_FILE: join(out, "..", "app.db") };
    expect((await runDb("migrate", env, { out })).code).toBe(0);
    expect((await runDb("generate", env, { out })).code).toBe(0);
    expect(await migrationSql(join(out, "notes"), 1)).toBe(waitingIndex.sqlite);
    expect((await runDb("migrate", env, { out })).code).toBe(0);
    // 0.16 made `.unique()` a unique index; nothing may rebuild the table for it.
    expect((await runDb("push", env)).out).toContain("no schema changes");
    const v2 = { ...env, BRICK_DB_V2: "1" };
    expect((await runDb("generate", v2, { out })).code).toBe(0);
    expect(await migrationSql(join(out, "notes"), 2)).toBe(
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
      `ALTER TABLE \`notes\` ADD \`title\` text;${BREAKPOINT}${waitingIndex.sqlite}`,
    );
    await start(v2, notes);
    db.run("INSERT INTO notes (id, body, title) VALUES ('1', 'b', 't')");
    expect(
      db.query("SELECT count(*) AS n FROM __drizzle_migrations").get(),
    ).toEqual({ n: 2 });
    db.close();
  });

  /** Add an entry to a 0.16 folder's journal, with its SQL and, if given, its snapshot. */
  async function addEntry(
    folder: string,
    entry: { tag: string; when: number; sql: string; snapshot?: string },
  ) {
    const file = join(folder, "meta", "_journal.json");
    const journal = JSON.parse(await readFile(file, "utf8"));
    journal.entries.push({
      idx: journal.entries.length,
      version: "6",
      when: entry.when,
      tag: entry.tag,
      breakpoints: true,
    });
    await writeFile(file, JSON.stringify(journal));
    await writeFile(join(folder, `${entry.tag}.sql`), entry.sql);
    if (entry.snapshot)
      await writeFile(
        join(folder, "meta", `${entry.tag.slice(0, 4)}_snapshot.json`),
        entry.snapshot,
      );
  }

  // 2026-12-07T16:12:51.578Z, the `when` of the fixture's first entry.
  const FIRST = 1796659971578;
  const ADD_TITLE = "ALTER TABLE `notes` ADD `title` text;";

  it("runs, moves and keeps apart two journal entries made in one second, with one name", async () => {
    // The snapshot 0.16 would have written with the second entry: the v2 schema.
    const scratch = join(await tempRoot(), "drizzle");
    const v2Only = {
      BRICK_DB_FILE: join(scratch, "..", "v2.db"),
      BRICK_DB_V2: "1",
    };
    expect((await runDb("generate", v2Only, { out: scratch })).code).toBe(0);
    const { prevIds: _, ...written } = JSON.parse(
      await readFile(
        join(
          scratch,
          "notes",
          (await readdir(join(scratch, "notes")))[0]!,
          "snapshot.json",
        ),
        "utf8",
      ),
    );
    // drizzle-kit 0.31 wrote no `prevIds`.
    const snapshot = JSON.stringify(written);
    const out = await copy("sqlite");
    const notes = join(out, "notes");
    // One database 0.16 migrated before the second entry, one after it.
    const before = new Database(join(out, "..", "before.db"));
    await migrateAs016(
      async (s) => before.run(s),
      notes,
      "__drizzle_migrations",
    );
    await addEntry(notes, {
      tag: "0001_migration",
      when: FIRST + 200,
      sql: ADD_TITLE,
      snapshot,
    });
    const after = new Database(join(out, "..", "after.db"));
    await migrateAs016(
      async (s) => after.run(s),
      notes,
      "__drizzle_migrations",
    );
    const envs = [before, after].map((db) => ({
      BRICK_DB_FILE: db.filename,
      BRICK_DB_V2: "1",
    }));
    for (const env of envs) await start(env, notes);
    const generated = await runDb("generate", envs[0]!, { out });
    expect(generated.out).toContain("moved");
    expect(generated.out).toContain("no schema changes");
    // Both keep their SQL, in journal order.
    expect((await readdir(notes)).sort()).toEqual([
      "20261207161251_0000_migration",
      "20261207161251_0001_migration",
    ]);
    expect(await migrationSql(notes, 1)).toBe(ADD_TITLE);
    for (const env of envs) await start(env, notes);
    for (const db of [before, after]) {
      db.run("INSERT INTO notes (id, body, title) VALUES ('1', 'b', 't')");
      expect(
        db.query("SELECT name FROM __drizzle_migrations ORDER BY id").all(),
      ).toEqual([
        { name: "20261207161251_0000_migration" },
        { name: "20261207161251_0001_migration" },
      ]);
      db.close();
    }
  });

  it("refuses a journal entry older than the one before it, at startup and in generate, and moves nothing", async () => {
    const out = await copy("sqlite");
    const notes = join(out, "notes");
    await addEntry(notes, {
      tag: "0001_from_branch",
      when: FIRST - 60_000,
      sql: ADD_TITLE,
    });
    const env = { BRICK_DB_FILE: join(out, "..", "app.db"), BRICK_DB_V2: "1" };
    const startup = await start(env, notes).then(
      () => "",
      (error) => String(error),
    );
    const generated = await runDb("generate", env, { out });
    for (const message of [startup, generated.out])
      expect(message).toContain(
        "0001_from_branch is older than 0000_migration before it",
      );
    expect(generated.code).toBe(1);
    expect((await readdir(notes)).sort()).toEqual([
      "0000_migration.sql",
      "0001_from_branch.sql",
      "meta",
    ]);
  });

  it("refuses a folder that holds both a journal and migration folders", async () => {
    const out = await copy("sqlite");
    const notes = join(out, "notes");
    await mkdir(join(notes, "20261208000000_extra"));
    await writeFile(
      join(notes, "20261208000000_extra", "migration.sql"),
      ADD_TITLE,
    );
    const env = { BRICK_DB_FILE: join(out, "..", "app.db"), BRICK_DB_V2: "1" };
    const migrated = await runDb("migrate", env, { out });
    expect(migrated.code).toBe(1);
    expect(migrated.out).toContain(
      "both meta/_journal.json and migration folders",
    );
  });

  it("moves no file onto one that is there, and keeps what else meta/ holds", async () => {
    const out = await copy("sqlite");
    const notes = join(out, "notes");
    const taken = join(notes, "20261207161251_migration");
    await mkdir(taken);
    await writeFile(join(taken, "migration.sql"), "-- mine");
    const env = { BRICK_DB_FILE: join(out, "..", "app.db") };
    const clash = await runDb("generate", env, { out });
    expect(clash.code).toBe(1);
    expect(clash.out).toContain(join(taken, "migration.sql"));
    expect(await readFile(join(taken, "migration.sql"), "utf8")).toBe(
      "-- mine",
    );
    expect(await readFile(join(notes, "0000_migration.sql"), "utf8")).toContain(
      "CREATE TABLE",
    );
    await rm(taken, { recursive: true });
    await writeFile(join(notes, "meta", "notes.txt"), "keep me");
    const moved = await runDb("generate", env, { out });
    expect(moved.code).toBe(0);
    expect(moved.out).toContain(`kept ${join(notes, "meta")}`);
    expect(await readdir(join(notes, "meta"))).toEqual(["notes.txt"]);
  });

  it("names what is wrong with a journal without entries or a folder without a time", async () => {
    const out = await copy("sqlite");
    const notes = join(out, "notes");
    const env = { BRICK_DB_FILE: join(out, "..", "app.db") };
    await writeFile(join(notes, "meta", "_journal.json"), "{}");
    const noEntries = await runDb("generate", env, { out });
    expect(noEntries.out).toContain("has no entries list");
    const other = join(await tempRoot(), "drizzle");
    await mkdir(join(other, "notes", "custom"), { recursive: true });
    await writeFile(join(other, "notes", "custom", "migration.sql"), ADD_TITLE);
    const noTime = await runDb("generate", env, { out: other });
    expect(noTime.out).toContain(
      `${join(other, "notes", "custom")} does not start with a time`,
    );
  });

  it("prints the database's reason when a migration fails", async () => {
    const root = await tempRoot();
    const out = join(root, "drizzle");
    const folder = join(out, "notes", "20261208000000_broken");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "migration.sql"), "DROP TABLE nope;");
    const { code, out: printed } = await brick(["migrate", "--out", out], {
      BRICK_DB_FILE: join(root, "app.db"),
    });
    expect(code).not.toBe(0);
    expect(printed).toContain("no such table: nope");
    expect(printed).not.toContain("[object Object]");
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
      `ALTER TABLE "notes" ADD COLUMN "title" text;${BREAKPOINT}${waitingIndex.postgres}`,
    );
  });
});

// fixtures/db-diff holds what drizzle-kit 1.0.0-rc.6's own CLI generated on
// Postgres for the v1 fixture, then with BRICK_DB_V2, then also with
// BRICK_DB_REBUILD: a base snapshot and two diffs. On SQLite it writes no diffs.
describe("brick db generate after a diff snapshot of drizzle-kit's CLI", () => {
  const diffs = join(import.meta.dir, "fixtures/db-diff/notes");
  const [, addTitle, optionalBody] = [
    "20261225033218_migration",
    "20261225033221_add_title",
    "20261225033225_optional_body",
  ] as const;
  // generate reads no database.
  const v1 = { BRICK_DB_URL: "postgres://localhost/unused" };
  const v2 = { ...v1, BRICK_DB_V2: "1" };
  const v3 = { ...v2, BRICK_DB_REBUILD: "1" };
  const snapshotOf = async (folder: string, name: string) =>
    JSON.parse(await readFile(join(folder, name, "snapshot.json"), "utf8"));

  it("generates only the change, and nothing when there is none", async () => {
    const out = join(await tempRoot(), "drizzle");
    const notes = join(out, "notes");
    await cp(diffs, notes, { recursive: true });
    expect((await runDb("generate", v3, { out })).code).toBe(0);
    expect(await migrationSql(notes, 3)).toBe(waitingIndex.postgres);
    expect((await runDb("generate", v3, { out })).out).toContain(
      "no schema changes",
    );
    // Without the title column and with the optional body, which only the diffs hold.
    const noTitle = { ...v1, BRICK_DB_REBUILD: "1" };
    expect(await runDb("generate", noTitle, { out })).toMatchObject({
      code: 0,
    });
    expect(await migrationSql(notes, 4)).toBe(
      'ALTER TABLE "notes" DROP COLUMN "title";',
    );
    expect((await runDb("generate", noTitle, { out })).out).toContain(
      "no schema changes",
    );
  });

  it("reads diffs that follow the whole-schema snapshots Brick wrote", async () => {
    const out = join(await tempRoot(), "drizzle");
    const notes = join(out, "notes");
    await cp(join(import.meta.dir, "fixtures/db-0.16/postgres"), out, {
      recursive: true,
    });
    // Moves the 0.16 folder, whose snapshot has an older format, then adds Brick's own.
    expect((await runDb("generate", v2, { out })).code).toBe(0);
    const brick = (await readdir(notes)).sort().at(-1)!;
    const diff = {
      ...(await snapshotOf(diffs, optionalBody)),
      prevIds: [(await snapshotOf(notes, brick)).id],
    };
    const folder = join(notes, "29990101000000_optional_body");
    await mkdir(folder);
    await writeFile(join(folder, "migration.sql"), "SELECT 1;");
    await writeFile(join(folder, "snapshot.json"), JSON.stringify(diff));
    expect((await runDb("generate", v3, { out })).out).toContain(
      "no schema changes",
    );
    expect((await runDb("generate", v2, { out })).code).toBe(0);
    expect(await migrationSql(notes, 3)).toBe(
      'ALTER TABLE "notes" ALTER COLUMN "body" SET NOT NULL;',
    );
  });

  /** The folder two branches leave: each adds one diff to the base snapshot. */
  async function branches(change: (diff: any) => void) {
    const out = join(await tempRoot(), "drizzle");
    const notes = join(out, "notes");
    await cp(diffs, notes, { recursive: true });
    const second = await snapshotOf(notes, optionalBody);
    const first = await snapshotOf(notes, addTitle);
    second.prevIds = first.prevIds;
    change(second);
    const save = () =>
      writeFile(
        join(notes, optionalBody, "snapshot.json"),
        JSON.stringify(second),
      );
    await save();
    return { out, notes, first, second, save };
  }

  it("stops on two diffs of one table from merged branches, and follows both with --merge", async () => {
    const { out, notes } = await branches(() => {});
    const stopped = await runDb("generate", v3, { out });
    expect(stopped.code).toBe(1);
    expect(stopped.out).toContain("did to public.notes cannot");
    await runDb("generate", v3, { out, merge: true });
    // drizzle-kit applied the second diff to the base: the merge adds the title of the first.
    expect(await migrationSql(notes, 3)).toBe(
      `ALTER TABLE "notes" ADD COLUMN "title" text;${BREAKPOINT}${waitingIndex.postgres}`,
    );
    expect((await runDb("generate", v3, { out })).out).toContain(
      "no schema changes",
    );
  });

  it("combines diffs of different tables from merged branches", async () => {
    const { out, notes } = await branches((diff) => {
      const row = { table: "tags", name: "label", type: "text" };
      diff.deltas = [
        {
          op: "create",
          row: {
            schema: "public",
            ...row,
            typeSchema: null,
            notNull: false,
            dimensions: 0,
            default: null,
            generated: null,
            identity: null,
            entityType: "columns",
          },
        },
      ];
    });
    // The app has the title of one branch, and not the label of the other.
    expect((await runDb("generate", v2, { out })).code).toBe(0);
    expect(await migrationSql(notes, 3)).toBe(
      `ALTER TABLE "tags" DROP COLUMN "label";${BREAKPOINT}${waitingIndex.postgres}`,
    );
  });

  it("names the migration whose parent is missing", async () => {
    const out = join(await tempRoot(), "drizzle");
    const notes = join(out, "notes");
    await cp(diffs, notes, { recursive: true });
    await rm(join(notes, addTitle), { recursive: true });
    const { code, out: printed } = await runDb("generate", v3, { out });
    expect(code).toBe(1);
    expect(printed).toContain(`Brick: cannot read the snapshots in ${notes}`);
    expect(printed).toContain(optionalBody);
    expect((await readdir(notes)).length).toBe(2);
  });
});

const url = process.env.TEST_DATABASE_URL;
// describe.skip still runs this body, so it must not connect without a URL.
(runsIf(Boolean(url), "set TEST_DATABASE_URL to run brick db on Postgres")
  ? describe
  : describe.skip)("brick db on Postgres", () => {
  const name = `brick_db_${randomUUID().slice(0, 8)}`;
  const admin = new SQL(url ?? "postgres://localhost/unused", { max: 1 });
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

    const db = new SQL(target.href, { max: 1 });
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
    const out = await copy("postgres");
    const notes = join(out, "notes");
    const db = new SQL(at.href, { max: 1 });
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
