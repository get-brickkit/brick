import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
  spyOn,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { cp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SQL } from "bun";
import * as Brick from "@brickkit/core";
import { Effect } from "effect";
import {
  pgTable,
  text as pgText,
} from "../../core/node_modules/drizzle-orm/pg-core";
import {
  sqliteTable,
  text as sqliteText,
} from "../../core/node_modules/drizzle-orm/sqlite-core";
import { runDbCommand } from "../src/db";
import { runsIf, tempProject } from "./helpers";

// `brick db generate` after two git branches, each with migrations, are merged.

setDefaultTimeout(60_000);

beforeEach(Brick.resetGlobalRegistry);

const entry = join(import.meta.dir, "fixtures/db-app.ts");
const url = process.env.TEST_DATABASE_URL;
const onPostgres = runsIf(
  Boolean(url),
  "set TEST_DATABASE_URL to apply merged migrations on Postgres",
);
const name = `brick_branches_${randomUUID().slice(0, 8)}`;
const target = new URL(url ?? "postgres://localhost/unused");
target.pathname = `/${name}`;
const admin = new SQL(url ?? "postgres://localhost/unused", { max: 1 });
beforeAll(async () => {
  if (onPostgres) await admin.unsafe(`CREATE DATABASE ${name}`);
});
afterAll(async () => {
  if (onPostgres)
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.close();
});

/** The schema of a branch: columns by table. A `x>notes.id` column references it. */
type Schema = Record<string, string[]>;

const MAIN: Schema = { notes: ["body!"], tags: [] };

