import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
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
// fixtures/db-0.16-rebuilds holds more tables, as `<name>_<step>`.

beforeEach(Brick.resetGlobalRegistry);

const fixtures = join(import.meta.dir, "fixtures/db-0.16-branches");
const rebuilds = join(import.meta.dir, "fixtures/db-0.16-rebuilds");
const folderOf = (step: string) => (/_\d$/.test(step) ? rebuilds : fixtures);
const entry = join(import.meta.dir, "fixtures/db-app.ts");

type Step = string;

/** `brick db <command>` on an app whose `notes` has these columns; `!` is NOT NULL. */
async function run(
  command: "generate" | "migrate" | "push",
  { out, at }: { out: string; at?: string },
  columns: string[],
  merge = false,
  /** What it prints, also when it fails. */
  lines: string[] = [],
) {
  Brick.resetGlobalRegistry();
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
async function merged(
  steps: Step[],
  numbers = steps.map((_, i) => i),
  /** The SQL of steps that a person wrote, by name. */
  own: Record<string, string> = {},
) {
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
  let last = "";
  for (const { tag } of entries) {
    const [number, step] = [tag.slice(0, 4), tag.slice(5)];
    const snapshot = join(meta, `${number}_snapshot.json`);
    if (own[step] !== undefined) {
      // As `drizzle-kit generate --custom` leaves it: the schema stays.
      const { id, ...schema } = JSON.parse(await readFile(last, "utf8"));
      await writeFile(join(out, "main", `${tag}.sql`), own[step]);
      await writeFile(
        snapshot,
        JSON.stringify({ ...schema, id: randomUUID(), prevId: id }),
      );
    } else {
      await copyFile(
        join(folderOf(step), `${step}.sql`),
        join(out, "main", `${tag}.sql`),
      );
      await copyFile(join(folderOf(step), `${step}.json`), snapshot);
    }
    last = snapshot;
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
      const written =
        own[step] ??
        (await readFile(join(folderOf(step), `${step}.sql`), "utf8"));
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

/** Does what a message says, word for word: it ends the copy in the file with the comment. */
async function settle(message: string) {
  // Never a statement to run on the database.
  expect(message).not.toMatch(/ALTER TABLE|UPDATE |DROP |RENAME/);
  const [, file, end] =
    /of the copy in (.+), and migrate again: (FROM .*;)$/m.exec(message)!;
  await changeFile(file!, (sql) => sql.replace(/FROM `notes`;/, end!));
}

/** A folder with the first step alone. */
const only = async (step: Step) => (await merged([step])).out;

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
      if (steps[2] === "title") {
        // The database ran `title` first, so the rebuild before it cannot drop it on purpose.
        const copied = { out, at: `${database.at}.copy` };
        await copyFile(database.at, copied.at);
        await run("migrate", copied, []);
        expect(rows(copied.at)).toMatchObject([{ title: "my title" }]);
      } else
        await stops(
          database,
          reason,
          "rebuilds notes without these columns: title",
          "Give each its own number",
        );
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
      const values = [
        { id: "my id", body: "my body", old: "my old", title: "my title" },
      ];
      expect(rows(database.at)).toEqual(values);
      expect(await run("generate", { out }, APP).catch(String)).toContain(
        "two git branches with migrations were merged",
      );
      await run("generate", { out }, APP, true);
      await run("migrate", database, []);
      expect(rows(database.at)).toEqual(values);
      expect(await run("push", database, APP)).toContain("no schema changes");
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

  it("migrates a new database with one number twice, when a column goes on purpose", async () => {
    const { kept } = await merged(["main", "rebuild_drop", "title"], [0, 1, 1]);
    const empty = await kept();
    await run("migrate", empty, []);
    expect(await run("push", empty, ["body", "title"])).toContain(
      "no schema changes",
    );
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
        await stops(
          database,
          "rebuilds notes without these columns: title",
          "is missing",
        );
        if (moved) continue;
        // What the message says, when the column should go.
        await settle(
          await stops(database, "rebuilds notes without these columns: title"),
        );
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
      "rebuilds notes without old (no values in this database)",
    );
    expect(await run("push", empty, ["body"])).toContain("no schema changes");
    await stops(
      await kept("main"),
      "rebuilds notes without these columns: old",
    );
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
      "rebuilds notes without these columns: title",
      "_more/snapshot.json is missing. Restore it from git",
    );
  });
});

describe("a rebuild of Brick 0.16 that also adds a column", () => {
  const own = { id: "my id", body: "my body", old: "my old" };

  it("keeps the column of the other branch, and warns of the new ones", async () => {
    for (const steps of [
      ["main", "title", "rebuild_add"],
      ["main", "rebuild_add", "title"],
    ]) {
      const { out, kept } = await merged(steps);
      const database = await kept("main", "title");
      const log = await run("migrate", database, []);
      const file = `000${steps.indexOf("rebuild_add")}_rebuild_add.sql`;
      expect(log).toContain(
        `${join(out, "main", file)} copies "note", "state" to notes`,
      );
      // As the SQL says: https://github.com/get-brickkit/brick/issues/434
      expect(rows(database.at)).toEqual([
        { ...own, title: "my title", note: "note", state: "state" },
      ]);
    }
  });

  it("warns only when the table has rows, and the copy is as 0.16 wrote it", async () => {
    const { out, kept } = await merged(["main", "rebuild_add"]);
    expect(await run("migrate", await kept(), [])).not.toContain("copies");
    await changeFile(join(out, "main", "0001_rebuild_add.sql"), (sql) =>
      sql.replace('"note", "state" FROM', "NULL, 'new' FROM"),
    );
    const database = await kept("main");
    expect(await run("migrate", database, [])).not.toContain("copies");
    expect(rows(database.at)).toEqual([{ ...own, note: null, state: "new" }]);
    const none = await merged(["main", "nullable"]);
    expect(await run("migrate", await none.kept("main"), [])).not.toContain(
      "copies",
    );
  });

  it("writes no generated column, which SQLite refuses", async () => {
    const { kept } = await merged(["generated_0", "generated_1"]);
    const database = await kept();
    await run("migrate", { ...database, out: await only("generated_0") }, []);
    change(database.at, "INSERT INTO notes (id, body) VALUES ('1', 'b')");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ id: "1", body: "b", up: "B" }]);
  });
});

