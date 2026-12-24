import { expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { blob, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Schema } from "effect";
import * as Brick from "../src";
import { json, sqliteFixture } from "./crud-helpers";

const records = sqliteTable("records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  email: text("email"),
  private: text("private"),
  active: integer("active", { mode: "boolean" }).default(true),
});
const recordsDdl = `create table records (
  id integer primary key autoincrement,
  name text not null unique,
  email text,
  private text,
  active integer default 1
)`;

function fixture<const F extends Parameters<typeof Brick.crud>[1]["fields"]>(
  fields: F,
  extra: {
    access?: "public" | Brick.CrudAccess<F, any>;
    operations?: Record<string, boolean> | false;
    hooks?: Brick.CrudHooks<any>;
    seed?: string[];
    middleware?: readonly Brick.AnyMiddleware[];
  } = {},
) {
  const { seed = [], middleware, ...options } = extra;
  const base = sqliteFixture(
    { records },
    [recordsDdl, ...seed],
    middleware && { middleware },
  );
  const api = Brick.crud(base.service, {
    name: "record",
    table: records,
    id: records.id,
    fields,
    access: "public",
    ...options,
  } as any) as any;
  return { ...base, api };
}

/** A guard that refuses the call. */
const refuse = (message = "Not allowed") =>
  Effect.fail(new Brick.Forbidden({ message }));

const defaultFields = {
  id: { read: true, filter: ["eq", "in"] },
  name: {
    read: true,
    create: true,
    update: true,
    filter: ["eq", "contains"],
    sort: true,
  },
  email: {
    read: true,
    create: true,
    scrub: ({ value }: { value: unknown }) =>
      Effect.succeed(value === null ? null : "masked"),
  },
  active: { read: true, create: true },
} as const;

test("defaults, explicit fields, scrubbing and writes use a real database", async () => {
  const { api: r, run, fails } = fixture(defaultFields as any);
  expect(
    await run(r.create.run({ name: "A", email: "a@example.com" })),
  ).toEqual({ id: 1, name: "A", email: "masked", active: true });
  expect(await run(r.get.run({ id: 1 }))).toEqual({
    id: 1,
    name: "A",
    email: "masked",
    active: true,
  });
  expect(await run(r.update.run({ id: 1, data: { name: "B" } }))).toMatchObject(
    { name: "B", email: "masked" },
  );
  expect(await run(r.list.run({ includeTotal: true }))).toEqual({
    items: [{ id: 1, name: "B", email: "masked", active: true }],
    total: 1,
    limit: 20,
    offset: 0,
  });
  expect(await run(r.delete.run({ id: 1 }))).toEqual({ success: true });
  expect(await fails(r.get.run({ id: 1 }))).toMatchObject({
    code: "NOT_FOUND",
  });
  expect(await run(r.findOne.run({}))).toBeNull();
});

test("filter AST, selection, total opt-in and offset paging", async () => {
  const { api: r, run } = fixture(defaultFields as any);
  await run(r.create.run({ name: "A%" }));
  await run(r.create.run({ name: "Other" }));
  expect(
    await run(
      r.list.run({
        where: { field: "name", op: "contains", value: "%" },
        select: ["name"],
      }),
    ),
  ).toEqual({ items: [{ name: "A%" }], limit: 20, offset: 0 });
  expect(
    await run(
      r.count.run({
        where: {
          or: [
            { field: "id", op: "eq", value: 1 },
            { field: "name", op: "eq", value: "Other" },
          ],
        },
      }),
    ),
  ).toEqual({ count: 2 });
  expect(
    await run(r.count.run({ where: { field: "id", op: "in", value: [2] } })),
  ).toEqual({ count: 1 });
  expect(
    await run(r.exists.run({ where: { field: "id", op: "eq", value: 99 } })),
  ).toEqual({ exists: false });
  expect(
    await run(r.list.run({ select: ["id"], limit: 1, offset: 1 })),
  ).toEqual({ items: [{ id: 2 }], limit: 1, offset: 1 });
});

