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

beforeEach(Brick.resetGlobalRegistry);

const fixtures = join(import.meta.dir, "fixtures/db-0.16-branches");
const entry = join(import.meta.dir, "fixtures/db-app.ts");

type Step =
  | "main"
  | "title"
  | "more"
  | "nullable"
  | "rebuild_drop"
  | "drop"
  | "rebuild_add"
  | "rebuild_add_required";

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
      join(fixtures, `${step}.sql`),
      join(out, "main", `${tag}.sql`),
    );
    await copyFile(
      join(fixtures, `${step}.json`),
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
      const written = await readFile(join(fixtures, `${step}.sql`), "utf8");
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
    const names = db
      .query<{ name: string }, []>(
        "SELECT name FROM pragma_table_info('notes')",
      )
      .all();
    if (names.length)
      db.run(
        `INSERT INTO notes VALUES (${names.map((it) => `'my ${it.name}'`).join(", ")})`,
      );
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

/** Runs the example that a message ends with, word for word. */
const follow = (at: string, message: string) => {
  const db = new Database(at);
  db.run(/For example: (.*;)$/m.exec(message)![1]!);
  db.close();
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
      // A new database has no value to lose, and would lack the column.
      if (steps[1] === "title") await stops(await kept(), reason);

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
    const reason = "0001_nullable and 0001_title in";
    await stops(await kept(), reason, "does not copy old");
    await stops(await kept("main", "title"), reason);
  });

  it("stops with one number twice, when an index would go", async () => {
    const { kept } = await merged(["main", "nullable", "title"], [0, 1, 1]);
    const database = await kept("main");
    const db = new Database(database.at);
    db.run("CREATE INDEX on_body ON notes (body)");
    db.close();
    await stops(database, "does not make again the index on_body");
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
    const { kept } = await merged(["main", "title", "nullable"], [0, 1, 1]);
    const database = await kept("main", "nullable");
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
      "drops the empty column old",
    );
    expect(await run("push", empty, ["body"])).toContain("no schema changes");
    await stops(await kept("main"), "does not copy old");
  });

  it("makes up no value for a column that the other branch dropped", async () => {
    // 0.16 wrote the copy with double quotes, where SQLite reads a missing name as a text.
    const { kept } = await merged(["main", "drop", "nullable"], [0, 1, 1]);
    await stops(await kept("main", "drop"), "copies the missing column old");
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
    follow(
      database.at,
      await stops(database, "adds the column note to notes. It is NOT NULL"),
    );
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ ...own, note: "a value" }]);
    const empty = await kept();
    await run("migrate", empty, []);
    expect(rows(empty.at)).toEqual([]);
  });

  it("stops when the database lacks a column that the rebuild knew", async () => {
    const { kept } = await merged(["main", "nullable"]);
    const database = await kept("main");
    const db = new Database(database.at);
    db.run("ALTER TABLE notes DROP COLUMN old");
    db.close();
    follow(
      database.at,
      await stops(database, "copies the column old, which this database lacks"),
    );
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ ...own, old: null }]);
  });

  it("stops when somebody changed the copy and left the new column in it", async () => {
    const { out, kept } = await merged(["main", "rebuild_add"]);
    const file = join(out, "main", "0001_rebuild_add.sql");
    const written = await readFile(file, "utf8");
    await writeFile(
      file,
      written.replace('SELECT "id", "body"', `SELECT "id", trim("body")`),
    );
    const database = await kept("main");
    await stops(database, "copies the column note");
    // An alias of that name reads no column.
    await writeFile(
      file,
      written.replace(
        /SELECT .* FROM/,
        `SELECT "id", trim("body"), "old", 'mine' AS "note", 'done' FROM`,
      ),
    );
    await run("migrate", database, []);
    expect(rows(database.at)).toMatchObject([
      { ...own, note: "mine", state: "done" },
    ]);
  });
});