describe("a folder without a merge gives what its plain SQL gives", () => {
  /** Runs the SQL of the files as it is, as Brick 0.19 did. */
  const plainly = async (
    { out, at }: { out: string; at: string },
    skip: number,
  ) => {
    const files = (await readdir(join(out, "main")))
      .filter((it) => it.endsWith(".sql"))
      .sort();
    for (const file of files.slice(skip)) {
      const sql = await readFile(join(out, "main", file), "utf8");
      change(at, ...sql.split("--> statement-breakpoint"));
    }
  };
  const data = (at: string) =>
    contents(at).filter((it) => it.name !== "__drizzle_migrations");

  const after = (sql: string) => (written: string) =>
    written.replace(
      /(INSERT INTO `__new_[^;]*;)/,
      `$1\n--> statement-breakpoint\n${sql}`,
    );
  const seeded = (sql: string) => (written: string) =>
    `${written}\n--> statement-breakpoint\n${sql}`;
  const copy = (sql: string) => (written: string) =>
    written.replace(/SELECT [^;]* FROM `notes`;/, sql);

  interface Folder {
    steps: Step[];
    /** What a person changed in the SQL of a step. */
    change?: Record<string, (sql: string) => string>;
    own?: Record<string, string>;
    /** The steps that the database ran; none for a new one. */
    ran?: Step[];
    /** SQL for the database before it migrates. */
    prepare?: string;
    /** The rows that a person wants. */
    rows: Record<string, unknown>[];
    /** The columns that `generate` names when it moves the folder: it cannot tell a repair. */
    named?: string;
  }
  const row = { id: "my id", body: "my body" };
  const FOLDERS: Record<string, Folder> = {
    "a rename that a person repairs after the copy": {
      steps: ["rename_0", "rename_1"],
      change: {
        rename_1: after(
          "UPDATE `__new_notes` SET `heading` = (SELECT `title` FROM `notes` WHERE `notes`.`id` = `__new_notes`.`id`);",
        ),
      },
      ran: ["rename_0"],
      rows: [{ ...row, heading: "my title" }],
      named: '"heading"',
    },
    "the same repair in double quotes": {
      steps: ["rename_0", "rename_1"],
      change: {
        rename_1: after(
          'UPDATE "__new_notes" SET "heading" = (SELECT "title" FROM "notes" WHERE "notes"."id" = "__new_notes"."id");',
        ),
      },
      ran: ["rename_0"],
      rows: [{ ...row, heading: "my title" }],
      named: '"heading"',
    },
    "a backfill in the same file": {
      steps: ["unique_0", "unique_1"],
      change: { unique_1: after("UPDATE __new_notes SET slug = lower(body);") },
      ran: ["unique_0"],
      rows: [{ ...row, slug: "my body" }],
      named: '"slug"',
    },
    "a backfill in the next migration": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: { fill: "UPDATE notes SET note = lower(body);" },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
      named: '"note"',
    },
    "a repair that looks for the wrong value": {
      steps: ["main", "rebuild_add", "fill"],
      own: {
        fill: "UPDATE notes SET note = NULL, state = 'new' WHERE note = 'note';",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: null, state: "new" }],
      named: '"note", "state"',
    },
    "a backfill after the table got another name": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "ALTER TABLE `notes` RENAME TO `pages`;--> statement-breakpoint\nUPDATE pages SET note = lower(body);--> statement-breakpoint\nALTER TABLE `pages` RENAME TO `notes`;",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
      named: '"note"',
    },
    "a backfill with a WITH and a list of columns": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "WITH it AS (SELECT id AS i, body AS b FROM notes) UPDATE notes SET (old, note) = (SELECT 'o', b FROM it WHERE i = notes.id);",
      },
      ran: ["main"],
      rows: [{ ...row, old: "o", note: "my body" }],
      named: '"note"',
    },
    "a backfill that replaces each row": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "INSERT OR REPLACE INTO notes (id, body, old, note) SELECT id, body, old, lower(body) FROM notes;",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
      named: '"note"',
    },
    "a repair with an UPDATE ... FROM": {
      steps: ["rename_0", "rename_1"],
      change: {
        rename_1: after(
          "UPDATE __new_notes SET heading = n.title FROM notes AS n WHERE n.id = __new_notes.id;",
        ),
      },
      ran: ["rename_0"],
      rows: [{ ...row, heading: "my title" }],
      named: '"heading"',
    },
    "a copy with a comment that has a comma": {
      steps: ["rename_0", "rename_1"],
      change: {
        rename_1: copy(
          'SELECT "id", /* trimmed, once */ trim("body"), "title" FROM `notes`;',
        ),
      },
      ran: ["rename_0"],
      rows: [{ ...row, heading: "my title" }],
    },
    "a backfill of some rows that are all there": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "UPDATE notes SET note = lower(body) WHERE body IS NOT NULL;",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
      named: '"note"',
    },
    "a backfill in two parts": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "UPDATE notes SET note = 'a' WHERE old = 'my old';--> statement-breakpoint\nUPDATE notes SET note = 'b' WHERE old IS NOT 'my old';",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "a" }],
      named: '"note"',
    },
    "a backfill that a second statement works on": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "UPDATE notes SET note = body;--> statement-breakpoint\nUPDATE notes SET note = upper(note);--> statement-breakpoint\nUPDATE notes SET note = CASE WHEN note = 'note' THEN 'x' ELSE note END;",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "MY BODY" }],
      named: '"note"',
    },
    "a backfill from a table with the same column": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "CREATE TABLE legacy (id text, note text);--> statement-breakpoint\nINSERT INTO legacy VALUES ('my id', 'real');--> statement-breakpoint\nUPDATE notes SET note = (SELECT note FROM legacy WHERE legacy.id = notes.id);",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "real" }],
      named: '"note"',
    },
    "a backfill with a FROM and the same column": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "CREATE TABLE legacy (id text, note text);--> statement-breakpoint\nINSERT INTO legacy VALUES ('my id', 'real');--> statement-breakpoint\nUPDATE notes SET note = legacy.note FROM legacy WHERE legacy.id = notes.id;",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "real" }],
      named: '"note"',
    },
    "a backfill with a condition on the new column": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "UPDATE notes SET note = lower(body) WHERE note NOT LIKE '%-%';",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
      named: '"note"',
    },
    "a new column that the next migration makes NOT NULL": {
      steps: ["strict_0", "strict_1", "strict_2"],
      ran: ["strict_0"],
      rows: [{ ...row, note: "note" }],
      named: '"note"',
    },
    "the same in a new database with a row": {
      steps: ["strict_0", "strict_1", "strict_2"],
      change: { strict_0: seeded("INSERT INTO notes VALUES ('s', 'b');") },
      rows: [{ id: "s", body: "b", note: "note" }],
      named: '"note"',
    },
    "two renames": {
      steps: ["two_renames_0", "two_renames_1"],
      ran: ["two_renames_0"],
      rows: [{ ...row, c: "c", d: "d" }],
      named: '"c", "d"',
    },
    "two renames of which one is settled, with no values in the other column": {
      steps: ["two_renames_0", "two_renames_1"],
      change: {
        two_renames_1: copy('SELECT "id", "body", `a`, NULL FROM `notes`;'),
      },
      ran: ["two_renames_0"],
      prepare: "UPDATE notes SET b = NULL",
      rows: [{ ...row, c: "my a", d: null }],
    },
    "a value that is the name of its column": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: { fill: "UPDATE notes SET note = 'note';" },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "note" }],
      named: '"note"',
    },
    "a trigger that fills the new column": {
      steps: ["unique_0", "unique_1"],
      change: {
        unique_1: (sql) =>
          sql.replace(
            "INSERT INTO `__new_",
            "CREATE TRIGGER fill AFTER INSERT ON `__new_notes` BEGIN UPDATE `__new_notes` SET slug = lower(new.body) WHERE id = new.id; END;\n--> statement-breakpoint\nINSERT INTO `__new_",
          ),
      },
      ran: ["unique_0"],
      rows: [{ ...row, slug: "my body" }],
      named: '"slug"',
    },
    "a new NOT NULL column that a later migration drops": {
      steps: ["main", "rebuild_add_required", "gone"],
      own: { gone: "ALTER TABLE `notes` DROP COLUMN `note`;" },
      ran: ["main"],
      rows: [{ ...row, old: "my old" }],
      named: '"note"',
    },
    "a hand-written rebuild that fills the new column": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: 'CREATE TABLE `__new_notes` (`id` text PRIMARY KEY NOT NULL, `body` text, `old` text, `note` text NOT NULL);--> statement-breakpoint\nINSERT INTO `__new_notes`("id", "body", "old", "note") SELECT "id", "body", "old", lower("body") FROM `notes`;--> statement-breakpoint\nDROP TABLE `notes`;--> statement-breakpoint\nALTER TABLE `__new_notes` RENAME TO `notes`;',
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
      named: '"note"',
    },
    "a backfill of main.notes": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: { fill: "UPDATE main.notes SET note = lower(body);" },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
      named: '"note"',
    },
    "a real value that is the name of its column": {
      steps: ["rename_0", "rename_1"],
      change: { rename_1: copy('SELECT "id", "body", `title` FROM `notes`;') },
      ran: ["rename_0"],
      prepare: "UPDATE notes SET title = 'heading'",
      rows: [{ ...row, heading: "heading" }],
    },
    "SQL that only changes the wrong text": {
      steps: ["rename_0", "rename_1", "by_hand"],
      own: {
        by_hand:
          "DELETE FROM notes WHERE id = 'zz';--> statement-breakpoint\nUPDATE notes SET heading = upper(heading);",
      },
      ran: ["rename_0"],
      rows: [{ ...row, heading: "HEADING" }],
      named: '"heading"',
    },
    "a table that a later migration drops": {
      steps: ["rename_0", "rename_1", "by_hand"],
      own: {
        by_hand:
          "DROP TABLE notes;--> statement-breakpoint\nCREATE TABLE notes (id text);",
      },
      ran: ["rename_0"],
      rows: [],
      named: '"heading"',
    },
    "a column that a person adds in an earlier migration": {
      steps: ["rename_0", "by_hand", "rename_1"],
      own: {
        by_hand:
          "ALTER TABLE `notes` ADD `heading` text;--> statement-breakpoint\nUPDATE notes SET heading = title;",
      },
      ran: ["rename_0"],
      rows: [{ ...row, heading: "my title" }],
    },
    "a column that a person adds before the copy": {
      steps: ["rename_0", "rename_1"],
      change: {
        rename_1: (sql) =>
          `ALTER TABLE \`notes\` RENAME COLUMN "title" TO "heading";\n--> statement-breakpoint\n${sql}`,
      },
      ran: ["rename_0"],
      rows: [{ ...row, heading: "my title" }],
    },
    "a table that a later migration empties": {
      steps: ["rename_0", "rename_1", "clear"],
      own: { clear: "DELETE FROM notes;" },
      ran: ["rename_0"],
      rows: [],
      named: '"heading"',
    },
    "a CHECK on a row of a new database": {
      steps: ["checked_0", "checked_1"],
      change: { checked_0: seeded("INSERT INTO notes VALUES ('s', 'b');") },
      rows: [{ id: "s", body: "b", price: "price" }],
      named: '"price"',
    },
    "a row of a new database in a file with another table": {
      steps: ["unique_0", "unique_1"],
      change: { unique_0: seeded("INSERT INTO notes VALUES ('s', 'b');") },
      prepare: "CREATE TABLE elsewhere (n integer)",
      rows: [{ id: "s", body: "b", slug: "slug" }],
      named: '"slug"',
    },
    "a copy with a JOIN": {
      steps: ["reference_0", "reference_1"],
      change: {
        reference_1: copy(
          'SELECT "notes"."id", "notes"."body", "users"."id" FROM `notes` LEFT JOIN "users" ON true;',
        ),
      },
      ran: ["reference_0"],
      rows: [{ ...row, owner: "my id" }],
    },
    "a copy with a JOIN on a subquery": {
      steps: ["reference_0", "reference_1"],
      change: {
        reference_1: copy(
          'SELECT "notes"."id", "body", "owner" FROM `notes` JOIN (SELECT "id" AS "owner" FROM "users") ON true;',
        ),
      },
      ran: ["reference_0"],
      rows: [{ ...row, owner: "my id" }],
    },
    "a copy with a subquery": {
      steps: ["reference_0", "reference_1"],
      change: {
        reference_1: copy(
          'SELECT "id", "body", (SELECT "id" FROM "users") FROM `notes`;',
        ),
      },
      ran: ["reference_0"],
      rows: [{ ...row, owner: "my id" }],
    },
    "a copy with a text that has a name in quotes": {
      steps: ["main", "rebuild_add_required"],
      change: {
        rebuild_add_required: copy(
          `SELECT "id", trim("body"), "old", 'see "note", (or not)' AS "note" FROM \`notes\`;`,
        ),
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: 'see "note", (or not)' }],
    },
    "a copy that renames in double quotes": {
      steps: ["rename_0", "rename_1"],
      change: { rename_1: copy('SELECT "id", "body", "title" FROM `notes`;') },
      ran: ["rename_0"],
      rows: [{ ...row, heading: "my title" }],
    },
    "a new database that replaces every column": {
      steps: ["replace_0", "replace_1"],
      rows: [],
      named: '"id"',
    },
    "one line of history that drops a column on purpose": {
      steps: ["main", "rebuild_drop"],
      ran: ["main"],
      rows: [row],
    },
  };
  for (const [name, folder] of Object.entries(FOLDERS))
    it(`migrates the same: ${name}`, async () => {
      const { steps, ran = [], prepare } = folder;
      const { out, meta, kept } = await merged(steps, undefined, folder.own);
      for (const [step, by] of Object.entries(folder.change ?? {}))
        await changeFile(
          join(out, "main", `000${steps.indexOf(step)}_${step}.sql`),
          by,
        );
      const database = await kept(...ran);
      if (prepare) change(database.at, prepare);
      const plain = { ...database, at: `${database.at}.plain` };
      const moved = { ...database, at: `${database.at}.moved` };
      await copyFile(database.at, plain.at);
      await copyFile(database.at, moved.at);
      await plainly(plain, ran.length);
      expect(rows(plain.at)).toEqual(folder.rows);

      await run("migrate", database, []);
      expect(data(database.at)).toEqual(data(plain.at));

      // And in the layout of drizzle-kit 1.0, without the migration for this test's empty app.
      const log = await run("generate", { out }, []);
      expect(/ copies (.*) to notes$/m.exec(log)?.[1]).toBe(folder.named);
      expect(await Bun.file(join(meta, "_journal.json")).exists()).toBe(false);
      for (const extra of (await readdir(join(out, "main")))
        .sort()
        .slice(steps.length))
        await rm(join(out, "main", extra), { recursive: true });
      await run("migrate", moved, []);
      expect(data(moved.at)).toEqual(data(plain.at));
    });
});

