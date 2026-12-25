import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer, Schema } from "effect";
import * as Brick from "../src";
import { json } from "./crud-helpers";
import { track } from "./helpers";

const orders = sqliteTable("orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  owner: text("owner").notNull(),
  status: text("status").notNull(),
  secret: text("secret"),
});
const events = sqliteTable("events", {
  at: integer("at", { mode: "timestamp_ms" }).primaryKey(),
  name: text("name").notNull(),
});

const ordersDdl = [
  "create table orders (id integer primary key autoincrement, owner text not null, status text not null, secret text)",
  "insert into orders (owner, status, secret) values ('ada', 'paid', 's1'), ('bob', 'paid', 's2')",
];
const eventsDdl = [
  "create table events (at integer primary key, name text not null)",
  "insert into events (at, name) values (1767225600000, 'launch')",
];

/** A database over `tables`, created with `ddl`, and what an app needs to serve it. */
function database<const T extends Record<string, unknown>>(
  tables: T,
  ddl: readonly string[],
) {
  const handle = Brick.Database("handle", { tables, sqlite: ":memory:" });
  const migrate = Layer.effectDiscard(
    Effect.flatMap(handle.Database, (db) =>
      Effect.forEach(ddl, (statement) => db.run(sql.raw(statement))),
    ),
  ).pipe(Layer.provide(handle.layer)) as Layer.Layer<never, any, never>;
  return { handle, migrate };
}

class Actor extends Context.Service<Actor, { user: string }>()("test/Actor") {}
/** The caller named by `x-user`; an anonymous request is refused. */
const Signed = Brick.Middleware({
  provides: Actor,
  error: Brick.Unauthorized,
  resolve: ({ request }) => {
    const user = request.headers.get("x-user");
    return user
      ? Effect.succeed({ user })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" }));
  },
});
/** The rows the caller owns. */
const ownRows = () =>
  Effect.gen(function* () {
    const actor = yield* Actor;
    return eq(orders.owner, actor.user);
  });

function fixture(extra?: (order: any) => void) {
  const { handle, migrate } = database({ orders }, ordersDdl);
  const service = Brick.Service("orderBilling", {
    database: handle,
    middleware: [Signed],
  });
  const order: any = service.resource({ name: "order", table: orders });
  Brick.crud(service, {
    name: "order",
    table: orders,
    access: {
      guard: () => Effect.void,
      scope: ownRows,
    },
    fields: { id: { read: true }, status: { read: true } },
  });
  const archive = order.action({
    name: "archive",
    record: true,
    access: { scope: ownRows },
    input: Schema.Struct({ reason: Schema.String }),
    output: Schema.Struct({
      id: Schema.Number,
      reason: Schema.String,
      secret: Schema.String,
    }),
    execute: ({ input, row, ctx }: any) =>
      Effect.gen(function* () {
        yield* ctx.db
          .update(orders)
          .set({ status: "archived" })
          .where(eq(orders.id, row.id));
        return { id: row.id, reason: input.reason, secret: row.secret };
      }),
  });
  order.action({
    name: "importCsv",
    input: Schema.Struct({ csv: Schema.String }),
    output: Schema.Struct({ imported: Schema.Number }),
    execute: ({ input, row }: any) =>
      Effect.succeed({
        imported: input.csv.split("\n").length + (row === undefined ? 0 : 100),
      }),
  });
  extra?.(order);
  service.action({
    name: "getSummary",
    method: "GET",
    output: Schema.Struct({ ok: Schema.Boolean }),
    execute: () => Effect.succeed({ ok: true }),
  });
  const app = track(
    Brick.App({ services: [service], layer: migrate, docs: false }),
  );
  return {
    service,
    app,
    handle,
    archive,
    layer: Layer.merge(handle.layer, migrate),
  };
}

const call = (
  app: { handle(request: Request): Response | Promise<Response> },
  method: string,
  path: string,
  user?: string,
  body?: unknown,
) => json(app, method, path, body, user ? { "x-user": user } : {});