test("rejects hidden fields, unknown fields, operators and invalid write input", async () => {
  const { api: r, fails } = fixture(defaultFields as any);
  for (const input of [
    { select: ["private"] },
    { where: { field: "email", op: "eq", value: "x" } },
    { where: { field: "name", op: "in", value: ["x"] } },
    { limit: 101 },
    { unknown: true },
  ])
    expect(await fails(r.list.run(input))).toMatchObject({ status: 400 });
  expect(
    await fails(r.create.run({ name: "A", private: "secret" })),
  ).toMatchObject({ status: 400 });
  expect(
    await fails(r.update.run({ id: 1, data: { email: "x" } })),
  ).toMatchObject({ status: 400 });
});

test("a resource with no writable field rejects every key and keeps the row", async () => {
  const f = fixture(
    { id: { read: true }, name: { read: true } },
    {
      operations: { bulkCreate: true, bulkUpdate: true },
      seed: ["insert into records (name, private) values ('Ada', 'secret')"],
    },
  );
  const app = f.app();
  const base = `/api/${f.service.name}/record`;
  const extra = { id: 9, private: "changed" };
  for (const [method, path, body, at] of [
    ["POST", base, { name: "Eve", ...extra }, ""],
    ["PATCH", `${base}/1`, { data: extra }, "/data"],
    [
      "POST",
      `${base}/bulk-create`,
      { items: [{ name: "Eve", ...extra }] },
      "/items/0",
    ],
    [
      "POST",
      `${base}/bulk-update`,
      { items: [{ id: 1, data: extra }] },
      "/items/0/data",
    ],
  ] as const) {
    const response = await json(app, method, path, body);
    expect(response.status).toBe(400);
    expect((await response.json()).errors).toContainEqual({
      path: `${at}/private`,
      message: "Unexpected property",
    });
  }
  for (const data of [[], "x", 5])
    expect((await json(app, "PATCH", `${base}/1`, { data })).status).toBe(400);
  const list = await json(app, "POST", `${base}/query`, {});
  expect((await list.json()).items).toEqual([{ id: 1, name: "Ada" }]);

  for (const call of [
    f.api.update.run({ id: 1, data: extra }),
    f.api.create.run({ name: "Eve" }),
  ])
    expect(await f.fails(call)).toMatchObject({ status: 400 });
  expect(await f.db((db) => db.select().from(records))).toMatchObject([
    { id: 1, name: "Ada", private: "secret" },
  ]);
});

test("scope protects all reads and mutations even local actions", async () => {
  const {
    api: r,
    run,
    fails,
    db,
  } = fixture(
    { id: { read: true }, name: { read: true, update: true } },
    {
      access: {
        guard: () => Effect.void,
        scope: ({ operation }) =>
          Effect.succeed(
            operation === "create" ? undefined : eq(records.id, 1),
          ),
      },
    },
  );
  await db((d) =>
    d.insert(records).values([{ name: "allowed" }, { name: "hidden" }]),
  );
  expect((await run(r.list.run({}))).items).toEqual([
    { id: 1, name: "allowed" },
  ]);
  expect(await run(r.count.run({}))).toEqual({ count: 1 });
  expect(await run(r.exists.run({}))).toEqual({ exists: true });
  expect(await fails(r.get.run({ id: 2 }))).toMatchObject({
    code: "NOT_FOUND",
  });
  expect(
    await fails(r.update.run({ id: 2, data: { name: "bad" } })),
  ).toMatchObject({ code: "NOT_FOUND" });
  expect(await fails(r.delete.run({ id: 2 }))).toMatchObject({
    code: "NOT_FOUND",
  });
  expect((await db((d) => d.select().from(records)))[1].name).toBe("hidden");
});

test("operation disabling removes local capabilities", () => {
  const { api: r } = fixture(
    { id: { read: true } },
    { operations: { delete: false, create: false } },
  );
  expect("delete" in r).toBe(false);
  expect("create" in r).toBe(false);
  expect(typeof r.count.run).toBe("function");
  expect("bulkCreate" in r).toBe(false);
});