describe("generate on a copy of Brick 0.16 that makes up a value", () => {
  it("names every file and column once, before a database runs it", async () => {
    const steps = ["two_renames_0", "two_renames_1"];
    const { out, kept } = await merged(steps);
    // For staging, the second column has no values. The file is the same for production.
    const staging = await kept("two_renames_0");
    change(staging.at, "UPDATE notes SET b = NULL");
    const before = contents(staging.at);
    const written = await readFile(
      join(out, "main", "0001_two_renames_1.sql"),
      "utf8",
    );
    const log = await run("generate", staging, ["body", "c", "d"]);
    const file = join(
      out,
      "main",
      "20260101000001_two_renames_1",
      "migration.sql",
    );
    expect(log).toContain(`${file} copies "c", "d" to notes`);
    expect(await readFile(file, "utf8")).toBe(written);
    expect(contents(staging.at)).toEqual(before);
    expect(await run("generate", staging, ["body", "c", "d"])).not.toContain(
      "copies",
    );
  });

  it("compares a rebuild with the snapshot it follows, not with the other branch", async () => {
    const { out } = await merged(["main", "title", "rebuild_add"]);
    const log = await run("generate", { out }, ["body"], true);
    expect(log).toContain('copies "note", "state" to notes');
  });

  it("uses the last snapshot there is when one is missing", async () => {
    const { out, meta } = await merged(
      ["main", "rebuild_add", "fill"],
      undefined,
      {
        fill: "SELECT 1;",
      },
    );
    await rm(join(meta, "0001_snapshot.json"));
    expect(await run("generate", { out }, ["body"])).toContain(
      'copies "note", "state" to notes',
    );
  });

  it("names it after the table got another name, and beside a comment in the copy", async () => {
    const { out } = await merged(["rename_0", "rename_1"]);
    await changeFile(join(out, "main", "0000_rename_0.sql"), (sql) =>
      sql.replaceAll("`notes`", "`jots`"),
    );
    await changeFile(join(out, "main", "meta", "0000_snapshot.json"), (json) =>
      json.replaceAll('"notes"', '"jots"'),
    );
    await changeFile(
      join(out, "main", "0001_rename_1.sql"),
      (sql) =>
        `ALTER TABLE \`jots\` RENAME TO \`notes\`;--> statement-breakpoint\n${sql.replace("FROM `notes`;", "FROM `notes` /* without title */;")}`,
    );
    expect(await run("generate", { out }, ["body"])).toContain(
      'copies "heading" to notes',
    );
  });

  it("names it also when a snapshot is damaged, as it does so only once", async () => {
    const { out, meta } = await merged(["main", "rebuild_add"]);
    await writeFile(join(meta, "0001_snapshot.json"), "<<<<<<< HEAD");
    const lines: string[] = [];
    const failed = run("generate", { out }, ["body"], false, lines);
    expect(await failed.then(() => "it went on", String)).toContain("JSON");
    expect(lines.join("\n")).toContain('copies "note", "state" to notes');
  });

  it("does not name a new generated column, which migrate leaves out", async () => {
    const { out, meta } = await merged(["generated_0", "generated_1"]);
    await changeFile(join(meta, "0000_snapshot.json"), (json) => {
      const snapshot = JSON.parse(json);
      delete snapshot.tables.notes.columns.up;
      return JSON.stringify(snapshot);
    });
    expect(await run("generate", { out }, ["body"])).not.toContain("copies");
  });

  it("names a column that a migration dropped, and the rebuild adds again", async () => {
    const { out } = await merged(["main", "title", "drop", "rebuild_add"]);
    // `title` adds the column with its snapshot, so that is no SQL by hand.
    for (const file of ["0001_title.sql", "meta/0001_snapshot.json"])
      await changeFile(join(out, "main", file), (text) =>
        text.replaceAll("title", "note"),
      );
    expect(await run("generate", { out }, ["body"], true)).toContain(
      'copies "note", "state" to notes',
    );
  });

  it("says nothing of a rebuild that adds no column", async () => {
    const { out } = await merged(["main", "nullable"]);
    expect(await run("generate", { out }, ["body"])).not.toContain("copies");
  });
});