test("service, CRUD and resource actions follow the owner tree in kebab-case", () => {
  const { service, app } = fixture();
  expect(
    app.definition.routes.map((route) => `${route.method} ${route.path}`),
  ).toEqual(
    expect.arrayContaining([
      "POST /api/order-billing/order/query",
      "GET /api/order-billing/order/:id",
      "POST /api/order-billing/order",
      "PATCH /api/order-billing/order/:id",
      "DELETE /api/order-billing/order/:id",
      "POST /api/order-billing/order/find-one",
      "POST /api/order-billing/order/:id/archive",
      "POST /api/order-billing/order/import-csv",
      "GET /api/order-billing/get-summary",
    ]),
  );
  expect(service.getAction("order.archive")).toBeDefined();
});

test("a record action loads its row through its own access and answers 404 for hidden rows", async () => {
  const { app } = fixture();
  const ok = await call(
    app,
    "POST",
    "/api/order-billing/order/1/archive",
    "ada",
    {
      reason: "done",
    },
  );
  expect(ok.status).toBe(200);
  // The row holds every column, including ones crud hides from reads.
  expect(await ok.json()).toEqual({ id: 1, reason: "done", secret: "s1" });

  // Bob's row exists, but the action's scope hides it from ada.
  const hidden = await call(
    app,
    "POST",
    "/api/order-billing/order/2/archive",
    "ada",
    { reason: "x" },
  );
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toMatchObject({ code: "NOT_FOUND" });
  const missing = await call(
    app,
    "POST",
    "/api/order-billing/order/99/archive",
    "ada",
    { reason: "x" },
  );
  expect(missing.status).toBe(404);
  // The middleware refuses an anonymous caller before any row loads.
  const anonymous = await call(
    app,
    "POST",
    "/api/order-billing/order/1/archive",
    undefined,
    { reason: "x" },
  );
  expect(anonymous.status).toBe(401);
  // A caller of the wrong kind of id gets the same 404.
  expect(
    (
      await call(app, "POST", "/api/order-billing/order/abc/archive", "ada", {
        reason: "x",
      })
    ).status,
  ).toBe(400);

  const imported = await call(
    app,
    "POST",
    "/api/order-billing/order/import-csv",
    "ada",
    { csv: "a\nb" },
  );
  expect(await imported.json()).toEqual({ imported: 2 });
  const listed = await call(
    app,
    "POST",
    "/api/order-billing/order/query",
    "ada",
    {},
  );
  expect((await listed.json()).items).toEqual([{ id: 1, status: "archived" }]);
});

test("a record action runs in-process with the id in its input", async () => {
  const { archive, layer } = fixture();
  const as = (name: string) => ({
    request: new Request("http://localhost", { headers: { "x-user": name } }),
  });
  const run = (id: number, name: string) =>
    Effect.runPromise(
      archive
        .run({ id, reason: "r" }, as(name))
        .pipe(Effect.provide(layer)) as Effect.Effect<unknown, never>,
    );
  expect(await run(1, "ada")).toEqual({ id: 1, reason: "r", secret: "s1" });
  await expect(run(2, "ada")).rejects.toMatchObject({ _tag: "NotFound" });
});

