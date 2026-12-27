import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import * as Brick from "@brickkit/core";
import {
  sqliteTable,
  text,
} from "../../core/node_modules/drizzle-orm/sqlite-core";
import { runDbCommand } from "../src/db";
import { tempProject } from "./helpers";

// Merged git branches in a folder that Brick 0.16 wrote, with a `meta/_journal.json`.
// fixtures/db-0.16-branches holds what `brick db generate` of @brickkit/cli 0.16.0
// wrote on seven branches of one git repository, from `notes (id, body!, old)`:
// - title: adds `title`; more: then adds `more`
// - nullable: rebuilds the table, as `body` drops NOT NULL
// - rebuild_drop: the same rebuild, and drops `old` on purpose
// - drop: drops `old` without a rebuild
// - rebuild_add: the same rebuild, and adds `note` and `state` (NOT NULL, default 'new')
// - rebuild_add_required: the same rebuild, and adds `note` (NOT NULL, no default)
// fixtures/db-0.16-rebuilds holds more tables, as `<name>_<step>`. In rename, rename_required
// and table, the answer to the question of drizzle-kit 0.31 was "rename".

beforeEach(Brick.resetGlobalRegistry);

const fixtures = join(import.meta.dir, "fixtures/db-0.16-branches");
const rebuilds = join(import.meta.dir, "fixtures/db-0.16-rebuilds");
const folderOf = (step: string) =>
  /_(\d|sibling)$/.test(step) ? rebuilds : fixtures;
const entry = join(import.meta.dir, "fixtures/db-app.ts");

type Step = string;

/** `brick db <command>` on an app whose `notes` has these columns; `!` is NOT NULL. */
async function run(
  command: "generate" | "migrate" | "push",
  { out, at }: { out: string; at?: string },
  columns: string[],
  merge = false,
) {
  Brick.resetGlobalRegistry();
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation(
    (...args) => void lines.push(args.join(" ")),
  );
  try {
    const notes = sqliteTable("notes", {
      id: text("id").primaryKey(),
      ...Object.fromEntries(
        columns.map((column) =>
          column.endsWith("!")
            ? [column.slice(0, -1), text(column.slice(0, -1)).notNull()]
            : [column, text(column)],
        ),
      ),
    });
    const database = Brick.Database("main", {
      sqlite: at ?? ":memory:",
      tables: { notes },
    });
    const service = Brick.Service("main", { database });
    const app = Brick.App({ services: [service], requestLogging: false });
    await runDbCommand(command, app, { entry, out, merge });
    return lines.join("\n");
  } finally {
    log.mockRestore();
  }
}

/**
 * The folder after a person resolved the conflicts of the merge: the journal
 * lists `steps`, each with its own number, or with that of `numbers`. Steps
 * with one number share a snapshot file, which holds that of the last one.
 */
async function merged(steps: Step[], numbers = steps.map((_, i) => i)) {
  const out = join(await tempProject("db-journal"), "drizzle");
  const meta = join(out, "main", "meta");
  await mkdir(meta, { recursive: true });
  const entries = steps.map((step, idx) => ({
    idx,
    version: "6",
    when: Date.UTC(2026, 0, 1, 0, 0, idx) + 345,
    tag: `${String(numbers[idx]).padStart(4, "0")}_${step}`,
    breakpoints: true,
  }));
  for (const { tag } of entries) {
    const [number, step] = [tag.slice(0, 4), tag.slice(5)];
    await copyFile(
      join(folderOf(step), `${step}.sql`),
      join(out, "main", `${tag}.sql`),
    );
    await copyFile(
      join(folderOf(step), `${step}.json`),
      join(meta, `${number}_snapshot.json`),
    );
  }
  await writeFile(
    join(meta, "_journal.json"),
    JSON.stringify({ version: "7", dialect: "sqlite", entries }),
  );
  /** A database that 0.16 migrated with the folder of one branch, with a value in every column. */
  const kept = async (...ran: Step[]) => {
    const at = join(out, "..", `${ran.join("-") || "new"}.db`);
    const db = new Database(at);
    if (ran.length)
      db.run(
        "CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)",
      );
    for (const step of ran) {
      const written = await readFile(
        join(folderOf(step), `${step}.sql`),
        "utf8",
      );
      for (const statement of written.split("--> statement-breakpoint"))
        db.run(statement);
      db.run(
        "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
        [
          createHash("sha256").update(written).digest("hex"),
          entries[steps.indexOf(step)]!.when,
        ],
      );
    }
    for (const table of ["users", "jots", "notes"]) {
      const names = db
        .query<{ name: string }, [string]>(
          "SELECT name FROM pragma_table_info(?)",
        )
        .all(table);
      if (names.length)
        db.run(
          `INSERT INTO ${table} VALUES (${names.map((it) => `'my ${it.name}'`).join(", ")})`,
        );
    }
    db.close();
    return { out, at };
  };
  return { out, meta, kept };
}