describe("an index or a column that a person makes again after a rebuild", () => {
  const BREAK = "\n--> statement-breakpoint\n";
  /** What the person wrote beside the first migration, and again after the rebuild that drops it. */
  const FORMS = {
    "an index on an expression":
      "/* drizzle-kit has no\n such index */ CREATE INDEX by_hand ON notes (lower(body));",
    "a partial index":
      "CREATE UNIQUE INDEX `by_hand` ON `notes` (`body`) WHERE body <> '';",
    "a column": "-- by hand\n/* again */ ALTER TABLE notes ADD by_hand text;",
  };
  const schema = (at: string) =>
    contents(at).find((it) => it.name === "notes")!.sql;
  const indexes = (at: string) => {
    const db = new Database(at);
    const found = db
      .query("SELECT sql FROM sqlite_master WHERE name = 'by_hand'")
      .all();
    db.close();
    return found;
  };

  for (const [form, sql] of Object.entries(FORMS))
    for (const place of ["the same file", "a later migration"])
      for (const merge of [false, true])
        it(`migrates ${form} in ${place}, ${merge ? "merged" : "in one line"}`, async () => {
          const steps = [
            "main",
            ...(merge ? ["title"] : []),
            "nullable",
            "by_hand",
          ];
          const { out, meta, kept } = await merged(steps, undefined, {
            by_hand: place === "a later migration" ? sql : "SELECT 1;",
          });
          const file = (step: string) =>
            join(out, "main", `000${steps.indexOf(step)}_${step}.sql`);
          await changeFile(file("main"), (it) => it + BREAK + sql);
          if (place === "the same file")
            await changeFile(file("nullable"), (it) => it + BREAK + sql);

          const half = await kept("main");
          change(half.at, sql);
          const empty = await kept();
          const full = { ...half, at: `${half.at}.full` };
          await copyFile(half.at, full.at);
          const check = async () => {
            for (const each of [half, empty]) {
              await run("migrate", each, []);
              if (form === "a column")
                expect(schema(each.at)).toMatch(/by_hand[`"]? text/);
              else expect(indexes(each.at)).toHaveLength(1);
            }
            expect(rows(half.at)).toMatchObject([
              { id: "my id", body: "my body", old: "my old" },
            ]);
            // Again, on a database that has it all.
            await run("migrate", half, []);
          };
          await check();

          // The same folder in the layout of drizzle-kit 1.0.
          await run("generate", { out }, APP).catch(String);
          expect(await Bun.file(join(meta, "_journal.json")).exists()).toBe(
            false,
          );
          for (const extra of (await readdir(join(out, "main")))
            .sort()
            .slice(steps.length))
            await rm(join(out, "main", extra), { recursive: true });
          half.at = full.at;
          empty.at = `${empty.at}.moved`;
          await check();
        });

  it("keeps the values of such a column in a merged folder, and applies nothing", async () => {
    const { out, kept } = await merged(
      ["main", "title", "nullable", "by_hand"],
      undefined,
      { by_hand: FORMS["a column"] },
    );
    const database = await kept("main");
    change(database.at, FORMS["a column"], "UPDATE notes SET by_hand = 'mine'");
    await stops(database, "duplicate column name: by_hand");
    // What the docs say to do.
    await writeFile(join(out, "main", "0003_by_hand.sql"), "SELECT 1;");
    await run("migrate", database, []);
    expect(rows(database.at)).toMatchObject([
      { old: "my old", by_hand: "mine", title: null },
    ]);
  });

  it("reads a statement with many comments quickly enough to finish", async () => {
    const { kept } = await merged(
      ["main", "title", "nullable", "by_hand"],
      undefined,
      { by_hand: `${"/* a * b */ ".repeat(200)}UPDATE notes SET old = 'x';` },
    );
    const database = await kept("main");
    change(database.at, FORMS["a partial index"]);
    await run("migrate", database, []);
    expect(rows(database.at)).toMatchObject([{ old: "x" }]);
  });

  it("restores an index that a later migration drops first", async () => {
    const { kept } = await merged(
      ["main", "title", "nullable", "by_hand"],
      undefined,
      {
        by_hand: `DROP INDEX by_hand;${BREAK}${FORMS["an index on an expression"]}`,
      },
    );
    const database = await kept("main");
    change(database.at, FORMS["an index on an expression"]);
    await run("migrate", database, []);
    expect(indexes(database.at)).toHaveLength(1);
  });

  it("copies a column that a person took out of the copy alone, as before", async () => {
    for (const steps of [
      ["main", "nullable"],
      ["main", "title", "nullable"],
    ]) {
      const { out, kept } = await merged(steps);
      await changeFile(
        join(out, "main", `000${steps.length - 1}_nullable.sql`),
        (sql) => sql.replaceAll(', "old"', ""),
      );
      const database = await kept("main");
      await run("migrate", database, []);
      // In a merged folder the snapshots say that the rebuild knew the column.
      expect(rows(database.at)).toMatchObject([
        { body: "my body", old: steps.length === 2 ? "my old" : null },
      ]);
    }
  });
});

describe("a rebuild that follows a missing snapshot", () => {
  /** A rebuild that leaves out `junk` and `title`, and whose snapshot is lost. */
  const lost = async () => {
    const folder = await merged(["two_0", "two_1"]);
    const snapshot = join(folder.meta, "0001_snapshot.json");
    await rm(snapshot);
    // Without the new column, which is not what these tests are about.
    const file = join(folder.out, "main", "0001_two_1.sql");
    await changeFile(file, (sql) =>
      sql.replaceAll(', "heading"', "").replace(",\n\t`heading` text", ""),
    );
    return { ...folder, snapshot, file };
  };
  const row = { id: "my id", body: "my body" };

  it("says how to go on in a folder that was never merged", async () => {
    const { snapshot, kept } = await lost();
    const database = await kept("two_0");
    const message = await stops(
      database,
      "rebuilds notes without these columns: junk, title. Nothing was applied",
      `${snapshot} is missing. Restore it from git`,
      `git log --all -- ${snapshot}`,
      "Only when you never merged two git branches",
      "nobody changed the table with `brick db push` or by hand",
    );
    await settle(message);
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([row]);
  });

  it("names a column without values too, and stops where it has some and the copy does not name it", async () => {
    const { file, kept } = await lost();
    const staging = await kept("two_0");
    const production = { ...staging, at: `${staging.at}.production` };
    await copyFile(staging.at, production.at);
    change(staging.at, "UPDATE notes SET junk = NULL");
    const message = await stops(
      staging,
      "without these columns: junk (no values in this database), title.",
      "/* without junk, title */",
    );
    // The person names only the one with values here.
    await settle(message.replace("without junk, title */", "without title */"));
    await run("migrate", staging, []);
    await stops(production, "without these columns: junk, title.");
    await changeFile(file, (sql) =>
      sql.replace("/* without title */", '/* without "title", `JUNK` */'),
    );
    await run("migrate", production, []);
    expect(rows(production.at)).toEqual([row]);
  });

  it("does not take a longer name for a column", async () => {
    const { file, kept } = await lost();
    // The copy reads "sub-title", and leaves out `title`.
    await changeFile(file, (sql) =>
      sql
        .replaceAll('"body"', '"body", "sub-title"')
        .replace("`body` text", "`body` text, `sub-title` text"),
    );
    const database = await kept("two_0");
    change(
      database.at,
      'ALTER TABLE notes ADD COLUMN "sub-title" text',
      'ALTER TABLE notes ADD COLUMN "my junk, old" text',
      `UPDATE notes SET "sub-title" = 's', "my junk, old" = 'o', junk = NULL, title = NULL`,
    );
    const message = await stops(database, "my junk, old. Nothing was applied");
    change(database.at, "UPDATE notes SET title = 't'");
    // The comment names the longer one alone.
    const only = '/* without "my junk, old" */';
    await changeFile(file, (sql) =>
      sql.replace(/;(?=\n--> [^\n]*\nDROP)/, ` ${only};`),
    );
    await stops(database, "junk (no values in this database), title,");
    expect(message).toContain("/* without junk, title */");
    await changeFile(file, (sql) =>
      sql.replace(only, '/* without junk, "my junk, old", title */'),
    );
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ ...row, "sub-title": "s" }]);
  });

  it("takes only the comment of the copy as a yes, and reads it in other quotes too", async () => {
    const copied = /SELECT "id", "body" FROM `notes`;/;
    for (const [select, stays] of [
      ['SELECT "id", "junk" || "title" FROM `notes`;', true],
      [`SELECT "id", '/* without junk, title */' FROM \`notes\`;`, true],
      [
        'SELECT "id", "body" -- /* without junk, title */\n FROM `notes`;',
        true,
      ],
      ['SELECT "id", "body" FROM `notes` /* junk, title */;', true],
      [
        'SELECT "id", "body" FROM `notes` /* without [junk], "title" */;',
        false,
      ],
    ] as const) {
      const { file, kept } = await lost();
      await changeFile(file, (sql) => sql.replace(copied, select));
      const database = await kept("two_0");
      if (stays) await stops(database, "without these columns: junk, title");
      else await run("migrate", database, []);
    }
  });

  it("does not stop a new database whose rows come from the migrations", async () => {
    const { out, kept } = await lost();
    await changeFile(
      join(out, "main", "0000_two_0.sql"),
      (sql) =>
        `${sql}\n--> statement-breakpoint\nINSERT INTO notes VALUES ('s', 'b', 'j', 't');`,
    );
    const empty = await kept();
    // Another table in the file does not matter.
    change(empty.at, "CREATE TABLE title (body text)");
    expect(await run("migrate", empty, [])).toContain(
      "rebuilds notes without junk, title",
    );
    expect(rows(empty.at)).toEqual([{ id: "s", body: "b" }]);
  });

  it("says that a column it adds can be a new name, and still warns beside the comment", async () => {
    const { out, meta, kept } = await merged(["rename_0", "rename_1"]);
    await rm(join(meta, "0001_snapshot.json"));
    const file = join(out, "main", "0001_rename_1.sql");
    const database = await kept("rename_0");
    const other = { ...database, at: `${database.at}.other` };
    await copyFile(database.at, other.at);
    const message = await stops(
      database,
      'The copy also adds "heading". If one is a new name',
    );
    await settle(message);
    expect(await run("migrate", other, [])).toContain('copies "heading"');
    await changeFile(file, (sql) =>
      sql.replace('"heading" FROM', "`title` FROM"),
    );
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ ...row, heading: "my title" }]);
  });

  it("keeps a column that it adds again after a drop", async () => {
    for (const moved of [false, true]) {
      const { out, meta, kept } = await merged(["main", "drop", "nullable"]);
      const database = await kept("main", "drop");
      const empty = await kept();
      await rm(join(meta, "0002_snapshot.json"));
      if (moved) await run("generate", { out }, ["body", "old"]).catch(String);
      for (const each of [database, empty]) {
        await run("migrate", each, []);
        expect(await run("push", each, ["body", "old"])).toContain(
          "no schema changes",
        );
      }
    }
  });

  it("keeps a column that it adds again, when an older snapshot is missing", async () => {
    const steps = ["main", "drop", "one", "two", "nullable"];
    const { meta, kept } = await merged(steps, undefined, {
      one: "SELECT 1;",
      two: "SELECT 2;",
    });
    const at = (number: number) => join(meta, `000${number}_snapshot.json`);
    // In one line: the rebuild follows `two`.
    const { id } = JSON.parse(await readFile(at(3), "utf8"));
    await changeFile(at(4), (json) =>
      json.replace(/"prevId": "[^"]+"/, `"prevId": "${id}"`),
    );
    await rm(at(2));
    const database = await kept("main", "drop");
    const empty = await kept();
    for (const each of [database, empty]) {
      await run("migrate", each, []);
      expect(await run("push", each, ["body", "old"])).toContain(
        "no schema changes",
      );
    }
  });

  it("names the lost snapshot, not two older migrations with one number", async () => {
    const { meta, kept } = await merged(
      ["main", "nullable", "title", "rebuild_drop"],
      [0, 1, 1, 2],
    );
    const file = join(meta, "0002_snapshot.json");
    await rm(file);
    await stops(await kept("main", "nullable", "title"), `${file} is missing`);
  });

  it("names the old place of a snapshot that a moved folder lacks", async () => {
    const { out, meta, kept } = await merged(["main", "title", "nullable"]);
    await rm(join(meta, "0002_snapshot.json"));
    await run("generate", { out }, APP).catch(String);
    await stops(await kept("main", "title"), `snapshot.json ${meta}`);
  });
});