test("a record action needs its own access, with or without crud", async () => {
  const { handle, migrate } = database({ orders }, ordersDdl);
  const bare = Brick.Service("bare", { database: handle });
  bare.resource({ name: "order", table: orders }).action({
    name: "ship",
    record: true,
    execute: ({ row }: any) => Effect.succeed(row),
  });
  expect(() =>
    Brick.App({ services: [bare], layer: migrate, docs: false }),
  ).toThrow(/needs `access`/);

  const withCrud = Brick.Service("withCrud", { database: handle });
  Brick.crud(withCrud, {
    name: "order",
    table: orders,
    access: "public",
    fields: { id: { read: true } },
  });
  (withCrud.getResource("order") as any).action({
    name: "ship",
    record: true,
    execute: ({ row }: any) => Effect.succeed(row),
  });
  expect(() =>
    Brick.App({ services: [withCrud], layer: migrate, docs: false }),
  ).toThrow(/needs `access`/);

  const scoped = Brick.Service("scoped", {
    database: handle,
    middleware: [Signed],
  });
  scoped.resource({ name: "order", table: orders }).action({
    name: "ship",
    record: true,
    method: "GET",
    access: { scope: ownRows },
    output: Schema.Struct({ status: Schema.String }),
    execute: ({ row }: any) => Effect.succeed({ status: row.status }),
  });
  const app = track(
    Brick.App({ services: [scoped], layer: migrate, docs: false }),
  );
  expect(
    (await call(app, "GET", "/api/scoped/order/1/ship", "ada")).status,
  ).toBe(200);
  expect(
    (await call(app, "GET", "/api/scoped/order/1/ship", "bob")).status,
  ).toBe(404);
});

test("a guard beside access refuses the call, and one inside access is refused when declared", async () => {
  const refuse = () => Effect.fail(new Brick.Forbidden({ message: "No" }));
  const execute = () => Effect.succeed(null);
  const decide = () => ({});
  const access = { scope: ownRows };
  const { app, service } = fixture((order) => {
    order.action({
      name: "ship",
      record: true,
      access,
      guard: refuse,
      execute,
    });
    order.command("refund", { access, guard: refuse, decide });
  });
  for (const name of ["ship", "refund"])
    expect(
      (await call(app, "POST", `/api/order-billing/order/1/${name}`, "ada"))
        .status,
    ).toBe(403);

  class Access {
    scope = ownRows;
    guard() {
      return refuse();
    }
  }
  const order: any = service.getResource("order");
  const instead =
    "in service 'orderBilling', in `access`: `guard` would be ignored here. Put `guard` beside `access`, not inside it.";
  for (const [inside, message] of [
    [{ ...access, guard: refuse }, instead],
    [Object.assign(Object.create({ guard: refuse }), access), instead],
    [new Access(), instead],
    [{ ...access, authorize: refuse }, "`authorize` would be ignored here."],
    [{ ...access, authorize: false }, "`authorize` would be ignored here."],
  ] as const) {
    expect(() =>
      order.action({ name: "open", record: true, access: inside, execute }),
    ).toThrow(message);
    expect(() => order.command("open", { access: inside, decide })).toThrow(
      message,
    );
  }
  expect(service.getAction("order.open")).toBeUndefined();
});

test("crud's access does not affect how a record action loads its row", async () => {
  const { app } = fixture((order) =>
    order.action({
      name: "reopen",
      record: true,
      public: true,
      access: "public",
      output: Schema.Struct({ owner: Schema.String }),
      execute: ({ row }: any) => Effect.succeed({ owner: row.owner }),
    }),
  );
  // crud's scope would hide bob's row from an anonymous caller; `access: "public"` loads it.
  const res = await call(app, "POST", "/api/order-billing/order/2/reopen");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ owner: "bob" });
});

test("a resource action may not take a CRUD route or a CRUD action name", () => {
  const { service } = fixture();
  const order: any = service.getResource("order");
  const none = () => Effect.succeed(null);
  for (const name of ["count", "findOne", "bulkDelete", "query"])
    expect(() => order.action({ name, execute: none })).toThrow(
      /duplicate name/,
    );
  expect(() => order.action({ name: "list", execute: none })).toThrow(
    /duplicate name "order.list"/,
  );
});

test("crud refuses to install over a resource action that took one of its segments", () => {
  const { handle } = database({ orders }, ordersDdl);
  const service = Brick.Service("shop", { database: handle });
  const order: any = service.resource({ name: "order", table: orders });
  order.action({ name: "count", execute: () => Effect.succeed(null) });
  expect(() =>
    Brick.crud(service, {
      name: "order",
      table: orders,
      access: "public",
      fields: { id: { read: true } },
    }),
  ).toThrow(
    /duplicate name "order.count".*"count" is a @brickkit\/core\/crud route/,
  );
});