test("trusted hooks can supply internal fields without exposing them", async () => {
  const hooks: string[] = [];
  const {
    api: r,
    run,
    db,
  } = fixture(
    { id: { read: true }, name: { read: true, create: true, update: true } },
    {
      hooks: {
        beforeCreate: ({ data }) =>
          Effect.sync(() => {
            data.private = "internal";
            hooks.push("beforeCreate");
          }),
        afterCreate: ({ row }) =>
          Effect.sync(() => {
            expect(row.private).toBe("internal");
            hooks.push("afterCreate");
          }),
        beforeUpdate: () => Effect.sync(() => void hooks.push("beforeUpdate")),
        afterUpdate: () => Effect.sync(() => void hooks.push("afterUpdate")),
        beforeDelete: () => Effect.sync(() => void hooks.push("beforeDelete")),
        afterDelete: () => Effect.sync(() => void hooks.push("afterDelete")),
      },
    },
  );
  expect(await run(r.create.run({ name: "A" }))).toEqual({ id: 1, name: "A" });
  expect((await db((d) => d.select().from(records)))[0].private).toBe(
    "internal",
  );
  await run(r.update.run({ id: 1, data: { name: "B" } }));
  await run(r.delete.run({ id: 1 }));
  expect(hooks).toEqual([
    "beforeCreate",
    "afterCreate",
    "beforeUpdate",
    "afterUpdate",
    "beforeDelete",
    "afterDelete",
  ]);
});

test("authorization and scoped-create rejection do not modify storage", async () => {
  const {
    api: r,
    fails,
    db,
  } = fixture(
    { name: { create: true, read: true } },
    {
      access: {
        guard: ({ operation }) =>
          operation === "delete" ? refuse() : Effect.void,
        scope: () => Effect.succeed(eq(records.id, 1)),
      },
    },
  );
  expect(await fails(r.create.run({ name: "A" }))).toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await fails(r.delete.run({ id: 1 }))).toMatchObject({
    code: "FORBIDDEN",
    status: 403,
  });
  expect(await db((d) => d.select().from(records))).toEqual([]);
});

test("unique database constraints return conflict without modifying the existing row", async () => {
  const { api: r, run, fails } = fixture(defaultFields as any);
  await run(r.create.run({ name: "A" }));
  expect(await fails(r.create.run({ name: "A" }))).toMatchObject({
    code: "CONFLICT",
    status: 409,
  });
  expect(await run(r.count.run({}))).toEqual({ count: 1 });
});

const deepWhere = (depth: number): unknown => {
  let node: unknown = { field: "name", op: "eq", value: "x" };
  for (let i = 0; i < depth; i++) node = { and: [node] };
  return node;
};

test("deeply nested where rejects with 400 before validation recurses", async () => {
  const {
    api: r,
    fails,
    service,
    app: serve,
  } = fixture({
    id: { read: true },
    name: { read: true, filter: ["eq"] },
  });
  // Past the 20-level bound but below any generic HTTP nesting cap.
  expect(await fails(r.list.run({ where: deepWhere(64) }))).toMatchObject({
    status: 400,
  });
  // Deep enough to overflow the decoder's recursion without the pre-validation walk.
  expect(await fails(r.list.run({ where: deepWhere(500) }))).toMatchObject({
    status: 400,
  });
  expect(await fails(r.count.run({ where: deepWhere(20_000) }))).toMatchObject({
    status: 400,
  });
  const response = await json(
    serve(),
    "POST",
    `/api/${service.name}/record/count`,
    { where: deepWhere(30) },
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    code: "VALIDATION_FAILED",
    errors: [{ path: "where", message: "Filter nesting exceeds 20 levels" }],
  });
});

