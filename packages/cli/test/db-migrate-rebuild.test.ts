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
import {
  sqliteTable,
  text,
} from "../../core/node_modules/drizzle-orm/sqlite-core";
import { runDbCommand } from "../src/db";
import { tempProject } from "./helpers";

// A SQLite rebuild copies the columns its git branch knew. `migrate` stops before
// it drops one that came from another branch.

setDefaultTimeout(60_000);

beforeEach(Brick.resetGlobalRegistry);

const entry = join(import.meta.dir, "fixtures/db-app.ts");

/** Columns of the table `notes`; one that ends with `!` is NOT NULL. */
type Columns = string[];

const databaseOf = (columns: Columns, at = ":memory:") =>
  Brick.Database("main", {
    sqlite: at,
    tables: {
      notes: sqliteTable("notes", {
        id: text("id").primaryKey(),
        ...Object.fromEntries(
          columns.map((column) => {
            const name = column.replace("!", "");
            return [name, name === column ? text(name) : text(name).notNull()];
          }),
        ),
      }),
    },
  });

async function run(
  command: "generate" | "migrate" | "push",
  columns: Columns,
  out: string,
  options: { name?: string; at?: string } = {},
) {
  Brick.resetGlobalRegistry();
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation(
    (...args) => void lines.push(args.join(" ")),
  );
  try {
    const database = databaseOf(columns, options.at);
    const service = Brick.Service("main", { database });
    const app = Brick.App({ services: [service], requestLogging: false });
    await runDbCommand(command, app, { entry, out, name: options.name });
    return lines.join("\n");
  } finally {
    log.mockRestore();
  }
}

