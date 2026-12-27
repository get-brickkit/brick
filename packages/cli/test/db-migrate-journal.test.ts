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

/**
 * Does what a message says, word for word, in the file and on the line that it
 * names: `answers` has what to write for each new column, or is the comment.
 */
async function settle(message: string, answers: Record<string, string> = {}) {
  // Never a statement to run on the database.
  expect(message).not.toMatch(/ALTER TABLE|UPDATE |DROP |RENAME/);
  const [, file, line] = /^Change the copy in (.+):(\d+), and migrate/m.exec(
    message,
  )!;
  const lines = (await readFile(file!, "utf8")).split("\n");
  const at = Number(line) - 1;
  expect(lines[at]).toStartWith("INSERT INTO `__new_");
  const asked = [...message.matchAll(/in place of "(\w+)", write (.*)\.$/gm)];
  expect(asked.map(([, name]) => name)).toEqual(Object.keys(answers));
  const [into, select] = lines[at]!.split(" SELECT ");
  let changed = select!;
  for (const [, name, choices] of asked) {
    const answer = answers[name!]!;
    if (answer.startsWith("`") || answer === "NULL")
      expect(choices).toContain(answer);
    changed = changed.replace(`"${name}"`, answer);
  }
  if (!asked.length) {
    const [, comment] = /before the semicolon: FROM `\w+` (.*;)$/m.exec(
      message,
    )!;
    changed = changed.replace(/;\s*$/, ` ${comment}`);
  }
  expect(changed).not.toBe(select!);
  lines[at] = `${into} SELECT ${changed}`;
  await writeFile(file!, lines.join("\n"));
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
      const stopped = await stops(database, reason, "would be lost: `title`");
      expect(stopped).not.toContain("Change the copy");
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
        await stops(database, "would be lost: `title`", "is missing");
        if (moved) continue;
        // What the message says, when the column should go.
        await settle(await stops(database, "would be lost: `title`"));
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
      "leaves out old. A snapshot is missing",
    );
    expect(await run("push", empty, ["body"])).toContain("no schema changes");
    await stops(await kept("main"), "would be lost: `old`");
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
      "would be lost: `title`",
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
    for (const [name, column, answer, value] of [
      ["unique", "slug", 'lower("body")', "my body"],
      ["reference", "owner", "(SELECT `id` FROM `users`)", "my id"],
    ] as const) {
      const { kept } = await merged([`${name}_0`, `${name}_1`]);
      const database = await kept(`${name}_0`);
      const message = await stops(database, "NOT NULL and has no default");
      await settle(message, { [column]: answer });
      for (const each of [database, await kept()])
        await run("migrate", each, []);
      expect(rows(database.at)).toEqual([
        { id: "my id", body: "my body", [column]: value },
      ]);
    }
  });

  it("gives NULL when somebody dropped a column by hand that the rebuild knew", async () => {
    const { kept } = await merged(["main", "nullable"]);
    const database = await kept("main");
    change(database.at, "ALTER TABLE notes DROP COLUMN old");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ ...own, old: null }]);
  });

  it("writes no generated column, which SQLite refuses", async () => {
    const { kept } = await merged(["generated_0", "generated_1"]);
    const database = await kept();
    await run("migrate", { ...database, out: await only("generated_0") }, []);
    change(database.at, "INSERT INTO notes (id, body) VALUES ('1', 'b')");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ id: "1", body: "b", up: "B" }]);
    // Also in a copy that a person changed.
    const edited = await merged(["generated_0", "generated_1"]);
    await changeFile(join(edited.out, "main", "0001_generated_1.sql"), (sql) =>
      sql.replace('SELECT "id", "body"', 'SELECT "id", trim("body")'),
    );
    const other = await edited.kept();
    await run("migrate", { ...other, out: await only("generated_0") }, []);
    change(other.at, "INSERT INTO notes (id, body) VALUES ('1', ' b ')");
    await run("migrate", other, []);
    expect(rows(other.at)).toEqual([{ id: "1", body: "b", up: "B" }]);
  });

  it("keeps the column of another branch in a copy that a person changed", async () => {
    const { kept } = await merged(["main", "rebuild_add_required", "title"]);
    const database = await kept("main", "title");
    await settle(await stops(database, "note"), {
      note: "(SELECT max(`rowid`) FROM `__drizzle_migrations`)",
    });
    await run("migrate", database, []);
    expect(rows(database.at)).toMatchObject([{ ...own, title: "my title" }]);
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
    for (const [answer, id] of [
      ["`token`", "my token"],
      ["'a value'", "a value"],
    ] as const) {
      const { kept } = await merged(["replace_0", "replace_1"]);
      const database = await kept("replace_0");
      await settle(await stops(database, "would be lost: `token`"), {
        id: answer,
      });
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
  /** Stops, settles the copy with the answers, and gives the rows after it. */
  const settled = async (
    steps: Step[],
    lost: string,
    answers: Record<string, string>,
  ) => {
    const { kept } = await merged(steps);
    const database = await kept(steps[0]!);
    await settle(await stops(database, `would be lost: ${lost}`), answers);
    await run("migrate", database, []);
    const empty = await kept();
    await run("migrate", empty, []);
    return rows(database.at);
  };
  const row = { id: "my id", body: "my body" };

  it("stops before the values go, and both ways on work", async () => {
    for (const [name, purpose] of [
      ["rename", "NULL"],
      ["rename_required", "'x'"],
    ] as const) {
      const steps = [`${name}_0`, `${name}_1`];
      expect(await settled(steps, "`title`", { heading: "`title`" })).toEqual([
        { ...row, heading: "my title" },
      ]);
      expect(await settled(steps, "`title`", { heading: purpose })).toEqual([
        { ...row, heading: purpose === "NULL" ? null : "x" },
      ]);
    }
  });

  it("names every column that goes and every one that is new", async () => {
    expect(
      await settled(["two_0", "two_1"], "`junk`, `title`", {
        heading: "`title`",
      }),
    ).toEqual([{ ...row, heading: "my title" }]);
    // Two renames, and the person says which is which.
    expect(
      await settled(["two_renames_0", "two_renames_1"], "`a`, `b`", {
        c: "`b`",
        d: "`a`",
      }),
    ).toEqual([{ ...row, c: "my b", d: "my a" }]);
  });

  it("stops again when a person settled only one of two", async () => {
    const { out, kept } = await merged(["two_renames_0", "two_renames_1"]);
    await changeFile(join(out, "main", "0001_two_renames_1.sql"), (sql) =>
      sql.replace('"c", "d" FROM', '`a`, "d" FROM'),
    );
    const database = await kept("two_renames_0");
    await settle(await stops(database, "would be lost: `b`."), { d: "`b`" });
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ ...row, c: "my a", d: "my b" }]);
  });

  it("does not take a later rebuild that a person settled for a repair of this one", async () => {
    const again =
      "CREATE TABLE `__new_notes` (`id` text PRIMARY KEY NOT NULL, `body` text, `heading` text, `more` text);--> statement-breakpoint\n" +
      'INSERT INTO `__new_notes`("id", "body", "heading", "more") SELECT "id", "body", "heading", upper("heading") FROM `notes`;--> statement-breakpoint\n' +
      "DROP TABLE `notes`;--> statement-breakpoint\nALTER TABLE `__new_notes` RENAME TO `notes`;";
    const { kept } = await merged(
      ["rename_0", "rename_1", "again"],
      undefined,
      {
        again,
      },
    );
    const database = await kept("rename_0");
    await settle(await stops(database, "would be lost: `title`"), {
      heading: "`title`",
    });
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([
      { ...row, heading: "my title", more: "MY TITLE" },
    ]);
  });

  it("keeps what an earlier pending migration does with the column", async () => {
    for (const [step, value] of [
      ["INSERT INTO archive SELECT id, title FROM notes;", "my title"],
      ['INSERT INTO archive SELECT "id", "title" FROM "notes";', "my title"],
      ["UPDATE notes SET title = 'untitled' WHERE title IS NULL;", "untitled"],
    ] as const) {
      const { kept } = await merged(
        ["later_0", "later_1", "by_hand", "later_2"],
        undefined,
        { by_hand: step },
      );
      const database = await kept("later_0");
      if (value === "untitled")
        change(database.at, "UPDATE notes SET title = NULL");
      await settle(await stops(database, "would be lost: `title`"), {
        heading: "`title`",
      });
      await run("migrate", database, []);
      expect(rows(database.at)).toEqual([{ ...row, heading: value }]);
      expect(contents(database.at)[1]!.name).toBe("archive");
      expect(contents(database.at)[1]!.rows).toEqual(
        value === "untitled" ? [] : [{ id: "my id", title: value }],
      );
    }
  });

  it("runs in the right place when an earlier migration renames the table", async () => {
    const { kept } = await merged(["table_0", "table_1", "table_2"]);
    const database = await kept("table_0");
    await settle(await stops(database, "`note`"), { note: 'upper("body")' });
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ ...row, note: "MY BODY" }]);
  });

  it("uses the default of the new column, and names it", async () => {
    const { out, kept } = await merged(["rename_0", "rename_1"]);
    await changeFile(join(out, "main", "0001_rename_1.sql"), (sql) =>
      sql.replace("`heading` text", "`heading` text DEFAULT 'none'"),
    );
    const database = await kept("rename_0");
    expect(await stops(database, "Else write 'none'.")).toContain("`title`");
    change(database.at, "UPDATE notes SET title = NULL");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ ...row, heading: "none" }]);
  });

  it("names the rename also when the snapshot is missing", async () => {
    const { meta, kept } = await merged(["rename_0", "rename_1"]);
    await rm(join(meta, "0001_snapshot.json"));
    const database = await kept("rename_0");
    await settle(await stops(database, "0001_snapshot.json from git"), {
      heading: "`title`",
    });
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ ...row, heading: "my title" }]);
  });
});