describe("what a message says to do keeps the values", () => {
  const row = { id: "my id", body: "my body", old: "my old" };
  const UNEXPLAINED =
    "Restoring a snapshot does not keep it. The rebuild is in ";
  const PAGE = "docs/migrations#a-column-that-no-migration-explains";
  /** The SQL of the docs, word for word. */
  const documented = async (title: string) => {
    const page = join(
      import.meta.dir,
      "../../../www/content/docs/(docs)/migrations.mdx",
    );
    const text = await readFile(page, "utf8");
    return text.split(`\`\`\`sql title="${title}"\n`)[1]!.split("```")[0]!;
  };
  /** Runs all commands of a text. */
  const runAll = (at: string, text: string) => {
    const db = new Database(at);
    db.exec(text);
    db.close();
  };

  /** Journals of one line, whose rebuild leaves out a column that this database did not get from them. */
  const NOT_MADE_HERE: Record<
    string,
    { steps: Step[]; ran: Step[]; column: string; push?: string[] }
  > = {
    "that a migration still to run makes too": {
      steps: ["main", "nullable", "title"],
      ran: ["main"],
      column: "title",
      push: ["body!", "old", "title"],
    },
    "of a migration that was generated again after a rebase": {
      steps: ["main", "nullable", "title"],
      ran: ["main", "title"],
      column: "title",
    },
    "that a migration dropped, and `brick db push` made again": {
      steps: ["main", "drop", "rebuild_drop"],
      ran: ["main", "drop"],
      column: "old",
      push: ["body!", "old"],
    },
  };
  for (const [form, { steps, ran, column, push }] of Object.entries(
    NOT_MADE_HERE,
  ))
    // The snapshot of the rebuild, or the one that it follows.
    for (const lost of steps[1] === "drop" ? [1, 2] : [0, 1])
      for (const moved of [false, true])
        it(`for a column ${form}, without snapshot ${lost}${moved ? ", in a moved folder" : ""}`, async () => {
          const { out, meta, kept } = await merged(steps);
          const at = (number: number) =>
            join(meta, `000${number}_snapshot.json`);
          // Generated one after the other: each has what the one before it has, and its own change.
          const all = await Promise.all(
            steps.map(async (_, it) =>
              JSON.parse(await readFile(at(it), "utf8")),
            ),
          );
          for (const [it, snapshot] of all.entries()) {
            if (it) snapshot.prevId = all[it - 1].id;
            const { columns } = snapshot.tables.notes;
            if (steps[it] === "title") columns.body.notNull = false;
            await writeFile(at(it), JSON.stringify(snapshot));
          }
          const database = await kept(...ran);
          const empty = await kept();
          if (push) {
            await run("push", database, push);
            change(database.at, `UPDATE notes SET ${column} = 'my ${column}'`);
          } else
            // It ran a migration with another name, which is not in the folder now.
            change(
              database.at,
              "ALTER TABLE __drizzle_migrations ADD COLUMN name text",
              "ALTER TABLE __drizzle_migrations ADD COLUMN applied_at text",
              "UPDATE __drizzle_migrations SET name = '20260101000000_main'",
              "UPDATE __drizzle_migrations SET name = '20251231000000_title' WHERE rowid = 2",
            );
          await rm(at(lost));
          const columns = [
            "body",
            ...(steps[1] === "drop" ? [] : ["old"]),
            column,
          ];
          if (moved) await run("generate", { out }, columns).catch(String);

          const message = await stops(
            database,
            `without these columns: ${column}. Nothing was applied.`,
            `No migration before it explains ${column}.`,
            UNEXPLAINED,
            PAGE,
          );
          expect(message).not.toMatch(/from git|\/\* without/);

          // The example of the docs, to its end. The files stay as they are.
          const as = (sql: string) => sql.replaceAll("title", column);
          runAll(database.at, as(await documented("before.sql")));
          await run("migrate", database, []);
          // When it moved the folder, `generate` can have added the column already.
          if (steps[1] === "drop" && moved) return;
          if (steps[1] === "drop") {
            expect(() =>
              change(database.at, `UPDATE notes SET ${column} = ''`),
            ).toThrow(`no such column: ${column}`);
            await writeFile(at(lost), JSON.stringify(all[lost]));
            await run("generate", { out }, columns);
            await run("migrate", database, []);
          }
          runAll(database.at, as(await documented("after.sql")));
          runAll(database.at, `DROP TABLE kept_${column}`);
          expect(rows(database.at)).toMatchObject([
            { id: "my id", body: "my body", [column]: `my ${column}` },
          ]);
          await run("migrate", empty, []);
          for (const each of [database, empty])
            expect(await run("push", each, columns)).toContain(
              "no schema changes",
            );
        });

  it("for a pushed column that a later migration renames another one to, and for production", async () => {
    const { meta, kept } = await merged(
      ["main", "nullable", "renamed"],
      undefined,
      {
        renamed: 'ALTER TABLE `notes` RENAME COLUMN "old" TO "title";',
      },
    );
    const production = await kept("main");
    const staging = { ...production, at: `${production.at}.staging` };
    await copyFile(production.at, staging.at);
    change(
      staging.at,
      "ALTER TABLE notes ADD COLUMN title text",
      "UPDATE notes SET title = 'precious'",
    );
    const file = join(meta, "0001_snapshot.json");
    const snapshot = await readFile(file, "utf8");
    await rm(file);
    await stops(staging, "explains title.", PAGE);
    runAll(staging.at, await documented("before.sql"));
    await run("migrate", staging, []);
    expect(rows(staging.at)).toEqual([
      { id: "my id", body: "my body", title: "my old" },
    ]);
    runAll(staging.at, await documented("after.sql"));
    expect(rows(staging.at)).toMatchObject([{ title: "precious" }]);
    await writeFile(file, snapshot);
    await run("migrate", production, []);
    expect(rows(production.at)).toEqual([
      { id: "my id", body: "my body", title: "my old" },
    ]);
  });

  it("for a column that SQL by hand in a migration made, without its snapshot", async () => {
    const { meta, kept } = await merged(
      ["main", "hand", "nullable"],
      undefined,
      {
        hand: "ALTER TABLE notes ADD COLUMN extra text;",
      },
    );
    const database = await kept("main", "hand");
    await rm(join(meta, "0001_snapshot.json"));
    // It follows the lost one, as in a folder where nothing was merged.
    await changeFile(join(meta, "0002_snapshot.json"), (json) =>
      json.replace(/"prevId": "[^"]+"/, `"prevId": "${randomUUID()}"`),
    );
    const message = await stops(database, "explains extra.", PAGE);
    expect(message).not.toContain("from git");
  });

  it("asks for the snapshot of a column that was made before its table got another name", async () => {
    const { out, meta, kept } = await merged(
      ["main", "renamed", "rebuild_drop"],
      undefined,
      {
        renamed: "ALTER TABLE `pages` RENAME TO `notes`;",
      },
    );
    await changeFile(join(out, "main", "0000_main.sql"), (sql) =>
      sql.replaceAll("`notes`", "`pages`"),
    );
    const database = await kept();
    const db = new Database(database.at);
    for (const step of ["0000_main", "0001_renamed"])
      db.run(await readFile(join(out, "main", `${step}.sql`), "utf8"));
    db.run("INSERT INTO notes VALUES ('my id', 'my body', 'my old')");
    db.run(
      "CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at text)",
    );
    for (const name of ["20260101000000_main", "20260101000001_renamed"])
      db.run("INSERT INTO __drizzle_migrations (hash, name) VALUES ('', ?)", [
        name,
      ]);
    db.close();
    for (const number of ["0000", "0001", "0002"])
      await rm(join(meta, `${number}_snapshot.json`));
    await stops(database, "on purpose for old", "Restore it from git");
  });

  it("names a column that no migration explains apart from one of another branch", async () => {
    const { meta, kept } = await merged(
      ["main", "title", "hand", "nullable"],
      undefined,
      { hand: "ALTER TABLE notes ADD COLUMN extra text DEFAULT 'none';" },
    );
    const database = await kept("main", "title", "hand");
    change(database.at, "UPDATE notes SET extra = 'mine'");
    for (const number of ["0000", "0003"])
      await rm(join(meta, `${number}_snapshot.json`));
    await stops(
      database,
      "without these columns: title, extra.",
      "explains extra.",
      "on purpose for title,",
      "Restore it from git",
      "/* without title */",
    );
  });

  it("for a snapshot of a merged folder, with the command that finds it", async () => {
    const { out, meta, kept } = await merged(["main", "title", "nullable"]);
    const git = (...args: string[]) => {
      const done = Bun.spawnSync(
        ["git", "-c", "user.name=x", "-c", "user.email=x@x", ...args],
        { cwd: out, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
      );
      expect(done.exitCode).toBe(0);
      return done.stdout.toString();
    };
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "the snapshots");
    const file = join(meta, "0002_snapshot.json");
    await rm(file);
    git("commit", "-qam", "lost");
    const database = await kept("main", "title");
    const message = await stops(database, `${file} is missing`);
    const [, command] = /had it: git (.+)$/m.exec(message)!;
    const [commit] = git(...command!.split(" ")).match(/^commit \w+/m)!;
    git("checkout", `${commit!.slice(7)}~1`, "--", file);
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ ...row, title: "my title" }]);
  });

  it("for an index that nothing tells about, with its SQL in a later migration", async () => {
    const { out, meta, kept } = await merged(["main", "nullable"]);
    await rm(join(meta, "0001_snapshot.json"));
    const database = await kept("main");
    change(
      database.at,
      "CREATE UNIQUE INDEX by_hand ON notes (body) WHERE body <> ''",
    );
    const logged = await run("migrate", database, []);
    const [, create] =
      /without the index by_hand, .* later migration: (.+;)$/m.exec(logged)!;
    await writeFile(join(out, "main", "0002_again.sql"), create!);
    await changeFile(join(meta, "_journal.json"), (json) => {
      const { entries, ...rest } = JSON.parse(json);
      const last = entries.at(-1);
      const next = {
        ...last,
        idx: 2,
        tag: "0002_again",
        when: last.when + 1e3,
      };
      return JSON.stringify({ ...rest, entries: [...entries, next] });
    });
    expect(await run("migrate", database, [])).not.toContain("by_hand,");
    const db = new Database(database.at);
    expect(
      db.query("SELECT sql FROM sqlite_master WHERE name = 'by_hand'").all(),
    ).toEqual([{ sql: create!.slice(0, -1) }]);
    db.close();
  });

  it("keeps a column of a later migration that the database ran first, in one line too", async () => {
    // As after a rebase that generated `title` again: drizzle knows it by its hash.
    for (const lost of [undefined, 0, 1, 2])
      for (const moved of [false, true]) {
        const { out, meta, kept } = await merged(["main", "nullable", "title"]);
        const at = (number: number) => join(meta, `000${number}_snapshot.json`);
        const { id } = JSON.parse(await readFile(at(1), "utf8"));
        await changeFile(at(2), (json) =>
          json.replace(/"prevId": "[^"]+"/, `"prevId": "${id}"`),
        );
        const database = await kept("main", "title");
        const empty = await kept();
        if (lost !== undefined) await rm(at(lost));
        if (moved) await run("generate", { out }, APP).catch(String);
        for (const each of [database, empty]) {
          await run("migrate", each, []);
          expect(await run("push", each, APP)).toContain("no schema changes");
        }
        expect(rows(database.at)).toEqual([{ ...row, title: "my title" }]);
      }
  });

  it("keeps a column that a later rebuild made, when the database ran that one first", async () => {
    const { kept } = await merged(["main", "nullable", "rebuild_add"]);
    const database = await kept("main", "rebuild_add");
    const before = rows(database.at)[0] as Record<string, string>;
    await run("migrate", database, []);
    expect(rows(database.at)).toMatchObject([before]);
  });

  it("drops a column on purpose that a later rebuild knew, and ran first", async () => {
    const { kept } = await merged(["main", "rebuild_drop", "nullable"]);
    const database = await kept("main", "nullable");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ id: "my id", body: "my body" }]);
  });

  it("asks for the snapshot of a column that a migration renamed", async () => {
    // Drizzle-kit 0.31 writes the first form, and 1.0 the second.
    for (const names of ['"old" TO "heading"', "`old` TO `heading`"]) {
      const { meta, kept } = await merged(
        ["main", "renamed", "nullable"],
        undefined,
        { renamed: `ALTER TABLE \`notes\` RENAME COLUMN ${names};` },
      );
      const database = await kept("main", "renamed");
      for (const number of ["0001", "0002"])
        await rm(join(meta, `${number}_snapshot.json`));
      const message = await stops(
        database,
        "on purpose for heading",
        "Restore it from git",
      );
      expect(message).not.toContain("explains");
    }
  });

  it("for a migration that somebody took out of the folder", async () => {
    const { out, meta, kept } = await merged(["main", "title", "nullable"]);
    const journal = join(meta, "_journal.json");
    // As in one line: the rebuild follows `title`, and drops it.
    const { id } = JSON.parse(
      await readFile(join(meta, "0001_snapshot.json"), "utf8"),
    );
    await changeFile(join(meta, "0002_snapshot.json"), (json) =>
      json.replace(/"prevId": "[^"]+"/, `"prevId": "${id}"`),
    );
    const database = await kept("main", "title");
    const files = [
      journal,
      join(meta, "0001_snapshot.json"),
      join(out, "main", "0001_title.sql"),
    ];
    const written = await Promise.all(files.map((it) => readFile(it, "utf8")));
    const { entries, ...rest } = JSON.parse(written[0]!);
    await writeFile(
      journal,
      JSON.stringify({ ...rest, entries: [entries[0], entries[2]] }),
    );
    await rm(files[1]!);
    await rm(files[2]!);
    change(database.at, "DELETE FROM __drizzle_migrations WHERE rowid = 2");
    await stops(database, "without these columns: title.", "explains title.");
  });
});