/** Everything in a database, to compare. */
const contents = (at: string) => {
  const db = new Database(at);
  const tables = db
    .query<{ name: string; sql: string }, []>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name",
    )
    .all();
  const all = tables.map((table) => ({
    ...table,
    rows: db.query(`SELECT * FROM "${table.name}"`).all(),
  }));
  db.close();
  return all;
};
const rows = (at: string) =>
  contents(at).find((it) => it.name === "notes")!.rows;
const applied = (at: string) =>
  contents(at).find((it) => it.name === "__drizzle_migrations")!.rows.length;

/** Migrating stops with every one of `reasons`, and leaves the database as it was. */
async function stops(
  database: { out: string; at: string },
  ...reasons: string[]
): Promise<string> {
  const before = contents(database.at);
  const message = await run("migrate", database, []).then(
    () => "it migrated",
    String,
  );
  for (const reason of reasons) expect(message).toContain(reason);
  expect(contents(database.at)).toEqual(before);
  return message;
}

/**
 * Does what a message says, word for word: the SQL below the line that starts
 * with `way`, on the database or in the file that the line names.
 */
async function follow(at: string, message: string, way: string) {
  const [line, ...after] = message
    .slice(message.indexOf(`\n${way}`) + 1)
    .split("\n");
  expect(line).toStartWith(way);
  const code = after
    .slice(
      0,
      after.findIndex((it) => !it.startsWith("  ") || it.startsWith("    at ")),
    )
    .map((it) => it.slice(2));
  expect(code).not.toEqual([]);
  const file = /put this in (.*?), right before the CREATE TABLE of (\w+)/.exec(
    line!,
  );
  if (file) {
    const written = await readFile(file[1]!, "utf8");
    const before = `CREATE TABLE \`${file[2]}\``;
    expect(written).toContain(before);
    await writeFile(
      file[1]!,
      written.replace(before, `${code.join("\n")}\n${before}`),
    );
    return;
  }
  const db = new Database(at);
  for (const statement of code) db.run(statement);
  db.close();
}

/** Runs SQL on a database. */
const change = (at: string, ...statements: string[]) => {
  const db = new Database(at);
  for (const statement of statements) db.run(statement);
  db.close();
};
const changeFile = async (file: string, by: (sql: string) => string) => {
  const written = await readFile(file, "utf8");
  expect(by(written)).not.toBe(written);
  await writeFile(file, by(written));
};

/** The columns of the app after the merge. */
const APP = ["body", "old", "title"];

const orders: Step[][] = [
  ["main", "title", "nullable"],
  ["main", "nullable", "title"],
];

