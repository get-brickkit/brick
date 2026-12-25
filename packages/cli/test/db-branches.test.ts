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
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { cp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SQL } from "bun";
import * as Brick from "@brickkit/core";
import { Effect } from "effect";
import {
  integer,
  pgEnum,
  pgSchema,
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
type Columns = Record<string, string[]>;
/** Those, or a function that makes drizzle tables. */
type Schema = Columns | (() => Record<string, unknown>);

const MAIN = { notes: ["body!"], tags: [] };

for (const engine of ["sqlite", "postgres"] as const) {
  const postgres = engine === "postgres";

  function tablesOf(schema: Schema) {
    if (typeof schema === "function") return schema();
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
    await db.unsafe("DROP SCHEMA IF EXISTS app CASCADE");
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
      const a = { notes: MAIN.notes };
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
      expect(message).toMatch(/did to (public\.)?notes cannot/);
      expect(message).toContain(
        `delete the folders of a branch that no database you keep ran, either ${a1}, or ${b1}, ${b2}`,
      );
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

    it("goes on when one kept database ran only one branch and another only the other", async () => {
      const out = await merged({ a: [title], b: [pinned] });
      const message = await run("generate", both, out).catch(String);
      expect(message).toContain("ran both, or one ran each");
      const snapshot = await snapshotOf(out, "b1");
      snapshot.prevIds.push((await snapshotOf(out, "a1")).id);
      await writeFile(
        await fileOf(out, "b1", "snapshot.json"),
        JSON.stringify(snapshot),
      );
      await run("generate", both, out, { name: "merge" });
      // The title: the database that ran only b gets it from a1.
      expect(await sqlOf(out, "merge")).toContain("title");
      expect(message).toContain("or get from a folder they have not run");
      await writeFile(await fileOf(out, "merge", "migration.sql"), "SELECT 1;");
      if (applies)
        for (const [branch, schema] of [
          ["a", title],
          ["b", pinned],
        ] as const) {
          const kept = await newDatabase(out);
          await run("migrate", schema, join(out, "..", branch), { at: kept });
          await reaches(both, out, kept);
        }
      await reaches(both, out);
      expect(await run("generate", both, out)).toContain("no schema changes");
    });

    it("stops when both made the same change, and one of them is enough", async () => {
      const out = await merged({ a: [title], b: [title] });
      const message = await run("generate", title, out).catch(String);
      expect(message).toMatch(/did to (public\.)?notes cannot/);
      const [, , b1] = await folders(out);
      await rm(join(out, "notes", b1!), { recursive: true });
      expect(await run("generate", title, out)).toContain("no schema changes");
      await reaches(title, out);
    });

    it("stops when a branch changed a table and changed it back", async () => {
      const out = await merged({ a: [title], b: [pinned, MAIN] });
      expect(await run("generate", title, out).catch(String)).toMatch(
        /did to (public\.)?notes cannot/,
      );
    });

    it("generates the older branch again for a kept database that ran only the later one", async () => {
      const out = await merged({ a: [title], b: [pinned] });
      const kept = applies ? await newDatabase(out) : undefined;
      if (kept)
        await run("migrate", pinned, join(out, "..", "b"), { at: kept });
      const [, a1] = await folders(out);
      await rm(join(out, "notes", a1!), { recursive: true });
      await run("generate", both, out, { name: "again" });
      expect(await sqlOf(out, "again")).toMatch(
        /^ALTER TABLE .notes. ADD (COLUMN )?.title. text;$/,
      );
      if (kept) await reaches(both, out, kept);
      await reaches(both, out);
    });

    it("names a snapshot that is missing, not two branches", async () => {
      const out = await merged({ a: [title, both] });
      const [main, a1, a2] = await folders(out);
      await rm(join(out, "notes", a1!, "snapshot.json"));
      const message = await run("generate", both, out).catch(String);
      expect(message).toContain(`${a2} follows a snapshot that is missing`);
      expect(message).toContain(`Without a snapshot.json: ${a1}.`);
      expect(message).not.toContain("two git branches");
      expect(message).toContain(`That is the id of ${main}.`);
      expect(message).toContain(`delete ${a1}, ${a2} and run`);
      await rm(join(out, "notes", a2!, "snapshot.json"));
      expect(await run("generate", both, out).catch(String)).toContain(
        `${join(a2!, "snapshot.json")} is missing; restore it from git.`,
      );
      for (const folder of [a1!, a2!])
        await rm(join(out, "notes", folder), { recursive: true });
      await run("generate", both, out, { name: "again" });
      await reaches(both, out);
    });

    it("goes on without a lost snapshot, when a kept database ran the folders", async () => {
      const all = { ...both, tags: ["color"] };
      const out = await merged({ a: [title, both, all] });
      const kept = applies ? await newDatabase(out) : undefined;
      if (kept) await run("migrate", all, out, { at: kept });
      const [main, a1, a2] = await folders(out);
      const file = await fileOf(out, "a2", "snapshot.json");
      const follow = async (prevIds: string[]) => {
        const snapshot = await snapshotOf(out, "a2");
        await writeFile(file, JSON.stringify({ ...snapshot, prevIds }));
      };
      // A snapshot in the middle: the next one follows the one before it.
      await rm(join(out, "notes", a1!, "snapshot.json"));
      const { id } = await snapshotOf(out, "main");
      const middle = await run("generate", all, out).catch(String);
      expect(middle).toContain(`set \`prevIds\` to ["${id}"] in ${file}`);
      await follow([id]);
      expect(await run("generate", all, out)).toContain("no schema changes");
      if (kept) await reaches(all, out, kept);
      await reaches(all, out);

      // A squashed history, and a branch from before it: the oldest one follows none.
      await follow([randomUUID()]);
      for (const folder of [main!, a1!])
        await rm(join(out, "notes", folder), { recursive: true });
      const late = join(out, "notes", "29990101000000_late");
      await cp(join(out, "notes", a2!), late, { recursive: true });
      const snapshot = await snapshotOf(out, "a2");
      await writeFile(
        join(late, "snapshot.json"),
        JSON.stringify({ ...snapshot, id: randomUUID(), prevIds: [id] }),
      );
      expect(await run("generate", all, out).catch(String)).toContain(
        `set \`prevIds\` to [] in ${file}`,
      );
    });

    it("does not take another branch's snapshot for the lost one's, when its folder sorts between", async () => {
      const b = { ...MAIN, tags: ["color"] };
      const out = await merged({ a: [title, both], b: [b] });
      const [, a1] = await folders(out);
      // main, a1 (lost), b1, a2
      const [b1, a2] = ["b1", "a2"].map((name, index) =>
        join(out, "notes", `2999010100000${index}_${name}`),
      );
      await rename(join(await fileOf(out, "b1", "migration.sql"), ".."), b1!);
      await rename(join(await fileOf(out, "a2", "migration.sql"), ".."), a2!);
      await rm(join(out, "notes", a1!, "snapshot.json"));
      const { id } = await snapshotOf(out, "main");
      const all = { ...both, tags: ["color"] };
      const message = await run("generate", all, out).catch(String);
      expect(message).toContain(`set \`prevIds\` to ["${id}"]`);
      expect(message).toContain("where the branches parted");
    });

    it("names two snapshots with one id", async () => {
      const color = { ...MAIN, tags: ["color"] };
      const out = await merged({ a: [title], b: [color] });
      const [, a1, b1] = await folders(out);
      const file = await fileOf(out, "b1", "snapshot.json");
      const snapshot = await snapshotOf(out, "b1");
      const { id } = await snapshotOf(out, "a1");
      await writeFile(file, JSON.stringify({ ...snapshot, id }));
      const wanted = { ...title, tags: ["color"] };
      const message = await run("generate", wanted, out).catch(String);
      expect(message).toContain(`${a1} and ${b1} have the same id`);
      // What it says to do.
      await writeFile(file, JSON.stringify({ ...snapshot, id: randomUUID() }));
      expect(await run("generate", wanted, out)).toContain("no schema changes");
    });

    it("writes for no database when another cannot go on", async () => {
      const out = await merged({ a: [title], b: [pinned] });
      const database = databaseOf(both) as any;
      const first = Brick.Database("first", {
        sqlite: ":memory:",
        tables: { rooms: sqliteTable("rooms", { id: sqliteText("id") }) },
      });
      Brick.resetGlobalRegistry();
      const app = Brick.App({
        services: [
          Brick.Service("first", { database: first }),
          Brick.Service("notes", { database }),
        ],
        requestLogging: false,
      });
      expect(
        await runDbCommand("generate", app, { entry, out }).catch(String),
      ).toContain("No migration was written");
      expect(await readdir(out)).toEqual(["notes"]);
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
        ).toMatch(/did to (public\.)?notes cannot/);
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
        /did to (public\.)?notes cannot/,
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

  if (postgres)
    describe("a change that the other branch's table depends on, on postgres", () => {
      const status = (...values: [string, ...string[]]) =>
        pgEnum("status", values);
      const id = () => pgText("id").primaryKey();
      const app = pgSchema("app");
      const cases: Record<
        string,
        Record<"main" | "a" | "b" | "both", Schema>
      > = {
        "an enum goes with its last column": {
          main: () => ({
            notes: pgTable("notes", { id: id(), s: status("x")("s") }),
            tags: pgTable("tags", { id: id() }),
          }),
          a: () => ({
            notes: pgTable("notes", { id: id() }),
            tags: pgTable("tags", { id: id() }),
          }),
          b: () => ({
            notes: pgTable("notes", { id: id(), s: status("x")("s") }),
            tags: pgTable("tags", { id: id(), s: status("x")("s") }),
          }),
          both: () => ({
            notes: pgTable("notes", { id: id() }),
            tags: pgTable("tags", { id: id(), s: status("x")("s") }),
          }),
        },
        "an enum loses a value": {
          main: () => ({
            notes: pgTable("notes", { id: id(), s: status("x", "y")("s") }),
            tags: pgTable("tags", { id: id() }),
          }),
          a: () => ({
            notes: pgTable("notes", { id: id(), s: status("x")("s") }),
            tags: pgTable("tags", { id: id() }),
          }),
          b: () => ({
            notes: pgTable("notes", { id: id(), s: status("x", "y")("s") }),
            tags: pgTable("tags", { id: id(), s: status("x", "y")("s") }),
          }),
          both: () => ({
            notes: pgTable("notes", { id: id(), s: status("x")("s") }),
            tags: pgTable("tags", { id: id(), s: status("x")("s") }),
          }),
        },
        "a schema goes with its last table": {
          main: () => ({
            notes: pgTable("notes", { id: id() }),
            rooms: app.table("rooms", { id: id() }),
          }),
          a: () => ({ notes: pgTable("notes", { id: id() }) }),
          b: () => ({
            notes: pgTable("notes", { id: id() }),
            rooms: app.table("rooms", { id: id() }),
            seats: app.table("seats", { id: id() }),
          }),
          both: () => ({
            notes: pgTable("notes", { id: id() }),
            seats: app.table("seats", { id: id() }),
          }),
        },
        "a referenced column changes its type": (() => {
          const text = () => pgTable("notes", { id: id() });
          const int = () =>
            pgTable("notes", { id: integer("id").primaryKey() });
          return {
            main: () => ({ notes: text() }),
            a: () => ({ notes: int() }),
            b: () => {
              const notes = text();
              const note = pgText("note").references(() => notes.id);
              return { notes, tags: pgTable("tags", { id: id(), note }) };
            },
            both: () => {
              const notes = int();
              const note = integer("note").references(() => notes.id);
              return { notes, tags: pgTable("tags", { id: id(), note }) };
            },
          };
        })(),
        "a referenced column is no longer unique": (() => {
          const unique = () =>
            pgTable("notes", { id: id(), slug: pgText("slug").unique() });
          const tags = () => {
            const notes = unique();
            const slug = pgText("slug").references(() => notes.slug);
            return { notes, tags: pgTable("tags", { id: id(), slug }) };
          };
          return {
            main: () => ({ notes: unique() }),
            a: () => ({
              notes: pgTable("notes", { id: id(), slug: pgText("slug") }),
            }),
            b: tags,
            both: tags,
          };
        })(),
      };
      for (const [name, { main, a, b, both }] of Object.entries(cases))
        for (const [order, branches] of Object.entries<
          Record<string, Schema[]>
        >({
          first: { a: [a], b: [b] },
          last: { c: [b], d: [a] },
        }))
          it(`stops when ${name}, in the ${order} migration`, async () => {
            const out = await merged(branches, (at) =>
              run("generate", main, at, { name: "main" }),
            );
            const before = await folders(out);
            expect(await run("generate", both, out).catch(String)).toContain(
              "cannot be combined safely",
            );
            expect(await folders(out)).toEqual(before);
          });

      it("combines an enum that only gained values with changes to the tables that use it", async () => {
        const base = pgEnum("status", ["b", "d"]);
        const notes = (type: typeof base, more = {}) =>
          pgTable("notes", { id: id(), s: type("s"), ...more });
        const make =
          (values: [string, ...string[]], other: number): Schema =>
          () => {
            const type = pgEnum("status", values) as typeof base;
            const tags = (more = {}) => pgTable("tags", { id: id(), ...more });
            return [
              { notes: notes(type), tags: tags() },
              { notes: notes(type), tags: tags({ s: type("s").default("d") }) },
              { notes: notes(type, { t: type("t").array() }), tags: tags() },
              {
                notes: notes(type),
                tags: tags(),
                more: pgTable("more", { s: type("s") }),
              },
              {
                notes: pgTable("notes", {
                  id: id(),
                  s: type("s").notNull().default("b"),
                }),
                tags: tags(),
              },
            ][other]!;
          };
        for (const values of [
          ["b", "d", "e"],
          ["a", "b", "c", "d"],
        ] as [string, ...string[]][])
          for (const other of [1, 2, 3, 4])
            for (const branches of [
              { a: [make(values, 0)], b: [make(["b", "d"], other)] },
              { a: [make(["b", "d"], other)], b: [make(values, 0)] },
            ]) {
              const out = await merged(branches, (at) =>
                run("generate", make(["b", "d"], 0), at, { name: "main" }),
              );
              const all = make(values, other);
              expect(await run("generate", all, out)).toContain(
                "no schema changes",
              );
              if (!applies) continue;
              const kept = await newDatabase(out);
              await run("migrate", all, join(out, "..", "b"), { at: kept });
              await reaches(all, out, kept);
              await reaches(all, out);
            }
      });

      it("combines a new enum, a new schema and a table that uses an old one", async () => {
        const old = () => status("x")("s");
        const notes = () => pgTable("notes", { id: id(), s: old() });
        const kind = () => pgEnum("kind", ["k"])("kind");
        const seats = () => app.table("seats", { id: id() });
        const out = await merged(
          {
            a: [() => ({ notes: notes(), seats: seats() })],
            b: [
              () => ({
                notes: notes(),
                tags: pgTable("tags", { id: id(), s: old(), kind: kind() }),
              }),
            ],
          },
          (at) =>
            run("generate", () => ({ notes: notes() }), at, { name: "main" }),
        );
        const all = () => ({
          notes: notes(),
          seats: seats(),
          tags: pgTable("tags", { id: id(), s: old(), kind: kind() }),
        });
        expect(await run("generate", all, out)).toContain("no schema changes");
        await reaches(all, out);
      });
    });

  if (!postgres)
    describe("a SQLite rebuild that does not copy the other branch's column", () => {
      const added = { ...MAIN, notes: ["body!", "title"] };
      const rebuilt = { ...MAIN, notes: ["body"] };
      const wanted = { ...MAIN, notes: ["body", "title"] };
      const REBUILD = /PRAGMA foreign_keys=OFF;[^]*?PRAGMA foreign_keys=ON;/;
      const rows = (at: string) => {
        const db = new Database(at);
        const found = db.query("SELECT id, title FROM notes").all();
        db.close();
        return found;
      };

      for (const [order, first, last] of [
        ["before", "rebuild", "title"],
        ["after", "title", "rebuild"],
      ] as const)
        it(`keeps the values, when it sorts ${order} the column`, async () => {
          const schemas = { rebuild: [rebuilt], title: [added] };
          const out = await merged({
            [`a_${first}`]: schemas[first],
            [`b_${last}`]: schemas[last],
          });
          const [rebuild, title] =
            first === "rebuild"
              ? ["a_rebuild", "b_title"]
              : ["b_rebuild", "a_title"];
          // One kept database ran each branch, and each has a row.
          const kept: Record<string, string> = {};
          for (const [branch, schema, insert] of [
            [rebuild, rebuilt, "INSERT INTO notes (id) VALUES ('r')"],
            [title, added, "INSERT INTO notes VALUES ('t', 'b', 'title-b')"],
          ] as const) {
            const at = await newDatabase(out);
            await run("migrate", schema, join(out, "..", branch!), { at });
            const db = new Database(at);
            db.run(insert);
            db.close();
            kept[branch!] = at;
          }

          const message = await run("generate", wanted, out).catch(String);
          const names = await folders(out);
          const folder = names.find((name) => name.includes("rebuild"))!;
          const other = names.find((name) => name.includes("title"))!;
          expect(message).toContain(
            `Do not migrate a database that ran ${other} and not ${folder} before you move a rebuild`,
          );
          expect(message).toContain(
            `the rebuild of notes in ${folder} does not copy title`,
          );

          // What the message says: the id, then the rebuild at the end of the new migration.
          const [one, two] = [`a_${first}1`, `b_${last}1`];
          const snapshot = await snapshotOf(out, two);
          snapshot.prevIds.push((await snapshotOf(out, one)).id);
          await writeFile(
            await fileOf(out, two, "snapshot.json"),
            JSON.stringify(snapshot),
          );
          await run("generate", wanted, out, { name: "merge" });
          const old = await sqlOf(out, `${rebuild}1`);
          await writeFile(
            await fileOf(out, `${rebuild}1`, "migration.sql"),
            old.replace(REBUILD, "SELECT 1;"),
          );
          const written = await sqlOf(out, "merge");
          if (order === "before")
            expect(written.match(REBUILD)![0]).toContain(
              "SELECT `id`, `body`, `title` FROM `notes`",
            );
          else {
            expect(written).toBe("ALTER TABLE `notes` ADD `title` text;");
            await writeFile(
              await fileOf(out, "merge", "migration.sql"),
              old
                .match(REBUILD)![0]
                .replace("`body` text", "`body` text,\n\t`title` text")
                .replaceAll("`id`, `body`", "`id`, `body`, `title`"),
            );
          }
          for (const at of Object.values(kept)) await reaches(wanted, out, at);
          await reaches(wanted, out);
          expect(rows(kept[title!]!)).toEqual([{ id: "t", title: "title-b" }]);
          expect(rows(kept[rebuild!]!)).toEqual([{ id: "r", title: null }]);
          expect(await run("generate", wanted, out)).toContain(
            "no schema changes",
          );
        });

      it("says nothing about a rebuild that copies it, or a column that is no loss", async () => {
        const out = await merged({ a: [rebuilt], b: [added] });
        const file = await fileOf(out, "a1", "migration.sql");
        const sql = await readFile(file, "utf8");
        await writeFile(
          file,
          sql.replaceAll("`id`, `body`", "`id`, `body`, `title`"),
        );
        expect(await run("generate", wanted, out).catch(String)).not.toContain(
          "Do not migrate",
        );
        // The rebuild's own branch dropped the body, which both had.
        const base = { ...MAIN, notes: ["body!", "title!"] };
        const apart = await merged(
          {
            a: [
              { ...MAIN, notes: ["title!"] },
              { ...MAIN, notes: ["title"] },
            ],
            b: [{ ...MAIN, notes: ["body", "title!"] }],
          },
          (at) => run("generate", base, at, { name: "main" }),
        );
        const message = await run(
          "generate",
          { ...MAIN, notes: ["title"] },
          apart,
        ).catch(String);
        expect(message).toContain("cannot be combined safely");
        expect(message).not.toContain("Do not migrate");
      });

      it("warns for a rebuild written by hand", async () => {
        const out = await merged({ a: [rebuilt], b: [added] });
        await writeFile(
          await fileOf(out, "a1", "migration.sql"),
          "CREATE TABLE tmp (id text PRIMARY KEY, body text);\nINSERT INTO tmp SELECT id, body FROM notes;\ndrop table notes;\nALTER TABLE tmp RENAME TO notes;",
        );
        expect(await run("generate", wanted, out).catch(String)).toContain(
          "the rebuild of notes in",
        );
      });
    });

  if (!postgres)
    it("ends right for new and kept databases that ran a rebuild and the other branch in another order", async () => {
      const a = { ...MAIN, notes: ["body!", "title"] };
      const b = { ...MAIN, notes: ["body"] };
      const wanted = { ...MAIN, notes: ["body", "title"] };
      const out = await merged({ a: [a], b: [b] });
      const kept = await newDatabase(out);
      await run("migrate", b, join(out, "..", "b"), { at: kept });
      await run("migrate", wanted, out, { at: kept });
      const message = await run("generate", wanted, out).catch(String);
      expect(message).toContain(
        "an empty database and on a copy of each one you keep",
      );
      const snapshot = await snapshotOf(out, "b1");
      snapshot.prevIds.push((await snapshotOf(out, "a1")).id);
      await writeFile(
        await fileOf(out, "b1", "snapshot.json"),
        JSON.stringify(snapshot),
      );
      await run("generate", wanted, out, { name: "merge" });
      // The kept database has the title.
      await writeFile(await fileOf(out, "merge", "migration.sql"), "SELECT 1;");
      await reaches(wanted, out, kept);
      // The check it asks for finds that an empty one does not.
      const empty = await newDatabase(out);
      await run("migrate", wanted, out, { at: empty });
      expect(await run("push", wanted, out, { at: empty })).toContain(
        "applied 1 change",
      );
      // So the rebuild keeps the title: the kept database does not run it again.
      const file = await fileOf(out, "b1", "migration.sql");
      const sql = await readFile(file, "utf8");
      await writeFile(
        file,
        sql
          .replace("`body` text", "`body` text,\n\t`title` text")
          .replaceAll("`id`, `body`", "`id`, `body`, `title`"),
      );
      await reaches(wanted, out, kept);
      await reaches(wanted, out);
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
        "did to notes cannot",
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