for (const engine of ["sqlite", "postgres"] as const) {
  const postgres = engine === "postgres";

  function tablesOf(schema: Schema) {
    const table = (postgres ? pgTable : sqliteTable) as typeof sqliteTable;
    const text = (postgres ? pgText : sqliteText) as typeof sqliteText;
    const tables: Record<string, any> = {};
    for (const [name, columns] of Object.entries(schema))
      tables[name] = table(name, {
        ...(!columns.includes("key") && { id: text("id").primaryKey() }),
        ...Object.fromEntries(
          columns.map((column) => {
            if (column === "key") return ["key", text("key").primaryKey()];
            const [own, target] = column.split(">") as [string, string?];
            if (target) {
              const [to, key] = target.split(".") as [string, string];
              return [own, text(own).references(() => tables[to][key])];
            }
            return column.endsWith("!")
              ? [own.slice(0, -1), text(own.slice(0, -1)).notNull()]
              : [own, text(own)];
          }),
        ),
      });
    return tables;
  }

  const databaseOf = (schema: Schema, at?: string) =>
    Brick.Database("notes", {
      ...(postgres
        ? { postgres: at ?? "postgres://localhost/unused" }
        : { sqlite: at ?? ":memory:" }),
      tables: tablesOf(schema),
    } as any);

  /** `brick db <command>` on an app with `schema`; returns what it printed. */
  async function run(
    command: "generate" | "migrate" | "push",
    schema: Schema,
    out: string,
    options: { name?: string; at?: string } = {},
  ) {
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation(
      (...args) => void lines.push(args.join(" ")),
    );
    Brick.resetGlobalRegistry();
    try {
      const database = databaseOf(schema, options.at) as any;
      const service = Brick.Service("notes", { database });
      const app = Brick.App({ services: [service], requestLogging: false });
      await runDbCommand(command, app, { entry, out, name: options.name });
      return lines.join("\n");
    } finally {
      log.mockRestore();
    }
  }

  const folders = async (out: string) =>
    (await readdir(join(out, "notes"))).sort();
  const fileOf = async (out: string, name: string, file: string) =>
    join(
      out,
      "notes",
      (await folders(out)).find((folder) => folder.endsWith(`_${name}`))!,
      file,
    );
  const sqlOf = async (out: string, name: string) =>
    readFile(await fileOf(out, name, "migration.sql"), "utf8");
  const snapshotOf = async (out: string, name: string) =>
    JSON.parse(
      await readFile(await fileOf(out, name, "snapshot.json"), "utf8"),
    );

  /**
   * A migrations folder as git leaves it when branches from one `main` are
   * merged. Each branch runs `generate` for each of its schemas in turn, and
   * its migrations are named `<branch>1`, `<branch>2` and so on.
   */
  async function merged(
    branches: Record<string, Schema[]>,
    main?: (out: string) => Promise<unknown>,
  ) {
    const root = await tempProject("db-branches");
    const out = join(root, "drizzle");
    await (main ?? ((at) => run("generate", MAIN, at, { name: "main" })))(out);
    for (const [branch, schemas] of Object.entries(branches)) {
      const checkout = join(root, branch);
      if (main !== nothing) await cp(out, checkout, { recursive: true });
      for (const [index, schema] of schemas.entries())
        await run("generate", schema, checkout, {
          name: `${branch}${index + 1}`,
        });
    }
    for (const branch of Object.keys(branches))
      await cp(join(root, branch), out, { recursive: true });
    return out;
  }
  const nothing = async () => {};

  const applies = !postgres || onPostgres;
  /** An empty database. Postgres has one here, so this ends the use of the one before. */
  async function newDatabase(out: string) {
    if (!postgres) return join(out, "..", `${randomUUID()}.db`);
    const db = new SQL(target.href, { max: 1 });
    await db.unsafe("DROP SCHEMA IF EXISTS drizzle CASCADE");
    await db.unsafe("DROP SCHEMA public CASCADE");
    await db.unsafe("CREATE SCHEMA public");
    await db.close();
    return target.href;
  }

  /** The folder brings a database to `schema`: after it, `push` finds nothing to change. */
  async function reaches(schema: Schema, out: string, at?: string) {
    if (!applies) return;
    const database = at ?? (await newDatabase(out));
    await run("migrate", schema, out, { at: database });
    expect(await run("push", schema, out, { at: database })).toContain(
      "no schema changes",
    );
    if (at) return;
    // An app that migrates at startup, with `migrateDatabase`.
    Brick.resetGlobalRegistry();
    const startup = await newDatabase(out);
    const handle = databaseOf(schema, startup) as any;
    await Effect.runPromise(
      Brick.migrateDatabase(handle, join(out, "notes")).pipe(
        Effect.provide(handle.layer),
      ) as Effect.Effect<void>,
    );
    expect(await run("push", schema, out, { at: startup })).toContain(
      "no schema changes",
    );
  }

  describe(`brick db generate after a merge of git branches, on ${engine}`, () => {
    it("combines branches that changed different tables", async () => {
      const a = { ...MAIN, notes: ["body!", "title"] };
      const b = { ...MAIN, comments: ["note>notes.id"] };
      const c = { ...MAIN, tags: ["label"] };
      const both = { ...a, comments: b.comments, tags: c.tags };
      const out = await merged({ a: [a], b: [b], c: [c] });
      expect(await run("generate", both, out)).toContain("no schema changes");
      await reaches(both, out);

      // The next migration holds its own change, and follows every branch.
      const next = { ...both, tags: ["label", "color"] };
      await run("generate", next, out, { name: "next" });
      const sql = await sqlOf(out, "next");
      expect(sql).toMatch(/^ALTER TABLE .tags. ADD (COLUMN )?.color. text;$/);
      const ids = await Promise.all(
        ["a1", "b1", "c1"].map(
          async (name) => (await snapshotOf(out, name)).id,
        ),
      );
      expect((await snapshotOf(out, "next")).prevIds).toEqual(ids);
      expect(await run("generate", next, out)).toContain("no schema changes");
      await reaches(next, out);
    });

    it("applies the other branch's migrations to a database that ran one branch", async () => {
      if (!applies) return;
      const a = { ...MAIN, notes: ["body!", "title"] };
      const b = { ...MAIN, tags: ["label"] };
      const out = await merged({ a: [a], b: [b] });
      const at = await newDatabase(out);
      await run("migrate", b, join(out, "..", "b"), { at });
      const both = { ...a, tags: b.tags };
      expect(await run("generate", both, out)).toContain("no schema changes");
      await reaches(both, out, at);
    });

    it("combines a table one branch dropped with a table the other changed", async () => {
      const a = { notes: MAIN.notes! };
      const b = { ...MAIN, notes: ["body!", "title"] };
      const out = await merged({ a: [a], b: [b] });
      const both = { notes: b.notes };
      expect(await run("generate", both, out)).toContain("no schema changes");
      await reaches(both, out);
    });

    const title = { ...MAIN, notes: ["body!", "title"] };
    const pinned = { ...MAIN, notes: ["body!", "pinned"] };
    const both = { ...MAIN, notes: ["body!", "title", "pinned"] };

    it("stops when both changed one table, and generates again once a branch's folders are deleted", async () => {
      const color = { ...pinned, tags: ["color"] };
      const wanted = { ...both, tags: ["color"] };
      const out = await merged({ a: [title], b: [pinned, color] });
      const before = await folders(out);
      const [, a1, b1, b2] = before as [string, string, string, string];
      const message = await run("generate", wanted, out).catch(String);
      expect(message).toContain(`${a1} and ${b2}`);
      expect(message).toMatch(/changes to (public\.)?notes cannot/);
      expect(message).toContain(`ran ${b1}, ${b2}: delete those folders`);
      expect(await folders(out)).toEqual(before);

      for (const folder of [b1, b2])
        await rm(join(out, "notes", folder), { recursive: true });
      await run("generate", wanted, out, { name: "again" });
      const sql = await sqlOf(out, "again");
      expect(sql).toContain("pinned");
      expect(sql).toContain("color");
      expect(sql).not.toContain("title");
      await reaches(wanted, out);
    });

    it("goes on after both ids are in prevIds, for databases that ran both branches", async () => {
      const out = await merged({ a: [title], b: [pinned] });
      const kept = applies ? await newDatabase(out) : undefined;
      if (kept) await run("migrate", both, out, { at: kept });
      const message = await run("generate", both, out).catch(String);
      const id = (await snapshotOf(out, "a1")).id;
      const file = await fileOf(out, "b1", "snapshot.json");
      expect(message).toContain(
        `add ${JSON.stringify(id)} to \`prevIds\` in ${file}`,
      );

      const snapshot = await snapshotOf(out, "b1");
      snapshot.prevIds.push(id);
      await writeFile(file, JSON.stringify(snapshot));
      await run("generate", both, out, { name: "merge" });
      expect(await sqlOf(out, "merge")).toMatch(
        /^ALTER TABLE .notes. ADD (COLUMN )?.title. text;$/,
      );
      await writeFile(await fileOf(out, "merge", "migration.sql"), "SELECT 1;");
      expect(await run("generate", both, out)).toContain("no schema changes");
      if (kept) await reaches(both, out, kept);
      await reaches(both, out);
    });

    it("stops when both made the same change, and one of them is enough", async () => {
      const out = await merged({ a: [title], b: [title] });
      const message = await run("generate", title, out).catch(String);
      expect(message).toMatch(/changes to (public\.)?notes cannot/);
      const [, , b1] = await folders(out);
      await rm(join(out, "notes", b1!), { recursive: true });
      expect(await run("generate", title, out)).toContain("no schema changes");
      await reaches(title, out);
    });

    it("stops when a branch changed a table and changed it back", async () => {
      const out = await merged({ a: [title], b: [pinned, MAIN] });
      expect(await run("generate", title, out).catch(String)).toMatch(
        /changes to (public\.)?notes cannot/,
      );
    });

    it("stops when a branch references a column the other removed", async () => {
      const comments = { ...MAIN, comments: ["note>notes.id"] };
      const key = { ...MAIN, notes: ["key", "body!"] };
      for (const branches of [
        { a: [comments], b: [key] },
        { a: [key], b: [comments] },
      ]) {
        const out = await merged(branches);
        expect(
          await run(
            "generate",
            { ...key, comments: ["note>notes.key"] },
            out,
          ).catch(String),
        ).toMatch(/changes to (public\.)?comments cannot/);
      }
    });

    it("combines two first migrations of different tables, and stops on one table", async () => {
      const a = { notes: ["body!"] };
      const b = { tags: ["label"] };
      const apart = await merged({ a: [a], b: [b] }, nothing);
      expect(await run("generate", { ...a, ...b }, apart)).toContain(
        "no schema changes",
      );
      await reaches({ ...a, ...b }, apart);
      const same = await merged({ a: [a], b: [a] }, nothing);
      expect(await run("generate", a, same).catch(String)).toMatch(
        /changes to (public\.)?notes cannot/,
      );
    });

    it("combines a branch that went on after its first merge", async () => {
      const b = { ...MAIN, tags: ["label"] };
      const out = await merged({ a: [title], b: [b] });
      const branch = join(out, "..", "b");
      // On main, after the merge.
      const main = { ...title, tags: ["label"], rooms: [] };
      await run("generate", main, out, { name: "c" });
      // On the branch, which has not seen that.
      const more = { ...b, tags: ["label", "color"] };
      await run("generate", more, branch, { name: "b2" });
      await cp(branch, out, { recursive: true });
      const all = { ...main, tags: more.tags };
      expect(await run("generate", all, out)).toContain("no schema changes");
      await reaches(all, out);
    });

    it("keeps what a migration after the merge took back, when a branch went on", async () => {
      const b = { ...MAIN, tags: ["label"] };
      const out = await merged({ a: [title], b: [b] });
      const branch = join(out, "..", "b");
      const more = { ...b, rooms: [] };
      await run("generate", more, branch, { name: "b2" });
      // On main, after the merge and after b2: the label goes.
      await Bun.sleep(1000);
      await run("generate", title, out, { name: "c" });
      await cp(branch, out, { recursive: true });
      const all = { ...title, rooms: [] };
      expect(await run("generate", all, out)).toContain("no schema changes");
      await reaches(all, out);
    });

    it("stops when the snapshots follow each other in a circle", async () => {
      const out = await merged({});
      const file = await fileOf(out, "main", "snapshot.json");
      const snapshot = await snapshotOf(out, "main");
      snapshot.prevIds = [snapshot.id];
      await writeFile(file, JSON.stringify(snapshot));
      expect(await run("generate", title, out).catch(String)).toContain(
        "follow each other in a circle",
      );
    });

    it("combines branches made after a folder Brick 0.16 wrote, whose snapshots have no prevIds", async () => {
      // The 0.16 fixture's own tables, moved to the new layout, then a second old snapshot after it.
      const out = await merged({}, async (at) => {
        await cp(join(import.meta.dir, "fixtures/db-0.16", engine), at, {
          recursive: true,
        });
        const notes = join(at, "notes");
        const meta = join(notes, "meta");
        const journal = JSON.parse(
          await readFile(join(meta, "_journal.json"), "utf8"),
        );
        const [first] = journal.entries;
        journal.entries.push({
          ...first,
          idx: 1,
          when: first.when + 60_000,
          tag: "0001_title",
        });
        const old = JSON.parse(
          await readFile(join(meta, "0000_snapshot.json"), "utf8"),
        );
        expect(old.prevIds).toBeUndefined();
        const table = old.tables[postgres ? "public.notes" : "notes"];
        table.columns.title = {
          ...table.columns.body,
          name: "title",
          notNull: false,
        };
        // As after 0.16 branches: it does not name the snapshot before it.
        const second = { ...old, id: randomUUID() };
        await writeFile(join(meta, "_journal.json"), JSON.stringify(journal));
        await writeFile(
          join(meta, "0001_snapshot.json"),
          JSON.stringify(second),
        );
        await writeFile(
          join(notes, "0001_title.sql"),
          postgres
            ? 'ALTER TABLE "notes" ADD COLUMN "title" text;'
            : "ALTER TABLE `notes` ADD `title` text;",
        );
      });
      // These drop the fixture's other tables, so the branches start from this app's.
      const base = { ...MAIN, notes: ["body!", "title"] };
      expect(await run("generate", base, out, { name: "main" })).toContain(
        "wrote",
      );
      expect(await sqlOf(out, "main")).not.toContain("title");
      const root = join(out, "..");
      const a = { ...base, notes: ["body!", "title", "pinned"] };
      const b = { ...base, tags: ["label"] };
      for (const [name, schema] of Object.entries({ a, b })) {
        await cp(out, join(root, name), { recursive: true });
        await run("generate", schema, join(root, name), { name });
      }
      for (const name of ["a", "b"])
        await cp(join(root, name), out, { recursive: true });
      const all = { ...a, tags: b.tags };
      expect(await run("generate", all, out)).toContain("no schema changes");
      await reaches(all, out);
    });
  });

  if (!postgres)
    it("writes the column back that the other branch's SQLite rebuild dropped", async () => {
      const a = { ...MAIN, notes: ["body!", "title"] };
      const b = { ...MAIN, notes: ["body"] };
      const wanted = { ...MAIN, notes: ["body", "title"] };
      const out = await merged({ a: [a], b: [b] });
      const kept = await newDatabase(out);
      await run("migrate", wanted, out, { at: kept });
      expect(await run("generate", wanted, out).catch(String)).toContain(
        "changes to notes cannot",
      );
      const snapshot = await snapshotOf(out, "b1");
      snapshot.prevIds.push((await snapshotOf(out, "a1")).id);
      await writeFile(
        await fileOf(out, "b1", "snapshot.json"),
        JSON.stringify(snapshot),
      );
      // The rebuild lost the column, so this time the change is not a repeat.
      await run("generate", wanted, out, { name: "merge" });
      await reaches(wanted, out, kept);
      await reaches(wanted, out);
    });
}