describe("the message of a folder that was never merged and lost a snapshot", () => {
  it("says how to go on when the migration drops or adds a column", async () => {
    for (const [step, reason, row] of [
      ["rebuild_drop", "does not copy old", { id: "my id", body: "my body" }],
      [
        "rebuild_add_required",
        "copies the missing column note",
        { id: "my id", body: "my body", old: "my old", note: "a value" },
      ],
    ] as const) {
      const { meta, kept } = await merged(["main", step]);
      const lost = join(meta, "0001_snapshot.json");
      await rm(lost);
      const database = await kept("main");
      const message = await stops(
        database,
        reason,
        `Restore ${lost} from git`,
        `git log --all -- ${lost}`,
        "If you never merged two git branches",
        "nobody changed this table with `brick db push` or by hand",
      );
      follow(database.at, message);
      await run("migrate", database, []);
      expect(rows(database.at)).toEqual([row]);
    }
  });
});

describe("generate on merged branches of Brick 0.16", () => {
  /** Changes the snapshot with this number in `meta/`. */
  const edit = async (
    meta: string,
    number: string,
    change: Record<string, unknown>,
  ) => {
    const file = join(meta, `${number}_snapshot.json`);
    const snapshot = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...snapshot, ...change }));
  };

  it("sees two branches that each wrote a first migration", async () => {
    const { out, meta } = await merged(["main", "title"]);
    await edit(meta, "0001", {
      prevId: "00000000-0000-0000-0000-000000000000",
    });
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

describe("a rebuild that follows a missing snapshot", () => {
  it("says how to drop a NOT NULL column that has an index", async () => {
    const { meta, kept } = await merged(["main", "rebuild_drop"]);
    await rm(join(meta, "0001_snapshot.json"));
    const database = await kept("main");
    const db = new Database(database.at);
    db.run("ALTER TABLE notes ADD COLUMN hand text NOT NULL DEFAULT 'x'");
    db.run("CREATE INDEX on_hand ON notes (hand)");
    db.run("UPDATE notes SET old = NULL");
    db.close();
    follow(database.at, await stops(database, "does not copy hand"));
    await run("migrate", database, []);
    expect(rows(database.at)).toEqual([{ id: "my id", body: "my body" }]);
  });

  it("keeps a column that it adds again, in a new database", async () => {
    const { out, meta, kept } = await merged(["main", "drop", "nullable"]);
    await rm(join(meta, "0002_snapshot.json"));
    await run("generate", { out }, ["body", "old"]).catch(String);
    const empty = await kept();
    await run("migrate", empty, []);
    expect(await run("push", empty, ["body", "old"])).toContain(
      "no schema changes",
    );
  });

  it("does not take a drop before it for that of another branch", async () => {
    // `old` goes, and the rebuild, whose snapshot is lost, adds it again.
    const { out, meta, kept } = await merged(["main", "drop", "nullable"]);
    const database = await kept("main", "drop");
    await rm(join(meta, "0002_snapshot.json"));
    const reason = "copies the missing column old";
    await stops(database, reason);
    // The folder that `generate` moved: git had the snapshot in `meta/`.
    await run("generate", { out }, ["body"]).catch(String);
    await stops(database, reason, `snapshot.json ${meta}`);
  });

  it("lets SQLite number an INTEGER PRIMARY KEY that it adds", async () => {
    const { out, meta, kept } = await merged(["main", "rebuild_add"]);
    const file = join(out, "main", "0001_rebuild_add.sql");
    const written = await readFile(file, "utf8");
    await writeFile(
      file,
      written
        .replace("`id` text PRIMARY KEY NOT NULL", "`id` text NOT NULL")
        .replace("`note` text", "`note` integer PRIMARY KEY NOT NULL"),
    );
    expect(await readdir(meta)).toContain("0001_snapshot.json");
    const database = await kept("main");
    const db = new Database(database.at);
    db.run("INSERT INTO notes VALUES ('second', 'b', 'o')");
    db.close();
    await run("migrate", database, []);
    expect(rows(database.at)).toMatchObject([
      { id: "my id", note: 1 },
      { id: "second", note: 2 },
    ]);
  });
});