test("rejects a bad action name, access on a plain action, a path without :id, and an input that is not a struct", () => {
  const { service } = fixture();
  const order: any = service.getResource("order");
  const execute = () => Effect.succeed(null);
  expect(() => order.action({ name: "a.b", execute })).toThrow(
    "Invalid resource action name 'a.b'",
  );
  expect(() =>
    order.action({ name: "plain", access: "public", execute }),
  ).toThrow(/Only record actions take `access`/);
  expect(() =>
    order.action({
      name: "wrongPath",
      record: true,
      path: "/x",
      access: "public",
      execute,
    }),
  ).toThrow("needs ':id' in its path");
  expect(() =>
    order.action({
      name: "union",
      record: true,
      access: "public",
      input: Schema.Union([Schema.String, Schema.Number]),
      execute,
    }),
  ).toThrow("input must be a Schema.Struct");
});

test("OpenAPI groups resource routes under their paths, and the architecture lists the actions", async () => {
  const { service, app } = fixture();
  const spec = Brick.generateOpenApiSpec({ services: [service] });
  expect(Object.keys(spec.paths)).toEqual(
    expect.arrayContaining([
      "/api/order-billing/order/{id}/archive",
      "/api/order-billing/order/import-csv",
      "/api/order-billing/get-summary",
    ]),
  );
  const services = await (await call(app, "GET", "/_brick/services")).json();
  const [listed] = services.services;
  const archive = listed.actions.find(
    (action: any) => action.name === "order.archive",
  );
  expect(archive).toMatchObject({
    method: "POST",
    path: "/api/order-billing/order/:id/archive",
  });
});

test("a record action finds a row whose id column holds dates, and refuses a date it cannot read", async () => {
  const { handle, migrate } = database({ events }, eventsDdl);
  const service = Brick.Service("calendar", { database: handle });
  service.resource({ name: "event", table: events, id: events.at }).action({
    name: "show",
    record: true,
    method: "GET",
    access: "public",
    output: Schema.Struct({ name: Schema.String }),
    execute: ({ row }: any) => Effect.succeed({ name: row.name }),
  });
  const app = track(
    Brick.App({ services: [service], layer: migrate, docs: false }),
  );
  const at = new Date(1767225600000).toISOString();
  const response = await call(
    app,
    "GET",
    `/api/calendar/event/${encodeURIComponent(at)}/show`,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ name: "launch" });
  expect(
    (await call(app, "GET", "/api/calendar/event/not-a-date/show")).status,
  ).toBe(404);
});

test("loadRecord loads through access, and says so when there is none", async () => {
  const { handle, migrate } = database({ orders }, ordersDdl);
  const service = Brick.Service("loader", { database: handle });
  const order: any = service.resource({ name: "order", table: orders });
  const run = <A>(effect: Effect.Effect<A, unknown, any>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(Layer.merge(handle.layer, migrate)),
      ) as Effect.Effect<A>,
    );
  const through = (id: unknown, access: any, owner = "ada") =>
    run(
      Effect.gen(function* () {
        const db: any = yield* handle.Database;
        return yield* Brick.loadRecord(order, {
          id,
          ctx: { db },
          access,
        }).pipe(Effect.provideService(Actor, { user: owner }));
      }),
    );
  expect(await through(1, "public")).toMatchObject({ owner: "ada" });
  expect(await through(99, "public")).toBeUndefined();
  expect(await through("x", "public")).toBeUndefined();
  expect(await through(2, { scope: ownRows })).toBeUndefined();
  await expect(through(1, undefined)).rejects.toThrow(
    /has no access rule for loading records/,
  );
});

test("idSchema is a number for a number column and a string otherwise", () => {
  expect(Schema.is(Brick.idSchema(orders.id))(1)).toBe(true);
  expect(Schema.is(Brick.idSchema(orders.id))("1")).toBe(false);
  expect(Schema.is(Brick.idSchema(orders.owner))("a")).toBe(true);
});