/** Applies the folder as an app does at startup. */
const startup = (out: string, at: string) => {
  Brick.resetGlobalRegistry();
  const handle = databaseOf([], at);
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

/** What a database holds: its rows, columns and applied migrations. */
function contents(at: string) {
  const db = new Database(at);
  const rows = db.query("SELECT * FROM notes ORDER BY id").all();
  const schema = db.query("SELECT sql FROM sqlite_master ORDER BY name").all();
  const applied = db
    .query("SELECT name FROM __drizzle_migrations ORDER BY name")
    .all()
    .map((row) => (row as { name: string }).name);
  db.close();
  return { rows, schema, applied };
}
const execute = (at: string, sql: string) => {
  const db = new Database(at);
  db.run(sql);
  db.close();
};
const newDatabase = (out: string) => join(out, "..", `${randomUUID()}.db`);

const MAIN = ["body!"];
const TITLE = ["body!", "title"];
const REBUILT = ["body"];

/** A folder after a merge: `a` sorts before `b`, and each came from `main`. */
async function merged(a: Columns[], b: Columns[]) {
  const root = await tempProject("db-rebuild");
  const out = join(root, "drizzle");
  await run("generate", MAIN, out, { name: "main" });
  for (const [name, steps] of Object.entries({ a, b })) {
    await cp(out, join(root, name), { recursive: true });
    for (const [index, columns] of steps.entries())
      await run("generate", columns, join(root, name), {
        name: `${name}${index + 1}`,
      });
  }
  for (const name of ["a", "b"])
    await cp(join(root, name), out, { recursive: true });
  return { out, a: join(root, "a"), b: join(root, "b") };
}

describe("migrate before a SQLite rebuild that would lose a column", () => {
  for (const [how, migrate] of Object.entries({
    "brick db migrate": (out: string, at: string) =>
      run("migrate", MAIN, out, { at }),
    migrateDatabase: startup,
  }))
    it(`stops ${how}, and changes nothing`, async () => {
      const { out, b } = await merged([REBUILT], [TITLE]);
      const at = newDatabase(out);
      await run("migrate", TITLE, b, { at });
      execute(at, "INSERT INTO notes VALUES ('1', 'b', 'kept')");
      const before = contents(at);
      const [, rebuild, title] = await folders(out);
      const error = await Promise.resolve(migrate(out, at)).then(
        () => "",
        String,
      );
      expect(error).toContain(
        `the migration ${rebuild} rebuilds the table notes and does not copy title`,
      );
      expect(error).toContain(`${title} added title in another git branch`);
      expect(error).toContain("No migration was applied");
      expect(contents(at)).toEqual(before);

      // What it says: the rebuild goes to the end of a later migration, with the column.
      const from = await fileOf(out, "a1");
      const sql = await readFile(from, "utf8");
      await writeFile(from, "SELECT 1;");
      const later = join(out, "main", "29990101000000_later");
      await mkdir(later);
      await writeFile(
        join(later, "migration.sql"),
        sql
          .replace("`body` text", "`body` text,\n\t`title` text")
          .replaceAll("`id`, `body`", "`id`, `body`, `title`"),
      );
      await migrate(out, at);
      expect(contents(at).rows).toEqual([
        { id: "1", body: "b", title: "kept" },
      ]);
      const empty = newDatabase(out);
      await migrate(out, empty);
      expect(
        await run("push", ["body", "title"], out, { at: empty }),
      ).toContain("no schema changes");
    });

  it("stops on a new database when the rebuild sorts after the column, and applies no earlier migration", async () => {
    const { out } = await merged([TITLE], [REBUILT]);
    const at = newDatabase(out);
    const [, title, rebuild] = await folders(out);
    const error = await run("migrate", MAIN, out, { at }).catch(String);
    expect(error).toContain(`the migration ${rebuild} rebuilds`);
    expect(error).toContain(`${title} added title`);
    const db = new Database(at);
    expect(db.query("SELECT name FROM sqlite_master").all()).toEqual([]);
    db.close();

    // What it says: the rebuild copies the column.
    await edit(await fileOf(out, "b1"), (sql) =>
      sql
        .replace("`body` text", "`body` text,\n\t`title` text")
        .replaceAll("`id`, `body`", "`id`, `body`, `title`"),
    );
    await run("migrate", MAIN, out, { at });
    expect(await run("push", ["body", "title"], out, { at })).toContain(
      "no schema changes",
    );
  });

  it("stops when a branch that never had the table migrates in between", async () => {
    const { out } = await merged([TITLE], [REBUILT]);
    // Another first migration, of a branch with one other table.
    const other = join(out, "main", "20000101000000_other");
    await cp(join(await fileOf(out, "main"), ".."), other, { recursive: true });
    await writeFile(
      join(other, "migration.sql"),
      "CREATE TABLE other (id text);",
    );
    await edit(join(other, "snapshot.json"), (json) =>
      JSON.stringify({ ...JSON.parse(json), id: randomUUID(), ddl: [] }),
    );
    const between = join(
      out,
      "main",
      (await fileOf(out, "b1")).split("/").at(-2)!.replace("_b1", "_a9"),
    );
    await cp(other, between, { recursive: true });
    const { id } = JSON.parse(
      await readFile(join(other, "snapshot.json"), "utf8"),
    );
    await writeFile(join(between, "migration.sql"), "SELECT 1;");
    await edit(join(between, "snapshot.json"), (json) =>
      JSON.stringify({ ...JSON.parse(json), id: randomUUID(), prevIds: [id] }),
    );
    expect(
      await run("migrate", MAIN, out, { at: newDatabase(out) }).catch(String),
    ).toContain("does not copy title");
  });

  describe("in a folder where a later migration adds the column back", () => {
    const WANTED = ["body", "title"];
    /** As `generate` settled such a merge before it saw both branches: it added the title again. */
    async function settled() {
      const { out, a } = await merged([TITLE], [REBUILT]);
      const from = join(out, "..", "from");
      await run("generate", REBUILT, from, { name: "from" });
      await run("generate", WANTED, from, { name: "again" });
      const again = join(out, "main", "29990101000000_again");
      await cp(join(await fileOf(from, "again"), ".."), again, {
        recursive: true,
      });
      const { id } = JSON.parse(
        await readFile(await fileOf(out, "b1", "snapshot.json"), "utf8"),
      );
      await edit(join(again, "snapshot.json"), (json) =>
        JSON.stringify({ ...JSON.parse(json), prevIds: [id] }),
      );
      expect(await readFile(join(again, "migration.sql"), "utf8")).toBe(
        "ALTER TABLE `notes` ADD `title` text;",
      );
      return { out, a, again: join(again, "migration.sql") };
    }

    it("runs on a new database and on one without rows", async () => {
      const { out, a } = await settled();
      const empty = newDatabase(out);
      await startup(out, empty);
      const kept = newDatabase(out);
      await run("migrate", TITLE, a, { at: kept });
      await run("migrate", WANTED, out, { at: kept });
      for (const at of [empty, kept])
        expect(await run("push", WANTED, out, { at })).toContain(
          "no schema changes",
        );
    });

    it("stops when the table has rows, whose values would not come back", async () => {
      const { out, a } = await settled();
      const at = newDatabase(out);
      await run("migrate", TITLE, a, { at });
      execute(at, "INSERT INTO notes VALUES ('1', 'b', 'kept')");
      expect(await run("migrate", WANTED, out, { at }).catch(String)).toContain(
        "does not copy title",
      );
      expect(contents(at).rows).toEqual([
        { id: "1", body: "b", title: "kept" },
      ]);
    });

    it("stops when an earlier pending migration fills the column, and runs when none does", async () => {
      const { out } = await settled();
      const main = join(out, "..", "main-only");
      const [first] = await folders(out);
      await cp(join(out, "main", first!), join(main, "main", first!), {
        recursive: true,
      });
      const [plain, filled] = [newDatabase(out), newDatabase(out)];
      for (const at of [plain, filled]) {
        await run("migrate", MAIN, main, { at });
        execute(at, "INSERT INTO notes VALUES ('1', 'b')");
      }
      await run("migrate", WANTED, out, { at: plain });
      expect(contents(plain).rows).toEqual([
        { id: "1", body: "b", title: null },
      ]);
      await edit(
        await fileOf(out, "a1"),
        (sql) =>
          `${sql}\n--> statement-breakpoint\n-- fill it\nupdate notes set title = body;`,
      );
      expect(
        await run("migrate", WANTED, out, { at: filled }).catch(String),
      ).toContain("does not copy title");
    });

    it("stops on a new database when its SQL does not add it", async () => {
      const { out, again } = await settled();
      await writeFile(again, "SELECT 1;");
      expect(
        await run("migrate", WANTED, out, { at: newDatabase(out) }).catch(
          String,
        ),
      ).toContain("does not copy title");
    });

    it("runs on a new database when a later rebuild makes it again", async () => {
      const { out, again } = await settled();
      await writeFile(
        again,
        "PRAGMA foreign_keys=OFF;\n--> statement-breakpoint\nCREATE TABLE `__new_notes` (\n\t`id` text PRIMARY KEY,\n\t`body` text,\n\t`title` text\n);\n--> statement-breakpoint\nINSERT INTO `__new_notes`(`id`, `body`) SELECT `id`, `body` FROM `notes`;\n--> statement-breakpoint\nDROP TABLE `notes`;\n--> statement-breakpoint\nALTER TABLE `__new_notes` RENAME TO `notes`;\n--> statement-breakpoint\nPRAGMA foreign_keys=ON;",
      );
      const at = newDatabase(out);
      await run("migrate", WANTED, out, { at });
      expect(await run("push", WANTED, out, { at })).toContain(
        "no schema changes",
      );
    });
  });

  it("names the rebuild that loses the column, not a later one that copies it", async () => {
    const { out } = await merged([TITLE, ["body", "title"]], [REBUILT]);
    const [, , b1, a2] = await folders(out);
    expect(a2).toContain("_a2");
    expect(
      await run("migrate", MAIN, out, { at: newDatabase(out) }).catch(String),
    ).toContain(`the migration ${b1} rebuilds the table notes`);
  });

  it("names a column that only this database has", async () => {
    const { out } = await merged([REBUILT], [REBUILT]);
    await rm(join(await fileOf(out, "b1"), ".."), { recursive: true });
    const at = newDatabase(out);
    const main = join(out, "..", "main-only");
    await cp(
      join(await fileOf(out, "main"), ".."),
      join(main, "main", (await folders(out))[0]!),
      { recursive: true },
    );
    await run("migrate", MAIN, main, { at });
    execute(at, "ALTER TABLE notes ADD COLUMN byHand text");
    execute(at, "INSERT INTO notes VALUES ('1', 'b', 'kept')");
    const before = contents(at);
    expect(await run("migrate", REBUILT, out, { at }).catch(String)).toContain(
      "does not copy byHand, so byHand would be lost with the values. No migration was applied. No migration in the folder adds byHand",
    );
    expect(contents(at)).toEqual(before);
    execute(at, "ALTER TABLE notes DROP COLUMN byHand");
    await run("migrate", REBUILT, out, { at });
    expect(contents(at).rows).toEqual([{ id: "1", body: "b" }]);
  });
});

describe("migrate runs a rebuild", () => {
  /** A folder of one line of history, one migration for each schema. */
  async function line(...steps: Columns[]) {
    const out = join(await tempProject("db-rebuild"), "drizzle");
    for (const [index, columns] of steps.entries())
      await run("generate", columns, out, { name: `s${index}` });
    return out;
  }
  /** Applies a folder at once, and one migration at a time with a row from the start. */
  async function applies(out: string, last: Columns) {
    const at = newDatabase(out);
    await run("migrate", last, out, { at });
    expect(await run("push", last, out, { at })).toContain("no schema changes");
    const step = join(out, "..", `step-${randomUUID()}`);
    const slow = newDatabase(out);
    for (const [index, name] of (await folders(out)).entries()) {
      await cp(join(out, "main", name), join(step, "main", name), {
        recursive: true,
      });
      await run("migrate", last, step, { at: slow });
      if (!index)
        execute(slow, "INSERT INTO notes (id, body) VALUES ('1', 'b')");
    }
    expect(await run("push", last, out, { at: slow })).toContain(
      "no schema changes",
    );
    expect(contents(slow).rows).toHaveLength(1);
  }

  const LINE = [
    ["body!"],
    ["body!", "title"],
    // A rebuild that also drops a column and adds one.
    ["body", "note"],
    ["body!", "note", "more"],
    ["body!", "more!"],
    ["body"],
  ];

  it("that drops a column on purpose, in one line of history", async () => {
    const steps = LINE.map((step) =>
      // A NOT NULL column without a default cannot be added to a table with rows.
      step.map((column) => (column === "more!" ? "more" : column)),
    );
    await applies(await line(...steps), steps.at(-1)!);
  });

  it("without snapshots, as before", async () => {
    const out = await line(...LINE.slice(0, 3));
    for (const name of await folders(out))
      await rm(join(out, "main", name, "snapshot.json"));
    await applies(out, LINE[2]!);
  });

  it("that a branch without the snapshot it follows wrote, as before", async () => {
    const out = await line(...LINE.slice(0, 3));
    await rm(await fileOf(out, "s1", "snapshot.json"));
    await applies(out, LINE[2]!);
  });

  it("in a folder whose snapshots have no prevIds, as drizzle-kit 0.31 wrote them", async () => {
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

  it("after a merge that follows both branches", async () => {
    const root = await tempProject("db-rebuild");
    const { out } = await merged([TITLE], [["body!", "note"]]);
    // Written by hand to follow both, as `generate` does for branches it combines.
    await edit(await fileOf(out, "b1", "snapshot.json"), (json) => json);
    const ids = await Promise.all(
      ["a1", "b1"].map(
        async (name) =>
          JSON.parse(
            await readFile(await fileOf(out, name, "snapshot.json"), "utf8"),
          ).id,
      ),
    );
    const from = join(root, "from");
    await run("generate", ["body!", "title", "note"], from, { name: "from" });
    await run("generate", ["body"], from, { name: "merge" });
    const merge = join(out, "main", "29990101000000_merge");
    await cp(join(await fileOf(from, "merge"), ".."), merge, {
      recursive: true,
    });
    await edit(join(merge, "snapshot.json"), (json) =>
      JSON.stringify({ ...JSON.parse(json), prevIds: ids }),
    );
    // It drops title and note on purpose: it knew both.
    const at = newDatabase(out);
    await run("migrate", REBUILT, out, { at });
    expect(await run("push", REBUILT, out, { at })).toContain(
      "no schema changes",
    );
  });

  it("but not one whose snapshot was made to follow the other branch by hand", async () => {
    const { out, a } = await merged([TITLE], [REBUILT]);
    const { id } = JSON.parse(
      await readFile(await fileOf(out, "a1", "snapshot.json"), "utf8"),
    );
    await edit(await fileOf(out, "b1", "snapshot.json"), (json) => {
      const snapshot = JSON.parse(json);
      snapshot.prevIds.push(id);
      return JSON.stringify(snapshot);
    });
    const at = newDatabase(out);
    await run("migrate", TITLE, a, { at });
    execute(at, "INSERT INTO notes VALUES ('1', 'b', 'kept')");
    expect(await run("migrate", MAIN, out, { at }).catch(String)).toContain(
      "does not copy title",
    );
    expect(contents(at).rows).toEqual([{ id: "1", body: "b", title: "kept" }]);
  });
});
