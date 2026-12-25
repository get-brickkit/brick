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
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { SQL } from "bun";
import * as Brick from "@brickkit/core";
import {
  customType,
  pgEnum,
  pgSchema,
  pgTable,
  text,
} from "../../core/node_modules/drizzle-orm/pg-core";
import { runDbCommand } from "../src/db";
import { runsIf, tempProject } from "./helpers";

// `brick db` on Postgres schemas and enums, and on what other apps have there.

setDefaultTimeout(60_000);

const entry = join(import.meta.dir, "fixtures/db-app.ts");
const url = process.env.TEST_DATABASE_URL;
const name = `brick_push_${randomUUID().slice(0, 8)}`;
const target = new URL(url ?? "postgres://localhost/unused");
target.pathname = `/${name}`;

type Tables = Record<string, unknown>;

/** `brick db <command>` on an app with `tables`; returns what it printed. */
async function run(
  command: "generate" | "migrate" | "push",
  tables: Tables,
  options: { out?: string; force?: boolean } = {},
) {
  Brick.resetGlobalRegistry();
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation(
    (...args) => void lines.push(args.join(" ")),
  );
  try {
    const database = Brick.Database("main", {
      postgres: target.href,
      tables: tables as any,
    });
    const app = Brick.App({
      services: [Brick.Service("main", { database })],
      requestLogging: false,
    });
    await runDbCommand(command, app, { entry, out: "", ...options });
    return lines.join("\n");
  } finally {
    log.mockRestore();
  }
}

const id = () => text("id").primaryKey();
const app = pgSchema("app");
const status = pgEnum("status", ["open", "done"]);

describe("brick db generate on Postgres schemas", () => {
  /** The first migration of an app with `tables`. generate reads no database. */
  async function migration(tables: Tables) {
    const out = await tempProject("db-push");
    await run("generate", tables, { out });
    const [folder] = await readdir(join(out, "main"));
    return readFile(join(out, "main", folder!, "migration.sql"), "utf8");
  }

  it("creates the schema of an enum when no table is in it", async () => {
    const kind = app.enum("kind", ["a"]);
    const sql = await migration({ t: pgTable("t", { kind: kind("kind") }) });
    expect(sql).toMatch(/^CREATE SCHEMA IF NOT EXISTS "app";/);
    expect(sql).toContain(`CREATE TYPE "app"."kind"`);
  });

  it("creates both of two enums with one name in different schemas", async () => {
    const other = app.enum("status", ["x"]);
    const sql = await migration({
      t: pgTable("t", { a: status("a"), b: other("b") }),
    });
    expect(sql).toContain(`CREATE TYPE "status" AS ENUM('open', 'done')`);
    expect(sql).toContain(`CREATE TYPE "app"."status" AS ENUM('x')`);
  });
});

