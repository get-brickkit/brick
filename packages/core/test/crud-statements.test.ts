import { afterEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import * as Brick from "../src";
import { json, sqliteFixture } from "./crud-helpers";

const events = sqliteTable("events", {
  id: integer("id").primaryKey(),
  title: text("title").notNull(),
  owner: text("owner").notNull(),
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
});
const ddl = [
  "create table events (id integer primary key, title text not null, owner text not null, at integer not null)",
  ...Array.from(
    { length: 6 },
    (_, index) =>
      `insert into events values (${index + 1}, 'e${index + 1}', '${index % 2 ? "bob" : "ada"}', ${Date.UTC(2026, 0, index + 1)})`,
  ),
];
const fields = {
  id: { read: true, filter: ["eq", "in"], sort: true },
  title: { read: true, filter: ["eq", "contains"] },
  owner: { read: true, filter: ["eq"] },
  at: { read: true, filter: ["eq", "gt", "between"], sort: true },
} as const;

const spies: { mockRestore(): void }[] = [];
afterEach(() => spies.splice(0).forEach((spy) => spy.mockRestore()));

/** Counts the statements prepared by drizzle, on the app's database. */
async function setup(access: any = "public") {
  const f = sqliteFixture({ events }, ddl);
  Brick.crud(f.service, {
    name: "event",
    table: events,
    access,
    fields,
  } as any);
  const app = f.app();
  const base = `/api/${f.service.name}/event`;
  const proto = await f.db((db) =>
    Effect.succeed(Object.getPrototypeOf(db.select().from(events))),
  );
  const prepare = spyOn(proto, "prepare");
  spies.push(prepare);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await json(app, method, `${base}${path}`, body);
    return { status: response.status, body: await response.json() };
  };
  return { call, prepared: () => prepare.mock.calls.length };
}

test("a read is prepared once per shape, and run again with new values", async () => {
  const { call, prepared } = await setup();
  for (const id of [1, 2, 3, 4])
    expect(await call("GET", `/${id}`)).toMatchObject({
      status: 200,
      body: { id, title: `e${id}` },
    });
  expect(prepared()).toBe(1);
  // The same filter with other values is the same statement; a longer list, or another operator, is another.
  for (const value of ["ada", "bob", "nobody"])
    await call("POST", "/query", {
      where: { field: "owner", op: "eq", value },
    });
  expect(prepared()).toBe(2);
  const listed = (ids: number[]) =>
    call("POST", "/query", { where: { field: "id", op: "in", value: ids } });
  expect((await listed([1, 2])).body.items).toHaveLength(2);
  expect((await listed([3, 4])).body.items).toHaveLength(2);
  expect((await listed([1, 2, 3])).body.items).toHaveLength(3);
  expect(prepared()).toBe(4);
});

test("limits, offsets and totals are bound, and a total is its own statement", async () => {
  const { call, prepared } = await setup();
  const page = (limit: number, offset: number) =>
    call("POST", "/query", {
      limit,
      offset,
      includeTotal: true,
      orderBy: [{ field: "id", direction: "asc" }],
    });
  expect((await page(2, 0)).body).toMatchObject({
    items: [{ id: 1 }, { id: 2 }],
    total: 6,
  });
  expect((await page(2, 2)).body).toMatchObject({
    items: [{ id: 3 }, { id: 4 }],
    total: 6,
  });
  expect((await page(3, 5)).body).toMatchObject({ items: [{ id: 6 }] });
  // The rows and the total: two statements, however the page moves.
  expect(prepared()).toBe(2);
});

test("a date is encoded for its column at each run: filters and cursors", async () => {
  const { call } = await setup();
  const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
  for (const day of [2, 4])
    expect(
      (
        await call("POST", "/query", {
          where: { field: "at", op: "eq", value: at(day) },
        })
      ).body.items,
    ).toEqual([expect.objectContaining({ id: day })]);
  expect(
    (
      await call("POST", "/query", {
        where: { field: "at", op: "between", value: [at(2), at(4)] },
      })
    ).body.items.map((row: any) => row.id),
  ).toEqual([2, 3, 4]);
  expect(
    (
      await call("POST", "/count", {
        where: { field: "at", op: "gt", value: at(4) },
      })
    ).body,
  ).toEqual({ count: 2 });
  // Keyset paging over the date column: every page after the first is bound to its cursor.
  const seen: number[] = [];
  let cursor: string | null = null;
  do {
    const { body }: any = await call("POST", "/query", {
      limit: 2,
      cursor,
      orderBy: [{ field: "at", direction: "desc" }],
    });
    seen.push(...body.items.map((row: any) => row.id));
    cursor = body.nextCursor;
  } while (cursor);
  expect(seen).toEqual([6, 5, 4, 3, 2, 1]);
});

test("count and exists are kept too", async () => {
  const { call, prepared } = await setup();
  for (const owner of ["ada", "bob", "ada"]) {
    const where = { field: "owner", op: "eq", value: owner };
    expect((await call("POST", "/count", { where })).body).toEqual({
      count: 3,
    });
    expect((await call("POST", "/exists", { where })).body).toEqual({
      exists: true,
    });
  }
  expect(prepared()).toBe(2);
});

test("a call with a scope builds its statement every time, since the scope is part of its SQL", async () => {
  const { call, prepared } = await setup({
    guard: () => Effect.void,
    scope: () => Effect.succeed(eq(events.owner, "ada")),
  });
  for (const id of [1, 3, 5])
    expect((await call("GET", `/${id}`)).body).toMatchObject({ id });
  expect((await call("GET", "/2")).status).toBe(404);
  expect(prepared()).toBe(0);
});

test("a scoped list pages by a date column: the cursor is encoded by it too", async () => {
  const { call } = await setup({
    guard: () => Effect.void,
    scope: () => Effect.succeed(eq(events.owner, "ada")),
  });
  const seen: number[] = [];
  let cursor: string | null = null;
  do {
    const { status, body }: any = await call("POST", "/query", {
      limit: 1,
      cursor,
      orderBy: [{ field: "at", direction: "desc" }],
    });
    expect(status).toBe(200);
    seen.push(...body.items.map((row: any) => row.id));
    cursor = body.nextCursor;
  } while (cursor);
  expect(seen).toEqual([5, 3, 1]);
});

test("a write is not kept: it runs in a transaction of its own", async () => {
  const { call, prepared } = await setup();
  await call("DELETE", "/6");
  await call("PATCH", "/5", { data: { title: "renamed" } });
  expect(prepared()).toBe(0);
});
