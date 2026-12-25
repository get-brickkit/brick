import { Database } from "bun:sqlite";
import {
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
  spyOn,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as Brick from "@brickkit/core";
import { Effect } from "effect";
import { sql } from "../../core/node_modules/drizzle-orm";
import {
  check,
  customType,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "../../core/node_modules/drizzle-orm/sqlite-core";
import { runDbCommand } from "../src/db";
import { tempProject } from "./helpers";

// A SQLite rebuild that drizzle-kit wrote copies the columns its git branch knew.
// `migrate` completes the copy, so a column from another branch stays.

setDefaultTimeout(120_000);

beforeEach(Brick.resetGlobalRegistry);

const entry = join(import.meta.dir, "fixtures/db-app.ts");

/** Columns of the table `notes`: `!` is NOT NULL, `#` an integer. Or the app's tables. */
type Columns = string[];
type Schema = Columns | Record<string, unknown>;

const nameOf = (column: string) => column.replace(/[!#]/g, "");
const notes = (columns: Columns, name = "notes") =>
  sqliteTable(name, {
    id: text("id").primaryKey(),
    ...Object.fromEntries(
      columns.map((column) => {
        const type = column.includes("#")
          ? integer(nameOf(column))
          : text(nameOf(column));
        return [nameOf(column), column.includes("!") ? type.notNull() : type];
      }),
    ),
  });

const databaseOf = (schema: Schema, at = ":memory:") =>
  Brick.Database("main", {
    sqlite: at,
    tables: (Array.isArray(schema) ? { notes: notes(schema) } : schema) as any,
  });

interface Options {
  name?: string;
  at?: string;
  merge?: boolean;
}

async function run(
  command: "generate" | "migrate" | "push",
  schema: Schema,
  out: string,
  { name, at, merge }: Options = {},
) {
  Brick.resetGlobalRegistry();
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation(
    (...args) => void lines.push(args.join(" ")),
  );
  try {
    const database = databaseOf(schema, at);
    const service = Brick.Service("main", { database });
    const app = Brick.App({ services: [service], requestLogging: false });
    await runDbCommand(command, app, { entry, out, name, merge });
    return lines.join("\n");
  } finally {
    log.mockRestore();
  }
}

/** Applies the folder as an app does at startup. */
const startup = (out: string, at: string) => {
  Brick.resetGlobalRegistry();
  const handle = databaseOf(["body"], at);
  return Effect.runPromise(
    Brick.migrateDatabase(handle, join(out, "main")).pipe(
      Effect.provide(handle.layer),
    ),
  );
};

const folders = async (out: string) =>
  (await readdir(join(out, "main"))).sort();
const fileOf = async (out: string, name: string, file = "migration.sql") =>
  join(
    out,
    "main",
    (await folders(out)).find((folder) => folder.endsWith(`_${name}`))!,
    file,
  );
const edit = async (file: string, change: (text: string) => string) =>
  writeFile(file, change(await readFile(file, "utf8")));

const query = (at: string, sql: string) => {
  const db = new Database(at);
  const rows = db.query(sql).all() as Record<string, unknown>[];
  db.close();
  return rows;
};
const newDatabase = (out: string) => join(out, "..", `${randomUUID()}.db`);

/** A step of a branch: the columns after it, and what a person changes in its SQL. */
interface Step {
  schema: Schema;
  sql?: (written: string) => string;
}
const steps = (all: (Schema | Step)[]): Step[] =>
  all.map((it) =>
    !Array.isArray(it) && "schema" in it ? (it as Step) : { schema: it },
  );

const MAIN = ["body!"];
const TITLE = ["body!", "title"];
const REBUILT = ["body"];

/** A folder after a merge: `a` sorts before `b`, and each came from `main`. */
async function merged(
  a: (Schema | Step)[],
  b: (Schema | Step)[],
  main: Schema = MAIN,
) {
  const root = await tempProject("db-rebuild");
  const out = join(root, "drizzle");
  await run("generate", main, out, { name: "main" });
  const base = join(root, "base");
  await cp(out, base, { recursive: true });
  for (const [name, branch] of Object.entries({ a, b })) {
    await cp(out, join(root, name), { recursive: true });
    for (const [number, step] of steps(branch).entries()) {
      const migration = `${name}${number + 1}`;
      await run("generate", step.schema, join(root, name), { name: migration });
      if (step.sql)
        await edit(await fileOf(join(root, name), migration), step.sql);
    }
  }
  for (const name of ["a", "b"])
    await cp(join(root, name), out, { recursive: true });
  return { out, base, a: join(root, "a"), b: join(root, "b") };
}

const clean = async (schema: Schema, out: string, at: string) =>
  expect(await run("push", schema, out, { at })).toContain("no schema changes");

describe("a merge of two branches that changed one SQLite table", () => {
  // Each side has columns of its own to drop and to rename, and shares `body` and `count`.
  const main = ["body!", "count#", "drop_a", "drop_b", "old_a", "old_b"];
  type Side = "a" | "b";
  const to = (column: string, next: string) => (columns: Columns) =>
    columns.map((it) => (it === column ? next : it));
  const without = (column: string) => (columns: Columns) =>
    columns.filter((it) => it !== column);
  const and = (column: string) => (columns: Columns) => [...columns, column];
  const both =
    (...changes: ((columns: Columns) => Columns)[]) =>
    (columns: Columns) =>
      changes.reduce((now, change) => change(now), columns);
  interface Change {
    change: (columns: Columns) => Columns;
    sql?: (written: string) => string;
  }
  const rename = (side: Side): Change => ({
    change: to(`old_${side}`, `new_${side}`),
    // drizzle-kit writes a drop and an add; a person makes a rename of it.
    sql: () =>
      `ALTER TABLE \`notes\` RENAME COLUMN \`old_${side}\` TO \`new_${side}\`;`,
  });

  const SHAPES: Record<string, (side: Side) => Change[]> = {
    "adds a column": (side) => [{ change: and(`more_${side}`) }],
    "rebuilds and adds a column": (side) => [
      { change: both(to("body!", "body"), and(`more_${side}`)) },
    ],
    "drops a column": (side) => [{ change: without(`drop_${side}`) }],
    "rebuilds and drops a column": (side) => [
      { change: both(to("body!", "body"), without(`drop_${side}`)) },
    ],
    "renames a column": (side) => [rename(side)],
    "renames a column, then rebuilds": (side) => [
      rename(side),
      { change: to("body!", "body") },
    ],
    "changes a type": () => [{ change: to("count#", "count") }],
    "rebuilds twice, with a column in between": (side) => [
      { change: to("body!", "body") },
      { change: and(`more_${side}`) },
      { change: to("count#", "count") },
    ],
  };

  /** The value a row has in a column, under the name that the column had first. */
  const valueOf = (column: string) =>
    column === "count" ? "7" : `value of ${column.replace("new_", "old_")}`;

  for (const [first, shapeA] of Object.entries(SHAPES))
    it(`keeps every value when one ${first}, whatever the other does`, async () => {
      for (const [second, shapeB] of Object.entries(SHAPES)) {
        const branch = (changes: Change[]) => {
          let columns = main;
          return changes.map(({ change, sql }) => {
            columns = change(columns);
            return { schema: columns, sql };
          });
        };
        const a = branch(shapeA("a"));
        const b = branch(shapeB("b"));
        const wanted = [...shapeA("a"), ...shapeB("b")].reduce(
          (columns, { change }) => change(columns),
          main,
        );
        const folder = await merged(a, b, main);
        const { out } = folder;

        // Databases that ran nothing, main alone, one branch, or all of it.
        const kept: { at: string; had: Columns }[] = [];
        for (const [ran, schema] of [
          [folder.base, main],
          [folder.a, a.at(-1)!.schema],
          [folder.b, b.at(-1)!.schema],
          [out, wanted],
        ] as const) {
          const at = newDatabase(out);
          await run("migrate", schema, ran, { at });
          const had = query(at, "SELECT name FROM pragma_table_info('notes')")
            .map((row) => row.name as string)
            .filter((name) => name !== "id");
          const values = had.map((name) => `'${valueOf(name)}'`);
          query(
            at,
            `INSERT INTO notes (id, ${had.join(", ")}) VALUES ('1', ${values.join(", ")})`,
          );
          kept.push({
            at,
            had: had.map((name) => name.replace("new_", "old_")),
          });
        }
        const empty = newDatabase(out);

        // What the message says, word for word: one command, and no edit.
        const message = await run("generate", wanted, out).catch(String);
        expect(message).toContain("cannot be combined safely");
        const commands = message.split("\n")[2]!.match(/`brick db [^`]+`/g);
        expect(commands).toEqual(["`brick db generate --merge`"]);
        await run("generate", wanted, out, { merge: true, name: "merge" });
        expect(await run("generate", wanted, out)).toContain(
          "no schema changes",
        );

        const what = `${first} / ${second}`;
        for (const { at, had } of [...kept, { at: empty, had: [] }]) {
          await run("migrate", wanted, out, { at });
          expect({
            what,
            push: await run("push", wanted, out, { at }),
          }).toMatchObject({
            push: expect.stringContaining("no schema changes"),
          });
          const [row] = query(at, "SELECT * FROM notes");
          if (at === empty) expect(row).toBeUndefined();
          else
            expect({ what, had, row }).toEqual({
              what,
              had,
              row: {
                id: "1",
                ...Object.fromEntries(
                  wanted.map((column) => {
                    const name = nameOf(column);
                    const there = had.includes(name.replace("new_", "old_"));
                    const value = there ? valueOf(name) : null;
                    return [name, column === "count#" ? Number(value) : value];
                  }),
                ),
              },
            });
        }
      }
    });
});

describe("migrate completes a SQLite rebuild", () => {
  for (const [how, migrate] of Object.entries({
    "brick db migrate": (out: string, at: string) =>
      run("migrate", MAIN, out, { at }),
    migrateDatabase: startup,
  }))
    it(`with a column from another branch, through ${how}`, async () => {
      const { out, b } = await merged([REBUILT], [TITLE]);
      const at = newDatabase(out);
      await run("migrate", TITLE, b, { at });
      query(at, "INSERT INTO notes VALUES ('1', 'b', 'kept')");
      await migrate(out, at);
      expect(query(at, "SELECT * FROM notes")).toEqual([
        { id: "1", body: "b", title: "kept" },
      ]);
      await clean(["body", "title"], out, at);
    });

  /** Migrating fails, and the database stays as it was. */
  const refuses = async (out: string, at: string, reason: string) => {
    const everything = () => [
      query(at, "SELECT name, sql FROM sqlite_master ORDER BY name"),
      query(at, "SELECT * FROM notes"),
      query(at, "SELECT name FROM __drizzle_migrations"),
    ];
    const before = everything();
    await expect(run("migrate", MAIN, out, { at })).rejects.toThrow(reason);
    expect(everything()).toEqual(before);
  };

  it("in a folder that adds the column and its index again, as `generate` settled a merge before", async () => {
    const titled = (body: string) => ({
      notes: sqliteTable(
        "notes",
        {
          id: text("id").primaryKey(),
          body: body === "body!" ? text("body").notNull() : text("body"),
          title: text("title"),
        },
        (it) => [index("notes_title").on(it.title)],
      ),
    });
    // main, the title, a rebuild without it, and the title again.
    const { out, a, base } = await merged(
      [titled("body!")],
      [REBUILT, titled("body")],
    );
    const rows = newDatabase(out);
    await run("migrate", MAIN, base, { at: rows });
    query(rows, "INSERT INTO notes VALUES ('1', 'b')");
    const unused = newDatabase(out);
    await run("migrate", MAIN, a, { at: unused });
    query(unused, "INSERT INTO notes (id, body) VALUES ('1', 'b')");
    for (const at of [rows, unused, newDatabase(out)]) {
      await run("migrate", MAIN, out, { at });
      await clean(titled("body"), out, at);
    }
    const kept = newDatabase(out);
    await run("migrate", MAIN, a, { at: kept });
    query(kept, "INSERT INTO notes VALUES ('1', 'b', 'kept')");
    await refuses(out, kept, "duplicate column name: title");
  });

  it("and keeps a default that the other branch does not give the column", async () => {
    const table = (body: string, column?: any) => ({
      notes: sqliteTable("notes", {
        id: text("id").primaryKey(),
        body: body === "body!" ? text("body").notNull() : text("body"),
        ...(column && { state: column }),
      }),
    });
    const number = () => integer("state");
    const string = () => text("state");
    for (const [ours, value, others] of [
      [
        number().notNull().default(1),
        1,
        [number().notNull().default(0), number().default(0), number()],
      ],
      [
        string().notNull().default("new"),
        "new",
        [string().notNull().default("old"), string().default("old"), string()],
      ],
    ] as const)
      for (const theirs of [...others, ours])
        for (const again of ["body", "body!"]) {
          const app = table(again, theirs);
          const { out, a } = await merged(
            [table("body!", ours)],
            [REBUILT, app],
          );
          const at = newDatabase(out);
          await run("migrate", MAIN, a, { at });
          query(at, "INSERT INTO notes (id, body) VALUES ('1', 'b')");
          // An ADD of the column fails, and a second rebuild copies it.
          if (again === "body" && theirs !== ours)
            await refuses(out, at, "duplicate column name: state");
          else await run("migrate", app, out, { at });
          expect(query(at, "SELECT * FROM notes")).toEqual([
            { id: "1", body: "b", state: value },
          ]);
          const empty = newDatabase(out);
          await run("migrate", app, out, { at: empty });
          await clean(app, out, empty);
        }
  });

  it("and fails when both branches added a column, also when one drops it again", async () => {
    // `notes` in the branch of the database, and the steps of the other one.
    const others: Schema[][] = [
      [TITLE, MAIN],
      [TITLE, REBUILT],
      [["body", "title"], REBUILT],
      [["body", "title"], ["body!"]],
    ];
    for (const other of others)
      for (const first of [true, false]) {
        const { out, a, b } = await merged(
          first ? other : [TITLE],
          first ? [TITLE] : other,
        );
        const at = newDatabase(out);
        await run("migrate", TITLE, first ? b : a, { at });
        query(at, "INSERT INTO notes VALUES ('1', 'b', 'kept')");
        await refuses(
          out,
          at,
          other[0] === TITLE
            ? "duplicate column name: title"
            : "The values that this database has in it would be lost",
        );
      }
  });

  it("without an index that the migration of the rebuild makes itself", async () => {
    const out = join(await tempProject("db-rebuild"), "drizzle");
    const indexed = {
      notes: sqliteTable(
        "notes",
        { id: text("id").primaryKey(), body: text("body") },
        (it) => [index("notes_body").on(it.body)],
      ),
    };
    await run("generate", MAIN, out, { name: "main" });
    const at = newDatabase(out);
    await run("migrate", MAIN, out, { at });
    query(at, "CREATE INDEX notes_body ON notes (body)");
    await run("generate", indexed, out, { name: "rebuild" });
    for (const each of [at, newDatabase(out)]) {
      await run("migrate", indexed, out, { at: each });
      await clean(indexed, out, each);
    }
  });

  it("whose columns have a comma, a bracket or a space in their name", async () => {
    const odd = ["body!", "a,b", "c) d", "from x"];
    const { out, b, base } = await merged(
      [["body", ...odd.slice(1)]],
      [[...odd, "title, too"]],
      odd,
    );
    const at = newDatabase(out);
    await run("migrate", odd, b, { at });
    query(at, "INSERT INTO notes VALUES ('1', 'b', 'x', 'y', 'z', 'kept')");
    const plain = newDatabase(out);
    await run("migrate", odd, base, { at: plain });
    query(plain, "INSERT INTO notes VALUES ('1', 'b', 'x', 'y', 'z')");
    for (const [each, title] of [
      [at, "kept"],
      [plain, null],
    ] as const) {
      await run("migrate", odd, out, { at: each });
      expect(query(each, "SELECT * FROM notes")).toEqual([
        {
          id: "1",
          body: "b",
          "a,b": "x",
          "c) d": "y",
          "from x": "z",
          "title, too": title,
        },
      ]);
    }
  });

  it("that makes the column itself and does not copy it", async () => {
    const tables = (columns: Columns, tags: Columns) => ({
      notes: notes(columns),
      tags: notes(tags, "tags"),
    });
    const { out, a } = await merged(
      [tables(TITLE, [])],
      // The next `generate` of 0.18.4 compared with the last snapshot alone.
      [tables(MAIN, ["color"]), tables(["body", "title"], ["color"])],
      tables(MAIN, []),
    );
    expect(await readFile(await fileOf(out, "b2"), "utf8")).toContain(
      "INSERT INTO `__new_notes`(`id`, `body`) SELECT",
    );
    const kept = newDatabase(out);
    await run("migrate", TITLE, a, { at: kept });
    query(kept, "INSERT INTO notes VALUES ('1', 'b', 'kept')");
    for (const at of [kept, newDatabase(out)]) {
      await run("migrate", MAIN, out, { at });
      await clean(tables(["body", "title"], ["color"]), out, at);
    }
    expect(query(kept, "SELECT title FROM notes")).toEqual([{ title: "kept" }]);
  });

  it("of a table that its branch renamed by hand", async () => {
    const posts = (columns: Columns) => ({ posts: notes(columns, "posts") });
    const renamed = "ALTER TABLE `notes` RENAME TO `posts`;";
    for (const inOne of [false, true]) {
      const { out, b } = await merged(
        inOne
          ? [
              { schema: posts(["body!", "gone"]), sql: () => renamed },
              posts(REBUILT),
            ]
          : [
              { schema: posts(["body!", "gone"]), sql: () => renamed },
              posts(REBUILT),
            ],
        [["body!", "gone", "title"]],
        ["body!", "gone"],
      );
      if (inOne) {
        // The rename and the rebuild in one migration, which knows only the old name.
        const rebuild = await readFile(await fileOf(out, "a2"), "utf8");
        const snapshot = JSON.parse(
          await readFile(await fileOf(out, "a2", "snapshot.json"), "utf8"),
        );
        await rm(join(await fileOf(out, "a2"), ".."), { recursive: true });
        await writeFile(
          await fileOf(out, "a1"),
          `${renamed}\n--> statement-breakpoint\n${rebuild}`,
        );
        await edit(await fileOf(out, "a1", "snapshot.json"), (json) =>
          JSON.stringify({ ...JSON.parse(json), ddl: snapshot.ddl }),
        );
      }
      const at = newDatabase(out);
      await run("migrate", TITLE, b, { at });
      query(at, "INSERT INTO notes VALUES ('1', 'b', 'x', 'kept')");
      await run("migrate", MAIN, out, { at });
      // `gone` was dropped on purpose.
      expect(query(at, "SELECT * FROM posts")).toEqual([
        { id: "1", body: "b", title: "kept" },
      ]);
    }
  });

  it("or fails, and the steps for branches that contradict each other keep every row", async () => {
    const posts = { posts: notes(MAIN, "posts") };
    const wanted = { posts: notes(TITLE, "posts") };
    const renamed = "ALTER TABLE `notes` RENAME TO `posts`;";
    const { out, a, b } = await merged(
      [{ schema: posts, sql: () => renamed }],
      [TITLE],
    );
    const message = await run("generate", wanted, out).catch(String);
    await run("generate", wanted, out, { merge: true, name: "merge" });
    const [ranA, ranB] = [newDatabase(out), newDatabase(out)];
    await run("migrate", posts, a, { at: ranA });
    query(ranA, "INSERT INTO posts VALUES ('1', 'a')");
    await run("migrate", TITLE, b, { at: ranB });
    query(ranB, "INSERT INTO notes VALUES ('2', 'b', 'kept')");
    await expect(run("migrate", wanted, out, { at: ranA })).rejects.toThrow(
      "no such table: notes",
    );

    // "copy out the SQL you wrote by hand in them"
    expect(message).toContain("First copy out the SQL you wrote by hand");
    const byHand = await readFile(await fileOf(out, "a1"), "utf8");
    // "delete the folders of one branch and of the merge, run `brick db generate` again"
    expect(message).toContain("the folders of one branch and of the merge");
    for (const name of ["a1", "merge"])
      await rm(join(await fileOf(out, name), ".."), { recursive: true });
    await run("generate", wanted, out, { name: "again" });
    // "a new table and a `DROP TABLE`: put your `RENAME` in their place"
    expect(message).toContain("put your `RENAME` in their place");
    await edit(await fileOf(out, "again"), (sql) => {
      expect(sql).toMatch(/^CREATE TABLE `posts`[^]*DROP TABLE `notes`;$/);
      return byHand;
    });
    await run("migrate", wanted, out, { at: ranB });
    // "copy the rows of each database that ran a deleted folder into a new one"
    const copy = newDatabase(out);
    await run("migrate", wanted, out, { at: copy });
    const db = new Database(copy);
    db.run(`ATTACH '${ranA}' AS old`);
    db.run("INSERT INTO posts (id, body) SELECT id, body FROM old.posts");
    db.close();
    for (const [at, row] of [
      [ranB, { id: "2", body: "b", title: "kept" }],
      [copy, { id: "1", body: "a", title: null }],
    ] as const) {
      await clean(wanted, out, at);
      expect(query(at, "SELECT * FROM posts")).toEqual([row]);
    }
  });

  it("with the index, the default and the reference of the column", async () => {
    const users = sqliteTable("users", { id: text("id").primaryKey() });
    const main = { users, notes: notes(MAIN) };
    const owned = {
      users,
      notes: sqliteTable(
        "notes",
        {
          id: text("id").primaryKey(),
          body: text("body").notNull(),
          owner: text("owner").references(() => users.id, {
            onDelete: "cascade",
          }),
          state: text("state").notNull().default("it's"),
        },
        (table) => [index("notes_owner").on(table.owner)],
      ),
    };
    const { out, b } = await merged(
      [{ users, notes: notes(REBUILT) }],
      [owned],
      main,
    );
    const at = newDatabase(out);
    await run("migrate", owned, b, { at });
    query(at, "INSERT INTO users VALUES ('u')");
    query(at, "INSERT INTO notes VALUES ('1', 'b', 'u', 's')");
    for (const each of [at, newDatabase(out)]) {
      await run("migrate", main, out, { at: each });
      const wanted = {
        users,
        notes: sqliteTable(
          "notes",
          {
            id: text("id").primaryKey(),
            body: text("body"),
            owner: text("owner").references(() => users.id, {
              onDelete: "cascade",
            }),
            state: text("state").notNull().default("it's"),
          },
          (table) => [index("notes_owner").on(table.owner)],
        ),
      };
      await clean(wanted, out, each);
    }
    expect(query(at, "SELECT * FROM notes")).toEqual([
      { id: "1", body: "b", owner: "u", state: "s" },
    ]);
  });

  it("and `generate --merge` brings back what a copy cannot keep", async () => {
    const noCase = customType<{ data: string }>({
      dataType: () => "text COLLATE NOCASE",
    });
    const pairs = sqliteTable("pairs", { a: text("a"), b: text("b") }, (it) => [
      primaryKey({ columns: [it.a, it.b] }),
    ]);
    const table = (body: string) => ({
      pairs,
      notes: sqliteTable(
        "notes",
        {
          id: text("id").primaryKey(),
          body: body === "body!" ? text("body").notNull() : text("body"),
          slug: noCase("slug").unique(),
          loud: text("loud").generatedAlwaysAs(sql`upper(slug)`),
        },
        (it) => [
          check("notes_slug", sql`length(${it.slug}) > 1`),
          foreignKey({
            columns: [it.body, it.slug],
            foreignColumns: [pairs.a, pairs.b],
          }),
        ],
      ),
    });
    for (const rebuildFirst of [true, false]) {
      const branches = [
        [{ pairs, notes: notes(REBUILT) }],
        [table("body!")],
      ] as const;
      const [first, second] = rebuildFirst ? branches : branches.toReversed();
      const folder = await merged([...first!], [...second!], {
        pairs,
        notes: notes(MAIN),
      });
      const { out } = folder;
      const wanted = table("body");
      const kept = newDatabase(out);
      const ran = rebuildFirst ? folder.b : folder.a;
      await run("migrate", table("body!"), ran, { at: kept });
      query(kept, "INSERT INTO pairs VALUES ('b', 'kept')");
      query(kept, "INSERT INTO notes VALUES ('1', 'b', 'kept')");
      await run("generate", wanted, out, { merge: true, name: "merge" });
      for (const at of [kept, newDatabase(out)]) {
        await run("migrate", wanted, out, { at });
        // No check with push: it never settles on a type with COLLATE.
        if (at !== kept)
          query(at, "INSERT INTO notes VALUES ('1', 'b', 'kept')");
        expect(query(at, "SELECT * FROM notes")).toEqual([
          { id: "1", body: "b", slug: "kept", loud: "KEPT" },
        ]);
        expect(() =>
          query(at, "INSERT INTO notes VALUES ('2', 'b', 'KEPT')"),
        ).toThrow("UNIQUE constraint failed");
        expect(() =>
          query(at, "INSERT INTO notes VALUES ('2', 'b', 'k')"),
        ).toThrow("CHECK constraint failed");
        expect(
          query(at, "SELECT * FROM pragma_foreign_key_list('notes')"),
        ).toHaveLength(2);
      }
    }
  });

  it("with a column that somebody added to one database by hand", async () => {
    const { out, base } = await merged([REBUILT], [REBUILT]);
    await rm(join(await fileOf(out, "b1"), ".."), { recursive: true });
    const at = newDatabase(out);
    await run("migrate", MAIN, base, { at });
    query(at, "ALTER TABLE notes ADD COLUMN byHand text");
    query(at, "INSERT INTO notes VALUES ('1', 'b', 'kept')");
    await run("migrate", REBUILT, out, { at });
    expect(query(at, "SELECT * FROM notes")).toEqual([
      { id: "1", body: "b", byHand: "kept" },
    ]);
  });

  it("without an index made by hand on a column that it drops", async () => {
    const out = join(await tempProject("db-rebuild"), "drizzle");
    await run("generate", ["body!", "gone"], out, { name: "main" });
    const at = newDatabase(out);
    await run("migrate", MAIN, out, { at });
    for (const index of [
      "plain ON notes (gone)",
      "expression ON notes (lower(gone))",
      "partial ON notes (body) WHERE gone IS NULL",
      "kept ON notes (body)",
      'quoted ON notes ("body")',
    ])
      query(at, `CREATE INDEX ${index}`);
    query(at, "INSERT INTO notes VALUES ('1', 'b', 'x')");
    await run("generate", REBUILT, out, { name: "rebuild" });
    await run("migrate", REBUILT, out, { at });
    expect(query(at, "SELECT * FROM notes")).toEqual([{ id: "1", body: "b" }]);
    expect(
      query(
        at,
        "SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
      ),
    ).toEqual([{ name: "kept" }, { name: "quoted" }]);
  });

  it("applies nothing when a migration fails after it", async () => {
    const { out, b } = await merged([REBUILT], [TITLE]);
    const at = newDatabase(out);
    await run("migrate", TITLE, b, { at });
    query(at, "INSERT INTO notes VALUES ('1', 'b', 'kept')");
    const schema = "SELECT name, sql FROM sqlite_master ORDER BY name";
    const before = query(at, schema);
    const late = join(out, "main", "29990101000000_late");
    await mkdir(late);
    await writeFile(join(late, "migration.sql"), "DROP TABLE nope;");
    await expect(run("migrate", MAIN, out, { at })).rejects.toThrow(
      "no such table: nope",
    );
    expect(query(at, schema)).toEqual(before);
    expect(query(at, "SELECT title FROM notes")).toEqual([{ title: "kept" }]);
  });
});

describe("migrate leaves a SQLite rebuild as it is", () => {
  /** A folder of one line of history, one migration for each schema. */
  async function line(...schemas: Columns[]) {
    const out = join(await tempProject("db-rebuild"), "drizzle");
    for (const [number, schema] of schemas.entries())
      await run("generate", schema, out, { name: `s${number}` });
    return out;
  }
  /** Applies a folder at once, and one migration at a time with a row from the start. */
  async function applies(out: string, last: Columns) {
    const at = newDatabase(out);
    await run("migrate", last, out, { at });
    await clean(last, out, at);
    const step = join(out, "..", `step-${randomUUID()}`);
    const slow = newDatabase(out);
    for (const [number, name] of (await folders(out)).entries()) {
      await cp(join(out, "main", name), join(step, "main", name), {
        recursive: true,
      });
      await run("migrate", last, step, { at: slow });
      if (!number)
        query(slow, "INSERT INTO notes (id, body) VALUES ('1', 'b')");
    }
    await clean(last, out, slow);
    expect(query(slow, "SELECT id FROM notes")).toEqual([{ id: "1" }]);
  }

  // Rebuilds that also drop a column and add one.
  const LINE = [
    ["body!"],
    ["body!", "title"],
    ["body", "note"],
    ["body!", "note", "more"],
    ["body!", "more"],
    ["body"],
  ];

  it("when it drops a column on purpose, in one line of history", async () =>
    applies(await line(...LINE), LINE.at(-1)!));

  it("without snapshots", async () => {
    const out = await line(...LINE.slice(0, 3));
    for (const name of await folders(out))
      await rm(join(out, "main", name, "snapshot.json"));
    await applies(out, LINE[2]!);
  });

  it("without the snapshot that it follows", async () => {
    const out = await line(...LINE.slice(0, 3));
    await rm(await fileOf(out, "s1", "snapshot.json"));
    await applies(out, LINE[2]!);
  });

  it("with snapshots of drizzle-kit 0.31, which have no prevIds", async () => {
    const out = await line(...LINE.slice(0, 3));
    for (const name of ["s0", "s1", "s2"])
      await edit(await fileOf(out, name, "snapshot.json"), (json) => {
        const { prevIds: _, ddl, ...rest } = JSON.parse(json);
        const columns = ddl.filter((it: any) => it.entityType === "columns");
        return JSON.stringify({
          ...rest,
          version: "6",
          tables: {
            notes: {
              name: "notes",
              columns: Object.fromEntries(
                columns.map((it: any) => [it.name, it]),
              ),
            },
          },
        });
      });
    await edit(await fileOf(out, "s2"), (sql) =>
      sql.replace(/^INSERT.*$/m, (copy) => copy.replaceAll("`", '"')),
    );
    await applies(out, LINE[2]!);
  });

  it("and still fails when one line of history adds a column that is there", async () => {
    const out = await line(...LINE.slice(0, 2));
    const first = join(out, "..", "first");
    const [name] = await folders(out);
    await cp(join(out, "main", name!), join(first, "main", name!), {
      recursive: true,
    });
    const at = newDatabase(out);
    await run("migrate", MAIN, first, { at });
    query(at, "ALTER TABLE notes ADD COLUMN title text");
    await expect(run("migrate", TITLE, out, { at })).rejects.toThrow(
      "duplicate column name: title",
    );
  });

  it("when a database lacks a column that no branch dropped", async () => {
    const out = await line(...LINE.slice(0, 2), ["body", "title"]);
    const first = join(out, "..", "first");
    for (const name of (await folders(out)).slice(0, 2))
      await cp(join(out, "main", name), join(first, "main", name), {
        recursive: true,
      });
    const at = newDatabase(out);
    await run("migrate", TITLE, first, { at });
    query(at, "ALTER TABLE notes DROP COLUMN title");
    await expect(run("migrate", TITLE, out, { at })).rejects.toThrow(
      "no such column: title",
    );
  });
});