describe("merged branches in a folder that Brick 0.16 wrote", () => {
  for (const steps of orders)
    for (const how of ["the journal", "a moved folder", "--merge"])
      it(`keeps every value through ${how}, in the order ${steps.join(", ")}`, async () => {
        const { out, kept } = await merged(steps);
        const databases = [
          { ...(await kept("main", "title")), title: "my title" },
          { ...(await kept("main", "nullable")), title: null },
          { ...(await kept("main")), title: null },
          { ...(await kept()), title: undefined },
        ];
        if (how !== "the journal") {
          const message = await run("generate", { out }, APP).catch(String);
          expect(message).toContain("cannot be combined safely");
          expect(await readdir(join(out, "main"))).not.toContain("meta");
        }
        if (how === "--merge") await run("generate", { out }, APP, true);
        for (const { title, ...database } of databases) {
          await run("migrate", database, APP);
          expect(rows(database.at)).toEqual(
            title === undefined
              ? []
              : [{ id: "my id", body: "my body", old: "my old", title }],
          );
          expect(await run("push", database, APP)).toContain(
            "no schema changes",
          );
          // Each migration once, also when it runs again.
          await run("migrate", database, APP);
          expect(applied(database.at)).toBe(how === "--merge" ? 4 : 3);
        }
      });

  it("drops a column that a branch drops on purpose", async () => {
    const own = { id: "my id", body: "my body" };
    for (const steps of [
      ["main", "title", "rebuild_drop"],
      ["main", "rebuild_drop", "title"],
    ] as Step[][]) {
      const { kept } = await merged(steps);
      const titled = await kept("main", "title");
      await run("migrate", titled, []);
      expect(rows(titled.at)).toEqual([{ ...own, title: "my title" }]);
      const main = await kept("main");
      await run("migrate", main, []);
      expect(rows(main.at)).toEqual([{ ...own, title: null }]);
    }
    // One line of history, with nothing merged.
    const { kept } = await merged(["main", "rebuild_drop"]);
    const line = await kept("main");
    await run("migrate", line, []);
    expect(rows(line.at)).toEqual([own]);
  });

  it("does not bring back a column that the other branch dropped", async () => {
    const { kept } = await merged(["main", "drop", "nullable"]);
    const database = await kept("main", "drop");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ id: "my id", body: "my body" }]);
  });
});