describe("a gap or a copied snapshot where nothing was merged", () => {
  const extra = "ALTER TABLE notes ADD COLUMN extra text DEFAULT 'd';";
  const BREAK = "\n--> statement-breakpoint\n";
  const seed = "INSERT INTO notes (id, body, old) VALUES ('s', 'b', 'o');";

  /** The first migration adds a column by hand, and the one after the rebuild adds it again. */
  const folder = async (kind: "gap" | "copy") => {
    const made = await merged(["main", "extra", "nullable"], undefined, {
      extra: "SELECT 1;",
    });
    const { out, meta } = made;
    await changeFile(
      join(out, "main", "0000_main.sql"),
      (sql) => sql + BREAK + extra + BREAK + seed,
    );
    await changeFile(
      join(out, "main", "0002_nullable.sql"),
      (sql) => sql + BREAK + extra,
    );
    const at = (number: number) => join(meta, `000${number}_snapshot.json`);
    if (kind === "copy") await copyFile(at(0), at(1));
    else {
      // The migration between them is gone, and nothing has its snapshot.
      const { id } = JSON.parse(await readFile(at(1), "utf8"));
      await changeFile(at(2), (json) =>
        json.replace(/"prevId": "[^"]+"/, `"prevId": "${id}"`),
      );
      await rm(at(1));
      await changeFile(join(meta, "_journal.json"), (json) => {
        const { entries, ...rest } = JSON.parse(json);
        return JSON.stringify({ ...rest, entries: [entries[0], entries[2]] });
      });
    }
    return made;
  };

  for (const kind of ["gap", "copy"] as const)
    it(`migrates a column that is added again, with a ${kind}`, async () => {
      const { kept } = await folder(kind);
      const empty = await kept();
      await run("migrate", empty, []);
      expect(rows(empty.at)).toEqual([
        { id: "s", body: "b", old: "o", extra: "d" },
      ]);
      const database = await kept("main");
      change(database.at, extra);
      await run("migrate", database, []);
      expect(rows(database.at)).toMatchObject([{ id: "my id", extra: "d" }]);
    });

  it("adds a dropped column again after a copied snapshot, also in a moved folder", async () => {
    for (const moved of [false, true]) {
      const { out, meta, kept } = await merged(
        ["main", "drop", "hand", "nullable"],
        undefined,
        { hand: "SELECT 1;" },
      );
      await copyFile(
        join(meta, "0001_snapshot.json"),
        join(meta, "0002_snapshot.json"),
      );
      const { id } = JSON.parse(
        await readFile(join(meta, "0001_snapshot.json"), "utf8"),
      );
      await changeFile(join(meta, "0003_snapshot.json"), (json) =>
        json.replace(/"prevId": "[^"]+"/, `"prevId": "${id}"`),
      );
      const database = await kept("main", "drop");
      const empty = await kept();
      if (moved) await run("generate", { out }, ["body", "old"]);
      for (const each of [database, empty]) {
        await run("migrate", each, []);
        expect(await run("push", each, ["body", "old"])).toContain(
          "no schema changes",
        );
      }
    }
  });

  for (const [first, second] of [
    ["'d'", "'dd'"],
    ["'d'", "'D'"],
    ["1", "1.5"],
    ["1", "1e+3"],
    ["1.5", "1.55"],
  ])
    it(`does not take the default ${second} for ${first}`, async () => {
      const { out, kept } = await folder("gap");
      const add = (value: string) => extra.replace("'d'", value);
      await changeFile(join(out, "main", "0000_main.sql"), (sql) =>
        sql.replace(extra, `${add(first!)} `),
      );
      await changeFile(join(out, "main", "0002_nullable.sql"), (sql) =>
        sql.replace(extra, add(second!)),
      );
      const database = await kept("main");
      change(database.at, add(first!));
      await stops(database, "extra");
    });
});

