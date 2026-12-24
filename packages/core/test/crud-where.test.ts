import { expect, test } from "bun:test";
import * as pg from "drizzle-orm/pg-core";
import { integer, numeric, sqliteTable, text } from "drizzle-orm/sqlite-core";
import * as Brick from "../src";
import { json, sqliteFixture } from "./crud-helpers";

const records = sqliteTable("where_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  email: text("email"),
  active: integer("active", { mode: "boolean" }).default(true),
});
const ddl = `create table where_records (
  id integer primary key autoincrement,
  name text not null,
  email text,
  active integer default 1
)`;

function fixture() {
  const base = sqliteFixture({ records }, [ddl]);
  const api: any = Brick.crud(base.service, {
    name: "record",
    table: records,
    access: "public",
    fields: {
      id: {
        read: true,
        filter: [
          "eq",
          "ne",
          "in",
          "notIn",
          "gt",
          "gte",
          "lt",
          "lte",
          "between",
          "isNull",
          "isNotNull",
        ],
      },
      name: {
        read: true,
        create: true,
        filter: [
          "eq",
          "ne",
          "in",
          "notIn",
          "gt",
          "gte",
          "lt",
          "lte",
          "between",
          "contains",
          "startsWith",
          "endsWith",
          "isNull",
          "isNotNull",
        ],
      },
      email: {
        read: true,
        create: true,
        filter: ["eq", "ne", "in", "isNull", "isNotNull"],
      },
      active: { read: true, create: true, filter: ["eq"] },
    },
  });
  return { ...base, api };
}

async function seed({ api, run }: ReturnType<typeof fixture>) {
  await run(api.create.run({ name: "Alice", email: "alice@example.com" }));
  await run(api.create.run({ name: "Bob", email: null }));
  await run(api.create.run({ name: "Carol", email: "carol@example.com" }));
}

test("the where schema is one named, recursive definition in the OpenAPI document", () => {
  const { service } = fixture();
  const spec = Brick.generateOpenApiSpec({ services: [service] });
  const named = "#/components/schemas/Where_record";
  expect(Object.keys(spec.components.schemas)).toContain("Where_record");
  // The branches refer back to it, and so does every input that filters.
  expect(JSON.stringify(spec.components.schemas["Where_record"])).toContain(
    named,
  );
  const query =
    spec.paths[`/api/${service.name}/record/query`].post.requestBody.content[
      "application/json"
    ].schema;
  expect(JSON.stringify(query.properties.where)).toContain(named);
  expect(JSON.stringify(spec).length).toBeLessThan(60_000);
});

test("every filter operator shape validates and filters", async () => {
  const f = fixture();
  await seed(f);
  const { api, run } = f;
  const names = async (where: unknown) =>
    (await run(api.list.run({ where, select: ["name"] }))).items.map(
      (row: any) => row.name,
    );
  expect(await names({ field: "id", op: "eq", value: 1 })).toEqual(["Alice"]);
  expect(await names({ field: "id", op: "ne", value: 1 })).toEqual([
    "Bob",
    "Carol",
  ]);
  expect(await names({ field: "id", op: "in", value: [1, 3] })).toEqual([
    "Alice",
    "Carol",
  ]);
  expect(await names({ field: "id", op: "notIn", value: [1, 3] })).toEqual([
    "Bob",
  ]);
  expect(await names({ field: "id", op: "gt", value: 1 })).toEqual([
    "Bob",
    "Carol",
  ]);
  expect(await names({ field: "id", op: "gte", value: 2 })).toEqual([
    "Bob",
    "Carol",
  ]);
  expect(await names({ field: "id", op: "lt", value: 3 })).toEqual([
    "Alice",
    "Bob",
  ]);
  expect(await names({ field: "id", op: "lte", value: 2 })).toEqual([
    "Alice",
    "Bob",
  ]);
  expect(await names({ field: "id", op: "between", value: [2, 3] })).toEqual([
    "Bob",
    "Carol",
  ]);
  expect(await names({ field: "name", op: "contains", value: "o" })).toEqual([
    "Bob",
    "Carol",
  ]);
  expect(await names({ field: "name", op: "startsWith", value: "A" })).toEqual([
    "Alice",
  ]);
  expect(await names({ field: "name", op: "endsWith", value: "b" })).toEqual([
    "Bob",
  ]);
  expect(await names({ field: "name", op: "isNull" })).toEqual([]);
  expect(await names({ field: "name", op: "isNotNull" })).toEqual([
    "Alice",
    "Bob",
    "Carol",
  ]);
  expect(await names({ field: "email", op: "isNull" })).toEqual(["Bob"]);
  expect(await names({ field: "email", op: "eq", value: "x" })).toEqual([]);
  expect(await names({ field: "active", op: "eq", value: true })).toEqual([
    "Alice",
    "Bob",
    "Carol",
  ]);
  expect(
    await run(
      api.count.run({
        where: {
          or: [
            { field: "id", op: "eq", value: 1 },
            {
              and: [
                { field: "name", op: "startsWith", value: "C" },
                { field: "email", op: "isNotNull" },
              ],
            },
          ],
        },
      }),
    ),
  ).toEqual({ count: 2 });
  expect(
    await names({
      and: [
        { field: "id", op: "gte", value: 1 },
        { or: [{ field: "email", op: "isNull" }] },
      ],
    }),
  ).toEqual(["Bob"]);
});