describe("a folder of Brick 0.16 that does not say what a rebuild knew", () => {
  for (const steps of orders)
    it(`stops when two migrations have one number, in the order ${steps.join(", ")}`, async () => {
      const { out, meta, kept } = await merged(steps, [0, 1, 1]);
      const tags = steps.slice(1).map((step) => `0001_${step}`);
      const reason = `${tags.join(" and ")} in ${join(meta, "_journal.json")} have the same number`;
      const database = await kept("main", "title");
      await stops(database, reason, "does not copy title");
      // One without a value to lose goes on, and has the column of both.
      for (const ran of [[], ["main"]]) {
        const other = await kept(...ran);
        await run("migrate", other, []);
        expect(await run("push", other, APP)).toContain("no schema changes");
      }

      // `generate` used to stop halfway, with some files moved.
      const files = async () =>
        (await readdir(join(out, "main"), { recursive: true })).sort();
      const before = await files();
      const message = await run("generate", { out }, APP).catch(String);
      expect(message).toContain(`${tags.join(" and ")} have the same number`);
      expect(await files()).toEqual(before);

      // What the message says to do.
      await rm(join(out, "main", `${tags[1]}.sql`));
      const journal = join(meta, "_journal.json");
      const text = await readFile(journal, "utf8");
      await writeFile(journal, text.replace(tags[1]!, `0002_${steps[2]}`));
      await copyFile(
        join(fixtures, `${steps[2]}.sql`),
        join(out, "main", `0002_${steps[2]}.sql`),
      );
      for (const number of [1, 2])
        await copyFile(
          join(fixtures, `${steps[number]}.json`),
          join(meta, `000${number}_snapshot.json`),
        );
      await run("migrate", database, []);
      expect(rows(database.at)).toEqual([
        { id: "my id", body: "my body", old: "my old", title: "my title" },
      ]);
    });

  it("stops at a rebuild that follows one of two migrations with one number", async () => {
    const { meta, kept } = await merged(
      ["main", "nullable", "title", "rebuild_drop"],
      [0, 1, 1, 2],
    );
    const read = async (file: string) =>
      JSON.parse(await readFile(file, "utf8"));
    const { id } = await read(join(fixtures, "title.json"));
    const file = join(meta, "0002_snapshot.json");
    await writeFile(
      file,
      JSON.stringify({ ...(await read(file)), prevId: id }),
    );
    await stops(
      await kept("main", "nullable", "title"),
      "_rebuild_drop rebuilds notes",
      "0001_nullable and 0001_title in",
    );
  });

  it("keeps an index that no one had before two migrations with one number", async () => {
    const { kept } = await merged(["main", "nullable", "title"], [0, 1, 1]);
    const database = await kept("main");
    change(database.at, "CREATE INDEX on_body ON notes (body)");
    await run("migrate", database, []);
    const db = new Database(database.at);
    expect(
      db.query("SELECT name FROM sqlite_master WHERE name = 'on_body'").all(),
    ).toHaveLength(1);
    db.close();
  });

  it("migrates a new database with one number twice, when a column goes on purpose", async () => {
    const { kept } = await merged(["main", "rebuild_drop", "title"], [0, 1, 1]);
    const empty = await kept();
    await run("migrate", empty, []);
    expect(await run("push", empty, ["body", "title"])).toContain(
      "no schema changes",
    );
  });

  it("says which index goes when a snapshot is missing", async () => {
    const { meta, kept } = await merged(["main", "nullable"]);
    await rm(join(meta, "0001_snapshot.json"));
    const database = await kept("main");
    const db = new Database(database.at);
    db.run("CREATE INDEX on_body ON notes (body)");
    db.close();
    expect(await run("migrate", database, [])).toContain(
      "drops the index on_body",
    );
    expect(rows(database.at)).toEqual([
      { id: "my id", body: "my body", old: "my old" },
    ]);
  });

  it("goes on with one number twice, when the rebuild copies every column", async () => {
    const { kept } = await merged(["main", "nullable", "title"], [0, 1, 1]);
    const database = await kept("main");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([
      { id: "my id", body: "my body", old: "my old", title: null },
    ]);
  });

  it("stops when the snapshot of the rebuild, or the one it follows, is missing", async () => {
    for (const lost of ["0000", "0002"])
      for (const moved of [false, true]) {
        const { out, meta, kept } = await merged(["main", "title", "nullable"]);
        const database = await kept("main", "title");
        await rm(join(meta, `${lost}_snapshot.json`));
        // It moves the folder, and can stop after that.
        if (moved) await run("generate", { out }, APP).catch(String);
        await stops(database, "does not copy title", "is missing in");
        if (moved) continue;
        // What the message says, when the column should go.
        const db = new Database(database.at);
        db.run('ALTER TABLE "notes" DROP COLUMN "title"');
        db.close();
        await run("migrate", database, []);
        expect(rows(database.at)).toEqual([
          { id: "my id", body: "my body", old: "my old" },
        ]);
      }
  });

  it("migrates without snapshots when the column that goes holds no value", async () => {
    const { meta, kept } = await merged(["main", "rebuild_drop"]);
    for (const number of ["0000", "0001"])
      await rm(join(meta, `${number}_snapshot.json`));
    const empty = await kept();
    expect(await run("migrate", empty, [])).toContain(
      "drops old, with the values that an earlier migration gave it, if any",
    );
    expect(await run("push", empty, ["body"])).toContain("no schema changes");
    await stops(await kept("main"), "does not copy old");
  });

  it("makes up no value for a column that the other branch dropped", async () => {
    // 0.16 wrote the copy with double quotes, where SQLite reads a missing name as a text.
    const { kept } = await merged(["main", "drop", "nullable"], [0, 1, 1]);
    const database = await kept("main", "drop");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([
      { id: "my id", body: "my body", old: null },
    ]);
  });

  it("stops when a folder that was moved halfway has the snapshot of another migration", async () => {
    // `more` follows `title`, so the rebuild seems to know `title` and to drop it.
    const { out, meta, kept } = await merged([
      "main",
      "title",
      "more",
      "nullable",
    ]);
    const database = await kept("main", "title", "more");
    await rm(join(meta, "0002_snapshot.json"));
    await copyFile(
      join(fixtures, "more.json"),
      join(meta, "0003_snapshot.json"),
    );
    await run("generate", { out }, APP).catch(String);
    await stops(
      database,
      "does not copy title",
      "_more/snapshot.json from git",
    );
  });
});