describe("names that start or end the same", () => {
  it("leaves an index to a later statement that writes its name in another way", async () => {
    for (const [first, later] of [
      ["hx", "'HX'"],
      ['"a""b"', '[a"b]'],
      ['"a""b"', '"a""b"'],
      ["`i😀`", '"i😀"'],
    ]) {
      const { kept } = await merged(
        ["main", "title", "nullable", "by_hand"],
        undefined,
        { by_hand: `CREATE INDEX ${later} ON notes (body);` },
      );
      const database = await kept("main");
      change(database.at, `CREATE INDEX ${first} ON notes (body)`);
      await run("migrate", database, []);
      expect(rows(database.at)).toHaveLength(1);
    }
  });

  it("keeps an index and a column beside a later one with a longer name", async () => {
    for (const later of ['"hx-2"', "`hx.note`", "[hx 3]", "hx_4", "ihx"]) {
      const { kept } = await merged(
        ["main", "title", "nullable", "by_hand"],
        undefined,
        {
          by_hand: `CREATE INDEX ${later} ON notes (body);--> statement-breakpoint\nALTER TABLE notes ADD COLUMN "extra-2" text;`,
        },
      );
      const database = await kept("main");
      change(
        database.at,
        "CREATE UNIQUE INDEX hx ON notes (body)",
        "ALTER TABLE notes ADD COLUMN extra text",
      );
      await run("migrate", database, []);
      const db = new Database(database.at);
      expect(
        db.query("SELECT name FROM sqlite_master WHERE name = 'hx'").all(),
      ).toHaveLength(1);
      db.close();
      expect(Object.keys(rows(database.at)[0]!)).toContain("extra");
    }
  });
});