// describe.skip still runs this body, so it must not connect without a URL.
(runsIf(Boolean(url), "set TEST_DATABASE_URL to run brick db push on Postgres")
  ? describe
  : describe.skip)("brick db push on Postgres schemas", () => {
  const admin = new SQL(url ?? "postgres://localhost/unused", { max: 1 });
  const db = new SQL(target.href, { max: 1 });
  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE ${name}`);
  });
  afterAll(async () => {
    await db.close();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.close();
  });
  beforeEach(async () => {
    await db.unsafe("DROP SCHEMA IF EXISTS app CASCADE");
    await db.unsafe("DROP SCHEMA IF EXISTS ext CASCADE");
    await db.unsafe("DROP SCHEMA public CASCADE");
    await db.unsafe("CREATE SCHEMA public");
  });

  /** The tables, sequences and enums there are, each as `<schema>.<name>`. */
  const present = async () =>
    (
      await db.unsafe(`
        SELECT n.nspname || '.' || c.relname AS name
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'app') AND c.relkind IN ('r', 'S')
        UNION SELECT n.nspname || '.' || t.typname
        FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE t.typtype = 'e'`)
    )
      .map((row: { name: string }) => row.name)
      .sort();

  it("finds an enum in public when every table is in another schema", async () => {
    const tables = { t: app.table("t", { id: id(), s: status("s") }) };
    expect(await run("push", tables)).toContain("applied 3 changes");
    expect(await run("push", tables)).toContain("no schema changes");
    // It also sees that the enum changed.
    const more = pgEnum("status", ["open", "done", "late"]);
    const changed = { t: app.table("t", { id: id(), s: more("s") }) };
    expect(await run("push", changed)).toContain("applied 1 change");
    expect(await run("push", changed)).toContain("no schema changes");
  });

  it("creates the schema of an enum when no table is in it, and finds both again", async () => {
    const other = app.enum("status", ["x"]);
    const tables = { t: pgTable("t", { a: status("a"), b: other("b") }) };
    expect(await run("push", tables)).toContain("applied 4 changes");
    expect(await run("push", tables)).toContain("no schema changes");
  });

  it("leaves the tables, enums and sequences of others alone", async () => {
    for (const tables of [
      { t: app.table("t", { id: id(), s: status("s") }) },
      { t: app.table("t", { id: id() }), u: pgTable("u", { id: id() }) },
    ]) {
      await run("push", tables);
      for (const schema of ["public", "app"]) {
        await db.unsafe(`CREATE TYPE ${schema}.mood AS ENUM ('x')`);
        await db.unsafe(`CREATE SEQUENCE ${schema}.counter`);
        await db.unsafe(`CREATE TABLE ${schema}.other (m ${schema}.mood)`);
      }
      // The name of one of the app's tables, in another schema.
      await db.unsafe("CREATE TABLE public.t (id int)");
      const before = await present();
      expect(await run("push", tables)).toContain("no schema changes");
      expect(await run("push", tables, { force: true })).toContain(
        "no schema changes",
      );
      expect(await present()).toEqual(before);
      await db.unsafe("DROP SCHEMA app CASCADE");
      await db.unsafe("DROP SCHEMA public CASCADE");
      await db.unsafe("CREATE SCHEMA public");
    }
  });

  /** The type of each of the app's columns `s`, and the enums there are. */
  const types = async () => {
    const columns = await db.unsafe(`
      SELECT udt_schema || '.' || udt_name AS type FROM information_schema.columns
      WHERE column_name = 's' ORDER BY 1`);
    return {
      s: columns.map((row: { type: string }) => row.type),
      enums: (await present()).filter((each: string) =>
        /status|next/.test(each),
      ),
    };
  };

  it("changes a column from an enum that another app uses too, and keeps that enum", async () => {
    const u = () => pgTable("u", { id: id() });
    const other = app.enum("status", ["open", "done"]);
    const next = pgEnum("next", ["open", "done"]);
    for (const [to, type] of [
      [other, "app.status"],
      [next, "public.next"],
    ] as const) {
      await db.unsafe("DROP SCHEMA IF EXISTS app CASCADE");
      await db.unsafe("DROP SCHEMA public CASCADE");
      await db.unsafe("CREATE SCHEMA public");
      const from = { u: u(), t: app.table("t", { id: id(), s: status("s") }) };
      await run("push", from);
      await db.unsafe("CREATE TABLE theirs (x status DEFAULT 'open')");
      await db.unsafe("INSERT INTO app.t VALUES ('1', 'done')");
      const tables = { u: u(), t: app.table("t", { id: id(), s: to("s") }) };
      await run("push", tables);
      expect(await types()).toEqual({
        s: [type],
        enums: [type, "public.status"].sort(),
      });
      expect(await db.unsafe("SELECT s FROM app.t")).toEqual([{ s: "done" }]);
      expect(await run("push", tables)).toContain("no schema changes");
    }
  });

  it("drops an enum that the app gave up, in a schema that no table is in", async () => {
    const t = () => app.table("t", { id: id(), s: status("s") });
    await run("push", { t: t() });
    const without = { t: app.table("t", { id: id() }) };
    await run("push", without, { force: true });
    expect(await types()).toEqual({ s: [], enums: [] });
    expect(await run("push", without)).toContain("no schema changes");

    await run("push", { t: t() });
    await db.unsafe("INSERT INTO app.t VALUES ('1', 'done')");
    const moved = app.enum("status", ["open", "done"]);
    const tables = { t: app.table("t", { id: id(), s: moved("s") }) };
    await run("push", tables);
    expect(await types()).toEqual({ s: ["app.status"], enums: ["app.status"] });
    expect(await run("push", tables)).toContain("no schema changes");

    // The other way, `app` keeps no enum or table, and stays.
    const back = { t: pgTable("v", { id: id(), s: moved("s") }) };
    await run("push", back);
    const plain = { t: pgTable("v", { id: id(), s: text("s") }) };
    await run("push", plain);
    expect(
      await db.unsafe("SELECT 1 AS n FROM pg_namespace WHERE nspname = 'app'"),
    ).toEqual([{ n: 1 }]);
    expect(await run("push", plain)).toContain("no schema changes");
  });

  it("keeps an enum that a column names in a customType, and pushes other changes", async () => {
    await db.unsafe("CREATE SCHEMA ext");
    for (const [type, name, home] of [
      ["mood", "mood", app],
      ["mood[]", "mood", app],
      ["ext.mood", "ext.mood", undefined],
      ["ext.mood[]", "ext.mood", undefined],
    ] as const) {
      const make = (home ? home.table : pgTable) as typeof pgTable;
      await db.unsafe(`CREATE TYPE ${name} AS ENUM ('x')`);
      const mood = customType<{ data: string }>({ dataType: () => type });
      const table = (more = {}) => ({
        t: make("t", { id: id(), m: mood("m"), ...more }),
      });
      await run("push", table());
      const before = await present();
      expect(await run("push", table())).toContain("no schema changes");
      const added = table({ note: text("note") });
      for (const force of [false, true]) {
        const printed = await run("push", added, { force });
        expect(printed).toContain(force ? "no schema" : "applied 1 change");
        expect(printed).not.toContain("left in place");
      }
      expect(await present()).toEqual(before);
      await run("push", { t: make("t", { id: id() }) }, { force: true });
      await db.unsafe(`DROP TABLE ${home ? "app.t" : "t"}`);
      await db.unsafe(`DROP TYPE IF EXISTS ${name}`);
    }
    // The quoted form, which drizzle-kit takes as another type each time.
    await db.unsafe(`CREATE TYPE ext.mood AS ENUM ('x')`);
    const quoted = customType<{ data: string }>({
      dataType: () => `"ext"."mood"`,
    });
    const table = (more = {}) => ({
      t: pgTable("t", { id: id(), m: quoted("m"), ...more }),
    });
    await run("push", table());
    await run("push", table({ note: text("note") }));
    expect(await db.unsafe("SELECT note, m FROM t")).toHaveLength(0);
    expect(
      await db.unsafe("SELECT 1 AS n FROM pg_type WHERE typname = 'mood'"),
    ).toHaveLength(1);
  });

  it("leaves an enum that a function, a view or a default still uses, and says so", async () => {
    const uses = {
      function: `CREATE FUNCTION public.f(a public.status) RETURNS int LANGUAGE sql AS 'SELECT 1'`,
      array: `CREATE FUNCTION public.f(a public.status[]) RETURNS int LANGUAGE sql AS 'SELECT 1'`,
      view: `CREATE VIEW public.v AS SELECT 'open'::public.status AS a`,
      materialized: `CREATE MATERIALIZED VIEW public.v AS SELECT 'open'::public.status AS a`,
      default: `CREATE TABLE public.theirs (a text DEFAULT ('open'::public.status)::text)`,
    };
    for (const home of [app, undefined])
      for (const create of Object.values(uses)) {
        await db.unsafe("DROP SCHEMA IF EXISTS app CASCADE");
        await db.unsafe("DROP SCHEMA public CASCADE");
        await db.unsafe("CREATE SCHEMA public");
        const make = (home ? home.table : pgTable) as typeof pgTable;
        await run("push", { t: make("t", { id: id(), s: status("s") }) });
        await db.unsafe(create);
        const without = { t: make("t", { id: id() }) };
        const printed = await run("push", without, { force: true });
        expect(printed).toContain("applied 1 change");
        expect(printed).toContain("enum public.status: left in place");
        expect(await types()).toEqual({ s: [], enums: ["public.status"] });
        expect(await run("push", without)).toBe(
          "main (postgres): no schema changes",
        );
      }
  });

  it("drops a column of an enum without labels", async () => {
    await db.unsafe("CREATE SCHEMA app");
    await db.unsafe("CREATE TYPE nil AS ENUM ()");
    await db.unsafe("CREATE TABLE app.t (id text PRIMARY KEY, s nil)");
    const tables = { t: app.table("t", { id: id() }) };
    expect(await run("push", tables)).toContain("applied 1 change");
    expect(await present()).toEqual(["app.t"]);
    expect(await run("push", tables)).toContain("no schema changes");
  });

  it("migrates a database whose schema was made by hand", async () => {
    await db.unsafe("CREATE SCHEMA app");
    const kind = app.enum("kind", ["a"]);
    const tables = { t: pgTable("t", { id: id(), kind: kind("kind") }) };
    const out = await tempProject("db-push");
    await run("generate", tables, { out });
    expect(await run("migrate", tables, { out })).toContain("applied");
    expect(await run("push", tables)).toContain("no schema changes");
  });

  it("changes a column to another enum, and drops the old one unless others use it", async () => {
    const next = pgEnum("next", ["open", "done"]);
    const from = {
      t: pgTable("t", { id: id(), s: status("s"), l: status("l").array() }),
    };
    const to = {
      t: pgTable("t", { id: id(), s: next("s"), l: next("l").array() }),
    };
    await run("push", from);
    await db.unsafe(`INSERT INTO t VALUES ('1', 'done', '{open}')`);
    await run("push", to);
    expect(await present()).toEqual(["public.next", "public.t"]);
    expect(await db.unsafe("SELECT s FROM t")).toEqual([{ s: "done" }]);

    // Another app uses the enum that this one gives up.
    const without = { t: pgTable("t", { id: id() }) };
    for (const [create, drop] of [
      ["CREATE DOMAIN d AS next", "DROP DOMAIN d"],
      ["CREATE DOMAIN d AS next[]", "DROP DOMAIN d"],
      ["CREATE TYPE c AS (n next)", "DROP TYPE c"],
      ["CREATE TABLE theirs (n next)", "SELECT 1"],
    ] as const) {
      await run("push", to);
      await db.unsafe(create);
      await run("push", without, { force: true });
      expect(await present()).toContain("public.next");
      await db.unsafe(drop);
    }
    expect(await present()).toEqual([
      "public.next",
      "public.t",
      "public.theirs",
    ]);
    expect(await run("push", without)).toContain("no schema changes");
  });
});