describe("a rebuild of Brick 0.16 that also adds a column", () => {
  // 0.16 wrote the new column in the copy too: SELECT "id", "body", "old", "note" FROM `notes`.
  const own = { id: "my id", body: "my body", old: "my old" };

  for (const moved of [false, true])
    it(`gives old rows its default or NULL, in ${moved ? "a moved folder" : "a journal"}`, async () => {
      const { out, kept } = await merged(["main", "rebuild_add"]);
      const database = await kept("main");
      const empty = await kept();
      const done = await kept("main", "rebuild_add");
      if (moved)
        await run("generate", { out }, ["body", "old", "note", "state"]).catch(
          String,
        );
      await run("migrate", database, []);
      expect(rows(database.at)).toMatchObject([
        { ...own, note: null, state: "new" },
      ]);
      await run("migrate", empty, []);
      expect(rows(empty.at)).toEqual([]);

      // A migration that ran does not run again, and changes no value that it wrote before.
      const db = new Database(done.at);
      db.run("UPDATE notes SET note = 'note', state = 'state'");
      db.close();
      await run("migrate", done, []);
      expect(rows(done.at)).toMatchObject([
        { ...own, note: "note", state: "state" },
      ]);
    });

  it("keeps the column of the other branch too", async () => {
    for (const steps of [
      ["main", "title", "rebuild_add"],
      ["main", "rebuild_add", "title"],
    ] as Step[][]) {
      const { kept } = await merged(steps);
      const database = await kept("main", "title");
      await run("migrate", database, []);
      expect(rows(database.at)).toEqual([
        { ...own, title: "my title", note: null, state: "new" },
      ]);
    }
  });

  it("stops for a NOT NULL column without a default when the table has rows", async () => {
    const { kept } = await merged(["main", "rebuild_add_required"]);
    const database = await kept("main");
    const message = await stops(database, "NOT NULL and has no default");
    await follow(database.at, message, "Give the old rows a value.");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ ...own, note: "a value" }]);
    const empty = await kept();
    await run("migrate", empty, []);
    expect(rows(empty.at)).toEqual([]);
  });

  it("gives NULL when somebody dropped a column by hand that the rebuild knew", async () => {
    const { kept } = await merged(["main", "nullable"]);
    const database = await kept("main");
    change(database.at, "ALTER TABLE notes DROP COLUMN old");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ ...own, old: null }]);
  });

  it("asks for a value for each row of a UNIQUE or a required reference", async () => {
    for (const [name, column, value, hint] of [
      ["unique", "slug", "a value", "that no other row has"],
      ["reference", "owner", "my id", "that users has"],
    ] as const) {
      const { kept } = await merged([`${name}_0`, `${name}_1`]);
      const database = await kept(`${name}_0`);
      const way = "Give the old rows a value.";
      const message = await stops(database, hint);
      await follow(
        database.at,
        message.replaceAll("'a value'", `'${value}'`),
        way,
      );
      await run("migrate", database, []);
      expect(rows(database.at)).toEqual([
        { id: "my id", body: "my body", [column]: value },
      ]);
    }
  });

  it("puts the SQL in the migration when an earlier one renames the table first", async () => {
    const { out, kept } = await merged(["table_0", "table_1", "table_2"]);
    const database = await kept("table_0");
    const file = join(out, "main", "0002_table_2.sql");
    const message = await stops(database, `put this in ${file}`);
    await follow(database.at, message, "Give the old rows a value.");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([
      { id: "my id", body: "my body", note: "a value" },
    ]);
  });

  it("does not stop a new database whose rows come from the migrations", async () => {
    for (const steps of [
      ["main", "rebuild_add_required"],
      ["rename_0", "rename_1"],
      ["rename_required_0", "rename_required_1"],
    ]) {
      const { out, kept } = await merged(steps);
      await changeFile(
        join(out, "main", `0000_${steps[0]}.sql`),
        (sql) =>
          `${sql}\n--> statement-breakpoint\nINSERT INTO notes VALUES ('seed', 'b', 'c');`,
      );
      const empty = await kept();
      await run("migrate", empty, []);
      expect(rows(empty.at)).toMatchObject([{ id: "seed", body: "b" }]);
    }
  });

  it("gives each row of a new database its own value in a UNIQUE column", async () => {
    const { out, kept } = await merged(["unique_0", "unique_1"]);
    await changeFile(
      join(out, "main", "0000_unique_0.sql"),
      (sql) =>
        `${sql}\n--> statement-breakpoint\nINSERT INTO notes VALUES ('a', 'b'), ('c', 'd');`,
    );
    const empty = await kept();
    await run("migrate", empty, []);
    expect(rows(empty.at)).toEqual([
      { id: "a", body: "b", slug: "1" },
      { id: "c", body: "d", slug: "2" },
    ]);
  });

  it("replaces every column of a table", async () => {
    const { kept } = await merged(["replace_0", "replace_1"]);
    const empty = await kept();
    await run("migrate", empty, []);
    expect(rows(empty.at)).toEqual([]);
    const without = await kept("replace_0");
    change(without.at, "DELETE FROM notes");
    await run("migrate", without, []);
    expect(rows(without.at)).toEqual([]);
  });

  it("stops before it replaces a primary key that has values", async () => {
    for (const [way, id] of [
      ["If token was renamed to id", "my token"],
      ["If token goes on purpose", "a value"],
    ] as const) {
      const { kept } = await merged(["replace_0", "replace_1"]);
      const database = await kept("replace_0");
      await follow(database.at, await stops(database, "leaves out token"), way);
      await run("migrate", database, []);
      expect(rows(database.at)).toEqual([{ id }]);
    }
  });

  it("keeps the number of rows when no value of a table stays", async () => {
    const { kept } = await merged(["numbered_0", "numbered_1"]);
    const database = await kept("numbered_0");
    change(
      database.at,
      "UPDATE notes SET a = NULL",
      "INSERT INTO notes VALUES (NULL)",
    );
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ n: 1 }, { n: 2 }]);
  });
});