test("malformed where shapes reject with 400", async () => {
  const f = fixture();
  await seed(f);
  for (const where of [
    { field: "id", op: "eq", value: "1" },
    { field: "id", op: "in", value: [] },
    { field: "id", op: "in", value: Array.from({ length: 1001 }, () => 1) },
    { field: "id", op: "between", value: [1] },
    { field: "id", op: "isNull", value: 1 },
    { field: "email", op: "eq", value: null },
    { field: "name", op: "eq", value: 1, extra: true },
    { field: "active", op: "contains", value: "x" },
    { field: "missing", op: "eq", value: "x" },
    { field: "id", op: "nope", value: 1 },
    { and: [] },
    { or: [{ field: "id", op: "eq", value: 1 }, { bad: true }] },
    { unknown: true },
  ])
    expect(await f.fails(f.api.list.run({ where }))).toMatchObject({
      status: 400,
    });
});

test("filter fields colliding with branch names fail fast", () => {
  for (const branch of ["and", "or"]) {
    const odd = sqliteTable(`where_odd_${branch}`, {
      id: integer("id").primaryKey({ autoIncrement: true }),
      [branch]: text(branch),
    });
    const { service } = sqliteFixture({ odd }, []);
    expect(() =>
      Brick.crud(service, {
        name: "record",
        table: odd,
        access: "public",
        fields: {
          id: { read: true },
          [branch]: { read: true, filter: ["eq"] },
        },
      } as any),
    ).toThrow(`collides with the '${branch}' branch`);
  }
});

test("field policies are checked against their columns when declared", () => {
  const { service } = sqliteFixture({ records }, []);
  const declare =
    (fields: object, name = "record") =>
    () =>
      Brick.crud(service, {
        name,
        table: records,
        access: "public",
        fields,
      } as any);
  expect(declare({ missing: { read: true } })).toThrow(
    "Unknown CRUD field 'missing'",
  );
  expect(declare({ id: { read: true, update: true } })).toThrow(
    "primary key cannot be updated",
  );
  expect(declare({ active: { read: true, filter: ["contains"] } })).toThrow(
    "requires a string column",
  );
  expect(declare({ email: { read: true, filter: ["nope"] } })).toThrow(
    "Unknown filter operator 'nope'",
  );
  expect(
    declare({ name: { read: true, schema: undefined, sort: true } }),
  ).not.toThrow();
  expect(declare({ id: { read: true } }, "a/b")).toThrow(
    "Invalid resource name",
  );
  expect(
    declare({
      extra: { read: true, schema: undefined, resolve: () => {} },
    }),
  ).toThrow("Derived CRUD field 'extra'");
});

test("text filters need a type the database has LIKE for", async () => {
  const table = pg.pgTable("likes", {
    id: pg.integer("id").primaryKey(),
    uuid: pg.uuid("uuid"),
    amount: pg.numeric("amount"),
    day: pg.date("day"),
    at: pg.timestamp("at", { mode: "string" }),
    mood: pg.pgEnum("mood", ["good", "bad"])("mood"),
    text: pg.text("text"),
    varchar: pg.varchar("varchar"),
    char: pg.char("char", { length: 4 }),
  });
  const declare = (field: string, op: string) => () =>
    Brick.crud(sqliteFixture({}, []).service, {
      name: "like",
      table,
      access: "public",
      fields: { [field]: { filter: [op] } },
    } as any);
  for (const op of ["contains", "startsWith", "endsWith"]) {
    for (const field of ["uuid", "amount", "day", "at", "mood"])
      expect(declare(field, op)).toThrow(
        `Text filter '${op}' requires a string column '${field}'`,
      );
    for (const field of ["text", "varchar", "char"])
      expect(declare(field, op)).not.toThrow();
  }
  // SQLite's LIKE takes any column.
  const prices = sqliteTable("prices", {
    id: integer("id").primaryKey(),
    price: numeric("price"),
  });
  const { service, run } = sqliteFixture({ prices }, [
    "create table prices (id integer primary key, price numeric)",
    "insert into prices values (1, 12.5), (2, 3)",
  ]);
  const api: any = Brick.crud(service, {
    name: "price",
    table: prices,
    access: "public",
    fields: { id: { read: true }, price: { filter: ["contains"] } },
  } as any);
  expect(
    (
      await run(
        api.list.run({
          where: { field: "price", op: "contains", value: "2." },
        }),
      )
    ).items,
  ).toEqual([{ id: 1 }]);
});

test("answers a non-object child of and/or with a 400, not a defect", async () => {
  const { app, service } = fixture();
  const served = app();
  for (const where of [{ and: [null] }, { or: [1, "x"] }]) {
    const response = await json(
      served,
      "POST",
      `/api/${service.name}/record/query`,
      { where },
    );
    expect(response.status).toBe(400);
  }
});