test("boolean columns are sortable", async () => {
  const { api: r, run } = fixture({
    id: { read: true },
    name: { read: true, create: true },
    active: { read: true, create: true, sort: true },
  });
  await run(r.create.run({ name: "on", active: true }));
  await run(r.create.run({ name: "off", active: false }));
  expect(
    await run(
      r.list.run({
        select: ["name"],
        orderBy: [{ field: "active", direction: "asc" }],
      }),
    ),
  ).toEqual({ items: [{ name: "off" }, { name: "on" }], limit: 20, offset: 0 });
  expect(
    await run(
      r.list.run({
        select: ["name"],
        orderBy: [{ field: "active", direction: "desc" }],
      }),
    ),
  ).toEqual({ items: [{ name: "on" }, { name: "off" }], limit: 20, offset: 0 });
});

test("guard receives validated inputs for each operation", async () => {
  const calls: { operation: string; input: unknown }[] = [];
  const {
    api: r,
    run,
    fails,
  } = fixture(
    {
      id: { read: true, filter: ["eq"] },
      name: {
        read: true,
        create: true,
        update: true,
        filter: ["eq"],
        sort: true,
      },
    },
    {
      access: {
        guard: ({ operation, input }) =>
          Effect.suspend(() => {
            calls.push({ operation, input });
            const allowed =
              operation !== "list" ||
              !input.where ||
              !("field" in input.where) ||
              (input.where.field === "name" &&
                input.where.op === "eq" &&
                input.where.value === "A");
            return allowed ? Effect.void : refuse();
          }),
      },
    },
  );
  expect(await fails(r.get.run({ id: "invalid" }))).toMatchObject({
    status: 400,
    message: expect.stringContaining("Validation failed"),
  });
  expect(calls).toEqual([]);
  await run(r.create.run({ name: "A" }));
  const query = {
    select: ["name"],
    where: { field: "name", op: "eq", value: "A" },
    orderBy: [{ field: "name", direction: "asc" }],
    limit: 1,
    offset: 0,
    includeTotal: true,
  };
  expect((await run(r.list.run(query))).items).toEqual([{ name: "A" }]);
  expect(
    await fails(r.list.run({ where: { field: "name", op: "eq", value: "B" } })),
  ).toMatchObject({ code: "FORBIDDEN" });
  await run(r.get.run({ id: 1, select: ["name"] }));
  await run(r.findOne.run({ select: ["name"] }));
  await run(r.count.run({ where: { field: "id", op: "eq", value: 1 } }));
  await run(r.exists.run({}));
  await run(r.update.run({ id: 1, data: { name: "B" } }));
  await run(r.delete.run({ id: 1 }));
  expect(calls).toEqual([
    { operation: "create", input: { name: "A" } },
    { operation: "list", input: query },
    {
      operation: "list",
      input: { where: { field: "name", op: "eq", value: "B" } },
    },
    { operation: "get", input: { id: 1, select: ["name"] } },
    { operation: "findOne", input: { select: ["name"] } },
    {
      operation: "count",
      input: { where: { field: "id", op: "eq", value: 1 } },
    },
    { operation: "exists", input: {} },
    { operation: "update", input: { id: 1, data: { name: "B" } } },
    { operation: "delete", input: { id: 1 } },
  ]);
});

class Actor extends Context.Service<Actor, { id: string; role: string }>()(
  "test/Actor",
) {}
const Signed = Brick.Middleware({
  provides: Actor,
  error: Brick.Unauthorized,
  resolve: ({ request }) => {
    const id = request.headers.get("x-user");
    return id
      ? Effect.succeed({ id, role: request.headers.get("x-role") ?? "guest" })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" }));
  },
});
const asUser = (id: string, role = "guest") => ({
  request: new Request("http://x", {
    headers: { "x-user": id, "x-role": role },
  }),
});

test("CRUD distinguishes missing users (the middleware, 401) and signed-in users (the guard, 403)", async () => {
  const { api: r, fails } = fixture(
    { name: { read: true } },
    { access: { guard: () => refuse() }, middleware: [Signed] },
  );
  expect(await fails(r.list.run({}))).toMatchObject({
    code: "UNAUTHORIZED",
    status: 401,
  });
  expect(await fails(r.list.run({}, asUser("guest")))).toMatchObject({
    code: "FORBIDDEN",
    status: 403,
  });
});