describe("a column rename that drizzle-kit 0.31 left out of a rebuild", () => {
  for (const name of ["rename", "rename_required"])
    it(`stops before the values go, and both ways on work, for ${name}`, async () => {
      for (const [way, heading] of [
        ["If title was renamed to heading", "my title"],
        ["If title goes on purpose", name === "rename" ? null : "a value"],
      ] as const) {
        const { kept } = await merged([`${name}_0`, `${name}_1`]);
        const database = await kept(`${name}_0`);
        const message = await stops(
          database,
          "adds heading and leaves out title",
        );
        await follow(database.at, message, way);
        await run("migrate", database, []);
        expect(rows(database.at)).toEqual([
          { id: "my id", body: "my body", heading },
        ]);
      }
    });

  it("keeps the default of the new column in the SQL that it prints", async () => {
    const { out, kept } = await merged(["rename_0", "rename_1"]);
    await changeFile(join(out, "main", "0001_rename_1.sql"), (sql) =>
      sql.replace("`heading` text", "`heading` text DEFAULT 'none'"),
    );
    const database = await kept("rename_0");
    const message = await stops(database, "leaves out title");
    await follow(database.at, message, "If title goes on purpose");
    await run("migrate", database, []);
    expect(rows(database.at)).toMatchObject([{ heading: "none" }]);
  });

  it("goes on when the column that goes has no value", async () => {
    const { kept } = await merged(["rename_0", "rename_1"]);
    const database = await kept("rename_0");
    change(database.at, "UPDATE notes SET title = NULL");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([
      { id: "my id", body: "my body", heading: null },
    ]);
  });

  it("names the rename also when the snapshot is missing", async () => {
    const { meta, kept } = await merged(["rename_0", "rename_1"]);
    await rm(join(meta, "0001_snapshot.json"));
    const database = await kept("rename_0");
    const message = await stops(database, "does not copy title");
    await follow(database.at, message, "If title was renamed to heading");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([
      { id: "my id", body: "my body", heading: "my title" },
    ]);
  });
});