describe("a folder whose plain SQL is right", () => {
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
    /** Not solved yet: https://github.com/get-brickkit/brick/issues/434 */
    open?: boolean;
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
    },
    "a backfill in the same file": {
      steps: ["unique_0", "unique_1"],
      change: { unique_1: after("UPDATE __new_notes SET slug = lower(body);") },
      ran: ["unique_0"],
      rows: [{ ...row, slug: "my body" }],
    },
    "a backfill in the next migration": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: { fill: "UPDATE notes SET note = lower(body);" },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
    },
    "a repair that looks for the wrong value": {
      steps: ["main", "rebuild_add", "fill"],
      own: {
        fill: "UPDATE notes SET note = NULL, state = 'new' WHERE note = 'note';",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: null, state: "new" }],
    },
    "a backfill after the table got another name": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "ALTER TABLE `notes` RENAME TO `pages`;--> statement-breakpoint\nUPDATE pages SET note = lower(body);--> statement-breakpoint\nALTER TABLE `pages` RENAME TO `notes`;",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
    },
    "a backfill with a WITH and a list of columns": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "WITH it AS (SELECT id AS i, body AS b FROM notes) UPDATE notes SET (old, note) = (SELECT 'o', b FROM it WHERE i = notes.id);",
      },
      ran: ["main"],
      rows: [{ ...row, old: "o", note: "my body" }],
    },
    "a backfill that replaces each row": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "INSERT OR REPLACE INTO notes (id, body, old, note) SELECT id, body, old, lower(body) FROM notes;",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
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
    },
    "a backfill in two parts": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "UPDATE notes SET note = 'a' WHERE old = 'my old';--> statement-breakpoint\nUPDATE notes SET note = 'b' WHERE old IS NOT 'my old';",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "a" }],
    },
    "a backfill that a second statement works on": {
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "UPDATE notes SET note = body;--> statement-breakpoint\nUPDATE notes SET note = upper(note);--> statement-breakpoint\nUPDATE notes SET note = CASE WHEN note = 'note' THEN 'x' ELSE note END;",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "MY BODY" }],
    },
    "a backfill from a table with the same column": {
      open: true,
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "CREATE TABLE legacy (id text, note text);--> statement-breakpoint\nINSERT INTO legacy VALUES ('my id', 'real');--> statement-breakpoint\nUPDATE notes SET note = (SELECT note FROM legacy WHERE legacy.id = notes.id);",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "real" }],
    },
    "a backfill with a FROM and the same column": {
      open: true,
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "CREATE TABLE legacy (id text, note text);--> statement-breakpoint\nINSERT INTO legacy VALUES ('my id', 'real');--> statement-breakpoint\nUPDATE notes SET note = legacy.note FROM legacy WHERE legacy.id = notes.id;",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "real" }],
    },
    "a backfill with a condition on the new column": {
      open: true,
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: "UPDATE notes SET note = lower(body) WHERE note NOT LIKE '%-%';",
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
    },
    "a new column that the next migration makes NOT NULL": {
      open: true,
      steps: ["strict_0", "strict_1", "strict_2"],
      ran: ["strict_0"],
      rows: [{ ...row, note: "note" }],
    },
    "the same in a new database with a row": {
      open: true,
      steps: ["strict_0", "strict_1", "strict_2"],
      change: { strict_0: seeded("INSERT INTO notes VALUES ('s', 'b');") },
      rows: [{ id: "s", body: "b", note: "note" }],
    },
    "a value that is the name of its column": {
      open: true,
      steps: ["main", "rebuild_add_required", "fill"],
      own: { fill: "UPDATE notes SET note = 'note';" },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "note" }],
    },
    "a trigger that fills the new column": {
      open: true,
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
    },
    "a new NOT NULL column that a later migration drops": {
      open: true,
      steps: ["main", "rebuild_add_required", "gone"],
      own: { gone: "ALTER TABLE `notes` DROP COLUMN `note`;" },
      ran: ["main"],
      rows: [{ ...row, old: "my old" }],
    },
    "a hand-written rebuild that fills the new column": {
      open: true,
      steps: ["main", "rebuild_add_required", "fill"],
      own: {
        fill: 'CREATE TABLE `__new_notes` (`id` text PRIMARY KEY NOT NULL, `body` text, `old` text, `note` text NOT NULL);--> statement-breakpoint\nINSERT INTO `__new_notes`("id", "body", "old", "note") SELECT "id", "body", "old", lower("body") FROM `notes`;--> statement-breakpoint\nDROP TABLE `notes`;--> statement-breakpoint\nALTER TABLE `__new_notes` RENAME TO `notes`;',
      },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
    },
    "a backfill of main.notes": {
      open: true,
      steps: ["main", "rebuild_add_required", "fill"],
      own: { fill: "UPDATE main.notes SET note = lower(body);" },
      ran: ["main"],
      rows: [{ ...row, old: "my old", note: "my body" }],
    },
    "a real value that is the name of its column": {
      open: true,
      steps: ["rename_0", "rename_1", "fill"],
      change: {
        rename_1: after(
          "UPDATE `__new_notes` SET `heading` = (SELECT `title` FROM `notes` WHERE `notes`.`id` = `__new_notes`.`id`);",
        ),
      },
      own: { fill: "SELECT 1;" },
      ran: ["rename_0"],
      prepare: "UPDATE notes SET title = 'heading'",
      rows: [{ ...row, heading: "heading" }],
    },
    "a new database beside a table that has the name of a column": {
      open: true,
      steps: ["unique_0", "unique_1"],
      change: { unique_0: seeded("INSERT INTO notes VALUES ('s', 'b');") },
      prepare: "CREATE TABLE body (n integer)",
      rows: [{ id: "s", body: "b", slug: "slug" }],
    },
    "a table that a later migration empties": {
      steps: ["rename_0", "rename_1", "clear"],
      own: { clear: "DELETE FROM notes;" },
      ran: ["rename_0"],
      rows: [],
    },
    "a CHECK on a row of a new database": {
      steps: ["checked_0", "checked_1"],
      change: { checked_0: seeded("INSERT INTO notes VALUES ('s', 'b');") },
      rows: [{ id: "s", body: "b", price: "price" }],
    },
    "a row of a new database in a file with another table": {
      steps: ["unique_0", "unique_1"],
      change: { unique_0: seeded("INSERT INTO notes VALUES ('s', 'b');") },
      prepare: "CREATE TABLE elsewhere (n integer)",
      rows: [{ id: "s", body: "b", slug: "slug" }],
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
    },
    "one line of history that drops a column on purpose": {
      steps: ["main", "rebuild_drop"],
      ran: ["main"],
      rows: [row],
    },
  };
  for (const [name, folder] of Object.entries(FOLDERS))
    (folder.open ? it.failing : it)(`migrates the same: ${name}`, async () => {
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
      await run("generate", { out }, []);
      expect(await Bun.file(join(meta, "_journal.json")).exists()).toBe(false);
      for (const extra of (await readdir(join(out, "main")))
        .sort()
        .slice(steps.length))
        await rm(join(out, "main", extra), { recursive: true });
      await run("migrate", moved, []);
      expect(data(moved.at)).toEqual(data(plain.at));
    });

  it("stops for a rename beside SQL that does not write the new column", async () => {
    // Before the copy, on another table, for some rows, or only reading.
    for (const [sql, place] of [
      ["UPDATE notes SET title = trim(title);", "before"],
      ["DELETE FROM tags WHERE note_id NOT IN (SELECT id FROM notes);", "next"],
      ["DELETE FROM notes WHERE id = 'gone';", "next"],
      ["UPDATE notes SET heading = upper(heading);", "next"],
      [
        "DELETE FROM notes WHERE id = 'gone';--> statement-breakpoint\nALTER TABLE `notes` RENAME COLUMN `heading` TO `headline`;",
        "next",
      ],
      ["UPDATE notes SET heading = 'x' WHERE id = 'other';", "next"],
      [
        "UPDATE notes SET heading = 'x' FROM (SELECT 'other' AS i) WHERE id = i;",
        "next",
      ],
      [
        "UPDATE notes SET heading = 'x' WHERE id IS DISTINCT FROM 'my id';",
        "next",
      ],
      ["UPDATE notes SET heading = 'x' WHERE heading IS NULL;", "next"],
      ["REPLACE INTO notes (id, heading) VALUES ('other', 'x');", "next"],
      ["UPDATE notes SET body = 'heading = 1', id = id || 2 * 3;", "next"],
      ["UPDATE notes SET body = heading WHERE heading = 'x';", "next"],
      ["INSERT INTO log SELECT count(*), heading FROM notes;", "next"],
      [
        "/* UPDATE notes SET heading = 1 */ UPDATE notes SET body = 'b';",
        "next",
      ],
    ] as const) {
      const { out, kept } = await merged(
        ["rename_0", "rename_1", "by_hand"],
        undefined,
        { by_hand: place === "next" ? sql : "SELECT 1;" },
      );
      if (place === "before")
        await changeFile(
          join(out, "main", "0001_rename_1.sql"),
          (written) => `${sql}\n--> statement-breakpoint\n${written}`,
        );
      await stops(await kept("rename_0"), "would be lost: `title`");
    }
  });

  it("gives a backfill that looks for NULL what it looks for", async () => {
    const { kept } = await merged(["main", "rebuild_add", "fill"], undefined, {
      fill: "UPDATE notes SET note = lower(body) WHERE note IS NULL;",
    });
    const database = await kept("main");
    await run("migrate", database, []);
    expect(rows(database.at)).toMatchObject([
      { note: "my body", state: "new" },
    ]);
    // A NOT NULL column cannot hold the NULL that it looks for.
    const other = await merged(
      ["main", "rebuild_add_required", "fill"],
      undefined,
      { fill: "UPDATE notes SET note = lower(body) WHERE note IS NULL;" },
    );
    await stops(await other.kept("main"), "`note`");
  });

  it("looks at each new column on its own", async () => {
    const { kept } = await merged(
      ["two_renames_0", "two_renames_1", "by_hand"],
      undefined,
      { by_hand: "UPDATE notes SET c = 'c';" },
    );
    await stops(await kept("two_renames_0"), "would be lost: `a`, `b`");
    const other = await merged(["main", "rebuild_add", "by_hand"], undefined, {
      by_hand: "UPDATE notes SET note = 'mine' WHERE note = 'note';",
    });
    const database = await other.kept("main");
    await run("migrate", database, []);
    expect(rows(database.at)).toMatchObject([{ note: "mine", state: "new" }]);
  });

  it("does not take a statement on other columns, or a new row, for a repair", async () => {
    for (const by_hand of [
      "UPDATE notes SET old = upper(old);",
      "INSERT INTO notes (id, body, note) VALUES ('new', 'b', 'n');",
      "-- note\nUPDATE notes SET old = 'note';",
    ]) {
      const { kept } = await merged(
        ["main", "rebuild_add", "by_hand"],
        undefined,
        { by_hand },
      );
      const database = await kept("main");
      await run("migrate", database, []);
      expect(rows(database.at)[0]).toMatchObject({ id: "my id", note: null });
    }
  });

  it("does not count a repair that ran before", async () => {
    const own = { fill: "UPDATE notes SET note = lower(body);" };
    const { kept } = await merged(
      ["main", "rebuild_add_required", "fill"],
      undefined,
      own,
    );
    await run("migrate", await kept("main"), []);
    // It names the column, and ran before the rebuild.
    const before = await merged(
      ["main", "rebuild_add_required", "fill"],
      undefined,
      { fill: "UPDATE notes SET body = (SELECT body AS note);" },
    );
    await stops(await before.kept("main", "fill"), "`note`");
  });
});

