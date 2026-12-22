import { describe, expect, it } from "bun:test";
import { asc, sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { Context, Effect } from "effect";
import * as Brick from "../src";
import { json } from "./crud-helpers";
import {
  postgresFixture,
  requireDatabase,
  unique,
  useDatabase,
} from "./postgres";

class Actor extends Context.Service<Actor, { id: string; tenant: string }>()(
  "test/Actor",
) {}
const Signed = Brick.Middleware({
  provides: Actor,
  resolve: () => Effect.succeed({ id: "u1", tenant: "acme" }),
  identity: (actor) => actor,
});

const url = requireDatabase("crud.postgres");
const suite = url ? describe : describe.skip;
useDatabase();

suite("crud on Postgres", () => {
  const people = () =>
    pgTable(`people_${unique()}`, {
      id: serial("id").primaryKey(),
      name: text("name").notNull().unique(),
      active: boolean("active").notNull().default(true),
      joined: timestamp("joined", { withTimezone: true }),
      visits: bigint("visits", { mode: "bigint" }),
      prefs: jsonb("prefs"),
    });

  function fixture(options: Record<string, unknown> = {}) {
    const table = people();
    const base = postgresFixture(url!, { table });
    const api: any = Brick.crud(base.service, {
      name: "person",
      table,
      id: table.id,
      access: "public",
      fields: {
        id: { read: true, filter: ["eq", "in"], sort: true },
        name: {
          read: true,
          create: true,
          update: true,
          filter: ["eq", "contains"],
          sort: true,
        },
        active: { read: true, create: true, update: true, filter: ["eq"] },
        joined: { read: true, create: true, update: true, sort: true },
        visits: { read: true, create: true, update: true },
        prefs: { read: true, create: true, update: true },
      },
      operations: { bulkCreate: true, bulkUpdate: true, bulkDelete: true },
      ...options,
    } as any);
    return { ...base, api, table };
  }

  it("creates, reads, updates and deletes rows, with dates, bigints and JSON as the wire carries them", async () => {
    const { api, run, fails } = fixture();
    const created = await run(
      api.create.run({
        name: "Ada",
        joined: "2026-01-02T03:04:05.000Z",
        visits: "9007199254740993",
        prefs: { theme: "dark", tags: ["a"] },
      }),
    );
    expect(created).toEqual({
      id: 1,
      name: "Ada",
      active: true,
      joined: "2026-01-02T03:04:05.000Z",
      visits: "9007199254740993",
      prefs: { theme: "dark", tags: ["a"] },
    });
    expect(await run(api.get.run({ id: 1 }))).toEqual(created);
    expect(
      await run(
        api.update.run({ id: 1, data: { name: "Ada L.", active: false } }),
      ),
    ).toMatchObject({
      name: "Ada L.",
      active: false,
      visits: "9007199254740993",
    });
    expect(
      await fails(api.create.run({ name: "x", joined: "nope" })),
    ).toMatchObject({ status: 400 });
    expect(await run(api.delete.run({ id: 1 }))).toEqual({ success: true });
    expect(await fails(api.get.run({ id: 1 }))).toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("filters, sorts, pages and counts in SQL", async () => {
    const { api, run } = fixture();
    for (const name of ["Ann", "Bob", "Cy", "anna"])
      await run(api.create.run({ name }));
    expect(
      (
        await run(
          api.list.run({
            where: { field: "name", op: "contains", value: "nn" },
            orderBy: [{ field: "name", direction: "asc" }],
            select: ["name"],
          }),
        )
      ).items,
    ).toEqual([{ name: "Ann" }, { name: "anna" }]);
    expect(
      await run(
        api.list.run({
          where: { field: "id", op: "in", value: [2, 3, 9] },
          orderBy: [{ field: "id", direction: "desc" }],
          select: ["id"],
          includeTotal: true,
        }),
      ),
    ).toMatchObject({ items: [{ id: 3 }, { id: 2 }], total: 2 });
    expect(await run(api.count.run({}))).toEqual({ count: 4 });
    expect(
      await run(api.list.run({ limit: 2, offset: 3, select: ["id"] })),
    ).toMatchObject({ items: [{ id: 4 }], offset: 3 });
  });

  it("answers a unique violation as CONFLICT and leaves the row", async () => {
    const { api, run, fails } = fixture();
    await run(api.create.run({ name: "A" }));
    expect(await fails(api.create.run({ name: "A" }))).toMatchObject({
      code: "CONFLICT",
      status: 409,
    });
    expect(await run(api.count.run({}))).toEqual({ count: 1 });
  });

  it("writes bulk operations in one transaction", async () => {
    const { api, run, fails } = fixture();
    await run(api.create.run({ name: "taken" }));
    expect(
      await fails(
        api.bulkCreate.run({ items: [{ name: "x" }, { name: "taken" }] }),
      ),
    ).toMatchObject({ code: "CONFLICT" });
    expect(await run(api.count.run({}))).toEqual({ count: 1 });
    const made = await run(
      api.bulkCreate.run({ items: [{ name: "p" }, { name: "q" }] }),
    );
    expect(made.items.map((item: any) => item.name)).toEqual(["p", "q"]);
    expect(await run(api.count.run({}))).toEqual({ count: 3 });
  });

  it("serves the same rows over HTTP", async () => {
    const f = fixture();
    const app = f.app();
    const base = "/api/" + f.service.name + "/person";
    expect((await json(app, "POST", base, { name: "Ada" })).status).toBe(200);
    const listed = await json(app, "POST", `${base}/query`, {});
    expect(await listed.json()).toMatchObject({ items: [{ name: "Ada" }] });
    expect((await json(app, "POST", base, { name: "Ada" })).status).toBe(409);
  });
});

suite("cursor pagination on Postgres", () => {
  it("walks timestamps newest first, ties broken by text IDs", async () => {
    const events = pgTable(`cursor_${unique()}`, {
      id: text("id").primaryKey(),
      at: timestamp("at", { withTimezone: true, precision: 3 }).notNull(),
    });
    const f = postgresFixture(url!, { events });
    const api: any = Brick.crud(f.service, {
      name: "event",
      table: events,
      id: events.id,
      access: "public",
      fields: { id: { read: true }, at: { read: true, sort: true } },
    } as any);
    const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n, 123));
    await f.db((db) =>
      db.insert(events).values([
        { id: "a", at: at(1) },
        { id: "b", at: at(2) },
        { id: "c", at: at(2) },
        { id: "d", at: at(3) },
        { id: "e", at: at(1) },
      ]),
    );
    const seen: string[][] = [];
    let cursor: string | null = null;
    do {
      const page: any = await f.run(
        api.list.run({
          limit: 2,
          orderBy: [{ field: "at", direction: "desc" }],
          select: ["id"],
          cursor,
        }),
      );
      seen.push(page.items.map((item: { id: string }) => item.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([["d", "b"], ["c", "a"], ["e"]]);
  });

  it("pages microsecond timestamps that share a millisecond, both ways", async () => {
    const name = `micro_${unique()}`;
    const micro = pgTable(name, {
      id: text("id").primaryKey(),
      at: timestamp("at", { withTimezone: true }).notNull(),
    });
    const f = postgresFixture(url!, { micro });
    const api: any = Brick.crud(f.service, {
      name: "event",
      table: micro,
      id: micro.id,
      access: "public",
      fields: { id: { read: true }, at: { read: true, sort: true } },
    } as any);
    // a and b share one millisecond; their microseconds sort them b, a.
    await f.db((db) =>
      db.execute(
        // Raw SQL: a JS Date holds only milliseconds.
        sql.raw(
          `insert into "${name}" values
            ('a', '2026-01-01 00:00:01.123900+00'),
            ('b', '2026-01-01 00:00:01.123100+00'),
            ('c', '2026-01-01 00:00:02+00')`,
        ),
      ),
    );
    const walk = async (direction: "asc" | "desc") => {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: any = await f.run(
          api.list.run({
            limit: 1,
            orderBy: [{ field: "at", direction }],
            select: ["id"],
            cursor,
          }),
        );
        seen.push(...page.items.map((item: { id: string }) => item.id));
        cursor = page.nextCursor;
      } while (cursor && seen.length < 10);
      return seen;
    };
    expect(await walk("asc")).toEqual(["a", "b", "c"]);
    expect(await walk("desc")).toEqual(["c", "a", "b"]);
  });
});

suite("crud transactions on Postgres", () => {
  function fixture() {
    const suffix = unique();
    const people = pgTable(`tx_people_${suffix}`, {
      id: serial("id").primaryKey(),
      name: text("name").notNull().unique(),
    });
    const notes = pgTable(`tx_notes_${suffix}`, {
      id: serial("id").primaryKey(),
      note: text("note").notNull(),
    });
    const base = postgresFixture(url!, { people, notes });
    const note: any = Brick.crud(base.service, {
      name: "note",
      table: notes,
      access: "public",
      fields: { id: { read: true }, note: { read: true, create: true } },
      hooks: { beforeCreate: () => Effect.void },
    } as any);
    const committed: unknown[] = [];
    const person: any = Brick.crud(base.service, {
      name: "person",
      table: people,
      access: "public",
      fields: { id: { read: true }, name: { read: true, create: true } },
      operations: { bulkCreate: true },
      hooks: {
        afterCreate: ({ row, ctx }: any) =>
          Effect.gen(function* () {
            yield* note.create.run({ note: `made ${row.name}` }, ctx);
            if (row.name === "bad") return yield* Effect.die("hook failed");
          }),
        afterCommit: ({ id }: any) =>
          Effect.sync(() => void committed.push(id)),
      },
    } as any);
    const names = async () =>
      (await base.db((db) => db.select().from(people)))
        .map((row: any) => row.name)
        .sort();
    const written = async () =>
      (await base.db((db) => db.select().from(notes)))
        .map((row: any) => row.note)
        .sort();
    return { ...base, person, names, written, committed };
  }

  it("commits a hook's nested write with the row, or rolls both back", async () => {
    const f = fixture();
    await f.run(f.person.create.run({ name: "a" }));
    expect(await f.fails(f.person.create.run({ name: "bad" }))).toMatchObject({
      status: 500,
    });
    expect(await f.names()).toEqual(["a"]);
    expect(await f.written()).toEqual(["made a"]);
    expect(f.committed).toEqual([1]);
  });

  it("rolls a whole bulk create back when one item fails", async () => {
    const f = fixture();
    expect(
      await f.fails(
        f.person.bulkCreate.run({ items: [{ name: "x" }, { name: "bad" }] }),
      ),
    ).toMatchObject({ status: 500 });
    expect(
      await f.fails(
        f.person.bulkCreate.run({ items: [{ name: "y" }, { name: "y" }] }),
      ),
    ).toMatchObject({ code: "CONFLICT" });
    expect(await f.names()).toEqual([]);
    expect(await f.written()).toEqual([]);
    expect(f.committed).toEqual([]);
    expect(
      await f.run(
        f.person.bulkCreate.run({ items: [{ name: "p" }, { name: "q" }] }),
      ),
    ).toMatchObject({ items: [{ name: "p" }, { name: "q" }] });
    expect(await f.written()).toEqual(["made p", "made q"]);
    expect(f.committed).toHaveLength(2);
  });
});

suite("crud writes are recorded on Postgres", () => {
  function fixture() {
    const suffix = unique();
    const people = pgTable(`audit_people_${suffix}`, {
      id: serial("id").primaryKey(),
      name: text("name").notNull().unique(),
      age: integer("age"),
    });
    const auditLog = Brick.auditTable("postgres", { name: `audit_${suffix}` });
    const base = postgresFixture(
      url!,
      { people, auditLog },
      { middleware: [Signed] },
    );
    const api: any = Brick.crud(base.service, {
      name: "person",
      table: people,
      access: { guard: () => Effect.void },
      fields: {
        id: { read: true },
        name: { read: true, create: true, update: true },
      },
      operations: { bulkCreate: true, bulkUpdate: true, bulkDelete: true },
    } as any);
    return {
      ...base,
      api,
      rows: (): Promise<any[]> =>
        base.db((db) => db.select().from(auditLog).orderBy(asc(auditLog.seq))),
    };
  }

  it("records create, update and delete, and one row per record of a bulk write", async () => {
    const { api, run, rows } = fixture();
    const created = await run(api.create.run({ name: "Ada" }));
    await run(api.update.run({ id: created.id, data: { name: "Ada L." } }));
    await run(api.delete.run({ id: created.id }));
    await run(api.bulkCreate.run({ items: [{ name: "a" }, { name: "b" }] }));
    expect(
      (await rows()).map((row) => [row.action, row.resource, row.actorId]),
    ).toEqual([
      ["person.create", "person", "u1"],
      ["person.update", "person", "u1"],
      ["person.delete", "person", "u1"],
      // As core: one row per record of a bulk write.
      ["person.create", "person", "u1"],
      ["person.create", "person", "u1"],
    ]);
    expect((await rows())[1]).toMatchObject({
      recordId: String(created.id),
      tenant: "acme",
      meta: null,
    });
  });

  it("keeps no row of a write that fails", async () => {
    const { api, run, fails, rows } = fixture();
    await run(api.create.run({ name: "taken" }));
    expect(
      await fails(
        api.bulkCreate.run({ items: [{ name: "fresh" }, { name: "taken" }] }),
      ),
    ).toMatchObject({ code: "CONFLICT" });
    expect(await run(api.count.run({}))).toEqual({ count: 1 });
    expect(await rows()).toHaveLength(1);
  });
});