describe("a copy of a rebuild that somebody changed", () => {
  const COPY = /INSERT INTO `__new_notes`[^;]*;/;
  /** The folder with its last migration changed, moved or not. */
  const edited = async (steps: Step[], copy: string, moved = false) => {
    const folder = await merged(steps);
    await changeFile(join(folder.out, "main", `0001_${steps[1]}.sql`), (sql) =>
      sql.replace(COPY, copy),
    );
    if (moved) await run("generate", { out: folder.out }, []).catch(String);
    return folder;
  };

  for (const moved of [false, true])
    it(`runs as it is with a JOIN, a subquery or a text, in ${moved ? "a moved folder" : "a journal"}`, async () => {
      const into = 'INSERT INTO `__new_notes`("id", "body", "owner")';
      for (const copy of [
        `${into} SELECT "notes"."id", "notes"."body", "users"."id" FROM \`notes\` LEFT JOIN "users" ON true;`,
        `${into} SELECT "notes"."id", "body", "owner" FROM \`notes\` JOIN (SELECT "id" AS "owner" FROM "users") ON true;`,
        `${into} SELECT "id", "body", (SELECT "id" FROM "users") FROM \`notes\`;`,
      ]) {
        const { kept } = await edited(
          ["reference_0", "reference_1"],
          copy,
          moved,
        );
        const database = await kept("reference_0");
        // The migration that `generate` adds for this test's empty app is not part of it.
        const names = (await readdir(join(database.out, "main"))).sort();
        if (moved)
          for (const extra of names.slice(2))
            await rm(join(database.out, "main", extra), { recursive: true });
        await run("migrate", database, []);
        expect(rows(database.at)).toEqual([
          { id: "my id", body: "my body", owner: "my id" },
        ]);
      }
      const { out, kept } = await edited(
        ["main", "rebuild_add_required"],
        `INSERT INTO \`__new_notes\`("id", "body", "old", "note") SELECT "id", trim("body"), "old", 'see "note", (or not)' AS "note" FROM \`notes\`;`,
        moved,
      );
      if (moved)
        for (const extra of (await readdir(join(out, "main"))).sort().slice(2))
          await rm(join(out, "main", extra), { recursive: true });
      const database = await kept("main");
      await run("migrate", database, []);
      expect(rows(database.at)).toMatchObject([
        { body: "my body", note: 'see "note", (or not)' },
      ]);
    });

  it("stops when it reads a column that is gone as a text", async () => {
    // The person left the new column in the copy.
    const left = await edited(
      ["main", "rebuild_add_required"],
      `INSERT INTO \`__new_notes\`("id", "body", "old", "note") SELECT "id", trim("body"), "old", "note" FROM \`notes\`;`,
    );
    await stops(await left.kept("main"), 'copies "note"');
    // The person wrote the rename, and another branch dropped the column.
    const folder = await merged(["rename_0", "rename_sibling", "rename_1"]);
    await changeFile(join(folder.out, "main", "0002_rename_1.sql"), (sql) =>
      sql.replace('"heading" FROM', '"title" FROM'),
    );
    await stops(
      await folder.kept("rename_0", "rename_sibling"),
      'copies "title"',
    );
    // Where the column is still there, the copy is right.
    const right = await edited(
      ["rename_0", "rename_1"],
      `INSERT INTO \`__new_notes\`("id", "body", "heading") SELECT "id", "body", "title" FROM \`notes\`;`,
    );
    // Also when no snapshot says that the rebuild knew the column.
    await rm(join(right.meta, "0001_snapshot.json"));
    const database = await right.kept("rename_0");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([
      { id: "my id", body: "my body", heading: "my title" },
    ]);
  });
});