test("access without a guard denies by default", async () => {
  const { api: r, fails } = fixture({ name: { read: true } }, { access: {} });
  expect(await fails(r.list.run({}))).toMatchObject({
    code: "FORBIDDEN",
    status: 403,
  });
});

test("scope and guard read the service's actor", async () => {
  const {
    api: r,
    run,
    fails,
    db,
  } = fixture(
    { id: { read: true }, name: { read: true, create: true } },
    {
      middleware: [Signed],
      access: {
        guard: function* () {
          const actor = yield* Actor;
          if (actor.role !== "member")
            return yield* new Brick.Forbidden({ message: "Members only" });
        },
        // Each caller sees the rows named after them.
        scope: function* () {
          const actor = yield* Actor;
          return eq(records.name, actor.id);
        },
      },
    },
  );
  await db((d) => d.insert(records).values([{ name: "ann" }, { name: "bob" }]));
  expect((await run(r.list.run({}, asUser("ann", "member")))).items).toEqual([
    { id: 1, name: "ann" },
  ]);
  expect((await run(r.list.run({}, asUser("bob", "member")))).items).toEqual([
    { id: 2, name: "bob" },
  ]);
  expect(await fails(r.list.run({}, asUser("ann", "guest")))).toMatchObject({
    code: "FORBIDDEN",
    message: "Members only",
  });
  expect(await fails(r.list.run({}))).toMatchObject({ code: "UNAUTHORIZED" });
});