describe("a copy that somebody changed", () => {
  it("stops when it reads a column that another branch dropped as a text", async () => {
    const { out, kept } = await merged([
      "rename_0",
      "rename_sibling",
      "rename_1",
    ]);
    await changeFile(join(out, "main", "0002_rename_1.sql"), (sql) =>
      sql.replace('"heading" FROM', '"title" FROM'),
    );
    await stops(await kept("rename_0", "rename_sibling"), 'reads "title"');
  });

  it("leaves out a column that another branch dropped", async () => {
    const { out, kept } = await merged(["main", "drop", "nullable"]);
    await changeFile(join(out, "main", "0002_nullable.sql"), (sql) =>
      sql.replace('SELECT "id", "body"', 'SELECT "id", upper("body")'),
    );
    const database = await kept("main", "drop");
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ id: "my id", body: "MY BODY" }]);
  });

  it("reads a comment in it as no item", async () => {
    const { out, kept } = await merged(["main", "rebuild_add_required"]);
    await changeFile(
      join(out, "main", "0001_rebuild_add_required.sql"),
      (sql) => sql.replace('SELECT "id"', 'SELECT /* a, b */ "id"'),
    );
    await stops(await kept("main"), "`note`");
  });

  it("still gets a value for a new column that the person left in it", async () => {
    const { out, kept } = await merged(["main", "rebuild_add"]);
    await changeFile(join(out, "main", "0001_rebuild_add.sql"), (sql) =>
      sql.replace('SELECT "id", "body"', 'SELECT "id", trim("body")'),
    );
    const database = await kept("main");
    await run("migrate", database, []);
    expect(rows(database.at)).toMatchObject([
      { id: "my id", body: "my body", note: null, state: "new" },
    ]);
  });
});