describe("a rebuild that follows a missing snapshot", () => {
  it("says how to go on in a folder that was never merged", async () => {
    const { meta, kept } = await merged(["main", "rebuild_drop"]);
    const lost = join(meta, "0001_snapshot.json");
    await rm(lost);
    const database = await kept("main");
    const message = await stops(
      database,
      "does not copy old",
      `Restore ${lost} from git`,
      `git log --all -- ${lost}`,
      "only for a folder in which you never merged two git branches",
      "nobody changed with `brick db push` or by hand",
    );
    await follow(database.at, message, "If old goes on purpose");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ id: "my id", body: "my body" }]);
  });

  it("says how to drop a NOT NULL column that has an index", async () => {
    const { meta, kept } = await merged(["main", "rebuild_drop"]);
    await rm(join(meta, "0001_snapshot.json"));
    const database = await kept("main");
    change(
      database.at,
      "ALTER TABLE notes ADD COLUMN hand text NOT NULL DEFAULT 'x'",
      "CREATE INDEX on_hand ON notes (hand)",
      "UPDATE notes SET old = NULL",
    );
    const message = await stops(database, "does not copy hand");
    await follow(database.at, message, "If hand goes on purpose");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ id: "my id", body: "my body" }]);
  });

  it("keeps a column that it adds again", async () => {
    const { out, meta, kept } = await merged(["main", "drop", "nullable"]);
    await rm(join(meta, "0002_snapshot.json"));
    await run("generate", { out }, ["body", "old"]).catch(String);
    const empty = await kept();
    await run("migrate", empty, []);
    expect(await run("push", empty, ["body", "old"])).toContain(
      "no schema changes",
    );
    const database = await kept("main", "drop");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([
      { id: "my id", body: "my body", old: null },
    ]);
  });

  it("names the lost snapshot, not two older migrations with one number", async () => {
    const { meta, kept } = await merged(
      ["main", "nullable", "title", "rebuild_drop"],
      [0, 1, 1, 2],
    );
    const lost = join(meta, "0002_snapshot.json");
    await rm(lost);
    await stops(
      await kept("main", "nullable", "title"),
      `Restore ${lost} from git`,
    );
  });

  it("prints no SQL that SQLite refuses for a primary key", async () => {
    const { meta, kept } = await merged(["replace_0", "replace_1"]);
    await rm(join(meta, "0001_snapshot.json"));
    const message = await stops(
      await kept("replace_0"),
      "restore the snapshot",
    );
    expect(message).not.toContain("DROP COLUMN");
  });

  it("names the old place of a snapshot that a moved folder lacks", async () => {
    const { out, meta, kept } = await merged(["main", "title", "nullable"]);
    await rm(join(meta, "0002_snapshot.json"));
    await run("generate", { out }, APP).catch(String);
    await stops(await kept("main", "title"), `snapshot.json ${meta}`);
  });
});

describe("generate on merged branches of Brick 0.16", () => {
  it("sees two branches that each wrote a first migration", async () => {
    const { out, meta } = await merged(["main", "title"]);
    const file = join(meta, "0001_snapshot.json");
    await changeFile(file, (json) =>
      json.replace(
        /"prevId": "[^"]+"/,
        '"prevId": "00000000-0000-0000-0000-000000000000"',
      ),
    );
    const message = await run("generate", { out }, APP).catch(String);
    expect(message).toContain("two git branches with migrations were merged");
  });

  it("names the missing snapshot that two branches started from", async () => {
    const { out, meta } = await merged(["main", "title", "nullable"]);
    await rm(join(meta, "0000_snapshot.json"));
    const message = await run("generate", { out }, APP).catch(String);
    expect(message).toContain("follows a snapshot that is missing");
    // All three: a branch without the `CREATE TABLE` before it could not run.
    expect(message).toMatch(/delete \d+_main, \d+_title, \d+_nullable and run/);
  });

  it("does not follow the other branch when its own first snapshot is missing", async () => {
    // `more` follows `title`, which is lost, and the other branch is between them.
    const { out, meta } = await merged(["main", "title", "nullable", "more"]);
    await rm(join(meta, "0001_snapshot.json"));
    const message = await run("generate", { out }, APP).catch(String);
    expect(message).toMatch(/_more follows a snapshot that is missing/);
  });

  it("goes on without a snapshot in the middle, when nothing was merged", async () => {
    const { out, meta } = await merged(["main", "title", "more"]);
    await rm(join(meta, "0001_snapshot.json"));
    expect(
      await run("generate", { out }, ["body!", "old", "title", "more"]),
    ).toContain("no schema changes");
  });
});