test("derived read fields batch scoped parents over HTTP", async () => {
  let allowed = true;
  const batches: unknown[][] = [];
  const { service, app: serve } = fixture(
    {
      id: { read: true },
      name: { read: true },
      children: {
        read: true,
        schema: Schema.Array(Schema.String),
        resolve: ({ rows }: { rows: readonly Record<string, unknown>[] }) =>
          Effect.sync(() => {
            batches.push(rows.map((row) => row.id));
            return rows.map((row) => [`child-${row.id}`]);
          }),
        scrub: ({ value }: { value: unknown }) => Effect.succeed(value),
      },
    },
    {
      access: {
        guard: () =>
          allowed
            ? Effect.void
            : Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
        scope: () => Effect.succeed(eq(records.active, true)),
      },
      operations: { create: false, update: false, delete: false },
      seed: [
        "insert into records (name, private, active) values ('A', 'secret', 1), ('hidden', 'secret', 0), ('B', 'secret', 1)",
      ],
    },
  );
  const app = serve();
  const base = `/api/${service.name}/record`;
  const request = (path: string, body: unknown) =>
    json(app, "POST", `${base}${path}`, body);
  expect(await (await request("/query", {})).json()).toEqual({
    items: [
      { id: 1, name: "A" },
      { id: 3, name: "B" },
    ],
    limit: 20,
    offset: 0,
  });
  expect(batches).toEqual([]);
  expect(await (await request("/find-one", {})).json()).toEqual({
    id: 1,
    name: "A",
  });
  const response = await request("/query", {
    select: ["id"],
    include: ["children"],
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    items: [
      { id: 1, children: ["child-1"] },
      { id: 3, children: ["child-3"] },
    ],
    limit: 20,
    offset: 0,
  });
  expect(batches).toEqual([[1, 3]]);
  const found = await request("/find-one", {
    select: ["name"],
    include: ["children"],
  });
  expect(await found.json()).toEqual({ name: "A", children: ["child-1"] });
  const one = await json(app, "GET", `${base}/3?include=children`);
  expect(await one.json()).toEqual({ id: 3, name: "B", children: ["child-3"] });
  expect((await json(app, "GET", `${base}/2`)).status).toBe(404);
  const before = batches.length;
  allowed = false;
  expect((await request("/query", { include: ["children"] })).status).toBe(401);
  expect(batches.length).toBe(before);
  allowed = true;
  expect((await request("/query", { include: ["missing"] })).status).toBe(400);
  expect(
    (
      await request("/query", {
        where: { field: "children", op: "eq", value: [] },
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await request("/query", {
        orderBy: [{ field: "children", direction: "asc" }],
      })
    ).status,
  ).toBe(400);
  expect(batches.length).toBe(before);
});

test("a value its column can't hold is a bad request, also past a custom schema", async () => {
  const events = sqliteTable("events", {
    id: integer("id").primaryKey({ autoIncrement: true }),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
  });
  const base = sqliteFixture({ events }, [
    "create table events (id integer primary key autoincrement, at integer not null)",
  ]);
  const r: any = Brick.crud(base.service, {
    name: "event",
    table: events,
    access: "public",
    fields: {
      id: { read: true },
      at: { read: true, create: true, schema: Schema.String },
    },
  });
  expect(await base.fails(r.create.run({ at: "not a date" }))).toMatchObject({
    code: "BAD_REQUEST",
    status: 400,
  });
  expect(
    await base.run(r.create.run({ at: "2026-01-01T00:00:00.000Z" })),
  ).toMatchObject({ id: 1 });
  // `new Date` would move these into the next month.
  for (const at of [
    "2026-02-30T00:00:00Z",
    "2026-04-31T00:00:00.000Z",
    "2026-02-29",
    "2026-02-30T00:00:00+05:30",
  ])
    expect(await base.fails(r.create.run({ at }))).toMatchObject({
      status: 400,
    });
  expect(
    await base.run(r.create.run({ at: "2024-02-29T24:00:00Z" })),
  ).toMatchObject({ at: "2024-03-01T00:00:00.000Z" });
});

test("a bigint kept as a blob filters by equality, and refuses to sort or compare", async () => {
  const counters = sqliteTable("counters", {
    id: integer("id").primaryKey(),
    n: blob("n", { mode: "bigint" }).notNull(),
  });
  const declare = (n: object) => {
    const base = sqliteFixture({ counters }, [
      "create table counters (id integer primary key, n blob not null)",
    ]);
    const api: any = Brick.crud(base.service, {
      name: "counter",
      table: counters,
      access: "public",
      fields: { id: { read: true }, n: { read: true, create: true, ...n } },
    } as any);
    return { ...base, api };
  };
  expect(() => declare({ sort: true })).toThrow("Sorting is unsupported");
  for (const op of ["gt", "gte", "lt", "lte", "between"])
    expect(() => declare({ filter: [op] })).toThrow(
      `Ordered filter '${op}' is unsupported for 'n'`,
    );
  const { api, run } = declare({ filter: ["eq", "in"] });
  for (const n of ["9", "10"]) await run(api.create.run({ n }));
  expect(
    (await run(api.list.run({ where: { field: "n", op: "eq", value: "10" } })))
      .items,
  ).toEqual([{ id: 2, n: "10" }]);
});

test("create takes columns named like query options as row data", async () => {
  const notes = sqliteTable("notes", {
    id: integer("id").primaryKey({ autoIncrement: true }),
    where: text("where"),
    select: text("select"),
  });
  const base = sqliteFixture({ notes }, [
    'create table notes (id integer primary key autoincrement, "where" text, "select" text)',
  ]);
  const r: any = Brick.crud(base.service, {
    name: "note",
    table: notes,
    access: "public",
    fields: {
      id: { read: true },
      where: { read: true, create: true },
      select: { read: true, create: true },
    },
  });
  expect(
    await base.run(r.create.run({ where: "home", select: "all" })),
  ).toEqual({ id: 1, where: "home", select: "all" });
});

test("runs the hooks of plugins on the resource and the service after crud's own, in the write's transaction", async () => {
  const fx = sqliteFixture({ records }, [recordsDdl]);
  const seen: string[] = [];
  const hook = (label: string) => () =>
    Effect.sync(() => void seen.push(label));
  const resource = fx.service.resource({ name: "record", table: records });
  resource.use(
    Brick.Plugin({
      name: "@acme/on-resource",
      resource: ({ hooks }) => {
        hooks.beforeCreate(hook("resource:before"));
        hooks.afterCreate(hook("resource:after"));
        hooks.afterCommit(hook("resource:commit"));
        return {};
      },
    })(),
  );
  fx.service.use(
    Brick.Plugin({
      name: "@acme/on-service",
      service: ({ hooks }) => {
        hooks.afterCreate(hook("service:after"));
        hooks.afterCommit(hook("service:commit"));
        hooks.beforeDelete(() => Effect.fail("no deleting"));
        return {};
      },
    })(),
  );
  const api = Brick.crud(fx.service, {
    name: "record",
    table: records,
    access: "public",
    fields: { id: { read: true }, name: { read: true, create: true } },
    hooks: {
      beforeCreate: hook("crud:before"),
      afterCreate: hook("crud:after"),
    },
  });
  const created = await fx.run(api.create.run({ name: "Alice" }));
  expect(seen).toEqual([
    "crud:before",
    "resource:before",
    "crud:after",
    "resource:after",
    "service:after",
    "resource:commit",
    "service:commit",
  ]);
  // A plugin hook that fails rolls the write back.
  await fx.fails(api.delete.run({ id: created.id }));
  expect(
    (await fx.run(api.list.run({}))).items.map((row: any) => row.name),
  ).toEqual(["Alice"]);
});

test("runs every afterCommit hook when an earlier one fails, and gives service hooks the resource", async () => {
  const fx = sqliteFixture({ records }, [recordsDdl]);
  const seen: unknown[] = [];
  fx.service.use(
    Brick.Plugin({
      name: "@acme/commits",
      service: ({ hooks }) => {
        hooks.afterCreate(({ resource }) =>
          Effect.sync(() => void seen.push(resource.serviceName)),
        );
        hooks.afterCommit(() => Effect.fail("first failed"));
        hooks.afterCommit(() => {
          throw new Error("thrown, not failed");
        });
        hooks.afterCommit(({ operation }) =>
          Effect.sync(() => void seen.push(operation)),
        );
        return {};
      },
    })(),
  );
  const api = Brick.crud(fx.service, {
    name: "record",
    table: records,
    access: "public",
    fields: { id: { read: true }, name: { read: true, create: true } },
  });
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    await fx.run(api.create.run({ name: "Alice" }));
  } finally {
    spy.mockRestore();
  }
  expect(seen).toEqual([fx.service.name, "create"]);
});

test("refuses filters and sorting on a Sensitive field, which would tell its value by guessing", () => {
  const { service } = sqliteFixture({ records }, [recordsDdl]);
  for (const policy of [{ filter: ["eq"] }, { sort: true }] as const)
    expect(() =>
      Brick.crud(service, {
        name: "record",
        table: records,
        access: "public",
        fields: {
          id: { read: true },
          private: {
            create: true,
            schema: Brick.Sensitive(Schema.String),
            ...policy,
          },
        },
      } as any),
    ).toThrow(
      /'private' on 'record' in service 'crud_\d+' is Sensitive and cannot have/,
    );
  // Writing it is fine.
  expect(() =>
    Brick.crud(service, {
      name: "record",
      table: records,
      access: "public",
      fields: {
        id: { read: true },
        private: { create: true, schema: Brick.Sensitive(Schema.String) },
      },
    }),
  ).not.toThrow();
});

test("a plugin that requires @brickkit/core/crud installs on a resource once crud() ran", () => {
  const fx = sqliteFixture({ records }, [recordsDdl]);
  const needsCrud = Brick.Plugin({
    name: "@acme/needs-crud",
    requires: ["@brickkit/core/crud"],
    resource: () => ({ ok: true }),
  });
  const resource = fx.service.resource({ name: "record", table: records });
  expect(() => resource.use(needsCrud())).toThrow(
    '@acme/needs-crud requires @brickkit/core/crud, installed on resource "record" before it',
  );
  Brick.crud(fx.service, {
    name: "record",
    table: records,
    access: "public",
    fields: { id: { read: true } },
  });
  expect(resource.use(needsCrud()).ok).toBe(true);
});