describe("a rebuild that follows a missing snapshot", () => {
  it("still gives a new column its value beside a comment", async () => {
    const { out, meta, kept } = await merged(["main", "rebuild_add"]);
    await rm(join(meta, "0001_snapshot.json"));
    await changeFile(join(out, "main", "0001_rebuild_add.sql"), (sql) =>
      sql.replace("FROM `notes`;", "FROM `notes` /* without title; */;"),
    );
    const database = await kept("main");
    await run("migrate", database, []);
    expect(rows(database.at)).toMatchObject([{ note: null, state: "new" }]);
  });

  it("says how to go on in a folder that was never merged", async () => {
    // Also for a column that no SQL can empty or drop first: it has a key or an index.
    for (const [steps, prepare, lost] of [
      [["main", "rebuild_drop"], [], "`old`"],
      [
        ["main", "rebuild_drop"],
        [
          "ALTER TABLE notes ADD COLUMN hand text NOT NULL DEFAULT 'x'",
          "CREATE INDEX on_hand ON notes (hand) WHERE hand > ''",
        ],
        "`old`, `hand`",
      ],
    ] as const) {
      const { meta, kept } = await merged([...steps]);
      const file = join(meta, "0001_snapshot.json");
      await rm(file);
      const database = await kept("main");
      change(database.at, ...prepare);
      const message = await stops(
        database,
        `would be lost: ${lost}`,
        `Restore ${file} from git`,
        `git log --all -- ${file}`,
        "only when you never merged two git branches",
        "nobody changed the table with `brick db push` or by hand",
      );
      await settle(message);
      await run("migrate", database, []);
      expect(rows(database.at)).toEqual([{ id: "my id", body: "my body" }]);
    }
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

describe("open cases of the new column, see #434", () => {
  /** A database for staging, and one for production with a value in every column. */
  const two = async (steps: Step[], prepare: string) => {
    const { kept } = await merged(steps);
    const staging = await kept(steps[0]!);
    const production = { ...staging, at: `${staging.at}.production` };
    await copyFile(staging.at, production.at);
    change(staging.at, prepare);
    return { staging, production };
  };

  it.failing(
    "an edit made for staging loses no column that only production fills",
    async () => {
      const { staging, production } = await two(
        ["two_renames_0", "two_renames_1"],
        "UPDATE notes SET b = NULL",
      );
      await settle(await stops(staging, "`a`"), { c: "`a`", d: "NULL" });
      await run("migrate", staging, []);
      await stops(production, "`b`");
    },
  );

  it.failing(
    "names a column without values here, when it can be the old name of a NOT NULL one",
    async () => {
      const { staging } = await two(
        ["rename_required_0", "rename_required_1"],
        "UPDATE notes SET title = ''",
      );
      change(staging.at, "ALTER TABLE notes ADD COLUMN junk text");
      await stops(staging, "`title`", "`junk`");
    },
  );

  it.failing(
    "a DELETE of some rows does not hide text that a later UPDATE changes",
    async () => {
      const { kept } = await merged(
        ["rename_0", "rename_1", "by_hand"],
        undefined,
        {
          by_hand:
            "DELETE FROM notes WHERE id = 'zz';--> statement-breakpoint\nUPDATE notes SET heading = upper(heading);",
        },
      );
      await stops(await kept("rename_0"), "`title`");
    },
  );
});