describe("a merge that a person straightened", () => {
  for (const follows of ["the other branch", "a snapshot that is gone"])
    it(`keeps a column that the snapshot of the rebuild has, and its SQL does not, after ${follows}`, async () => {
      const { meta, kept } = await merged(["main", "title", "nullable"]);
      // The snapshot was generated again after `title`, and the SQL of the rebuild stayed.
      const read = async (number: number) =>
        JSON.parse(
          await readFile(join(meta, `000${number}_snapshot.json`), "utf8"),
        );
      const [title, rebuilt] = [await read(1), await read(2)];
      rebuilt.prevId = follows === "the other branch" ? title.id : randomUUID();
      rebuilt.tables.notes.columns.title = title.tables.notes.columns.title;
      await writeFile(
        join(meta, "0002_snapshot.json"),
        JSON.stringify(rebuilt),
      );
      const database = await kept("main", "title");
      const empty = await kept();
      for (const each of [database, empty]) {
        await run("migrate", each, []);
        expect(await run("push", each, APP)).toContain("no schema changes");
      }
      expect(rows(database.at)).toMatchObject([{ title: "my title" }]);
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

  it("goes on after a lost snapshot as its message says, for databases to keep", async () => {
    const { out, meta, kept } = await merged([
      "main",
      "title",
      "nullable",
      "more",
    ]);
    const database = await kept("main", "title", "more");
    const before = rows(database.at);
    await rm(join(meta, "0001_snapshot.json"));
    const columns = [...APP, "more"];
    const message = await run("generate", { out }, columns).catch(String);
    const [, ids, file] = /set `prevIds` to (\[.*?\]) in (\S+) and run/.exec(
      message,
    )!;
    const snapshot = JSON.parse(await readFile(file!, "utf8"));
    await writeFile(
      file!,
      JSON.stringify({ ...snapshot, prevIds: JSON.parse(ids!) }),
    );
    expect(await run("generate", { out }, columns).catch(String)).toContain(
      "two git branches with migrations were merged",
    );
    await run("generate", { out }, columns, true);
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual(before);
    expect(await run("push", database, columns)).toContain("no schema changes");
  });

  it("goes on after a lost snapshot as its message says, without databases to keep", async () => {
    const { out, meta, kept } = await merged(["main", "title", "nullable"]);
    await rm(join(meta, "0000_snapshot.json"));
    const message = await run("generate", { out }, APP).catch(String);
    const [, folders] = /delete (.+?) and run/.exec(message)!;
    for (const folder of folders!.split(", "))
      await rm(join(out, "main", folder), { recursive: true });
    await run("generate", { out }, APP);
    const empty = await kept();
    await run("migrate", empty, []);
    expect(await run("push", empty, APP)).toContain("no schema changes");
  });

  it("goes on without a snapshot in the middle, when nothing was merged", async () => {
    const { out, meta } = await merged(["main", "title", "more"]);
    await rm(join(meta, "0001_snapshot.json"));
    expect(
      await run("generate", { out }, ["body!", "old", "title", "more"]),
    ).toContain("no schema changes");
  });
});
