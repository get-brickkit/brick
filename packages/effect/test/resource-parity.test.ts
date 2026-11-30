import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  auditTable as coreAudit,
  brick as coreBrick,
  defineDatabase as coreDatabase,
  defineListener as coreListener,
  defineService as coreService,
  eq as coreEq,
  integer as coreInteger,
  outboxTable as coreOutbox,
  resetGlobalRegistry,
  sqliteTable as coreSqliteTable,
  syncSchema,
  t,
  text as coreText,
} from "@brickkit/core";
import { crud as coreCrud } from "@brickkit/crud";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";
import {
  auditTable,
  brick,
  crud,
  defineDatabase,
  defineListener,
  defineService,
  outboxTable,
} from "../src";
import { json } from "./crud-helpers";
import { track } from "./helpers";

// The same resource on core and on Effect: CRUD, a record action and a command.
const crudFields = {
  id: { read: true, filter: ["eq"] },
  status: { read: true, create: true, update: true },
  owner: { read: true, create: true },
} as const;

const DDL = [
  "create table orders (id integer primary key autoincrement, owner text not null, status text not null)",
  "create table brick_outbox (seq integer primary key autoincrement, id text not null unique, event_id text not null, listener text not null, name text not null, payload text not null, trace_id text, source text, occurred_at integer not null, status text not null, attempts integer not null default 0, last_error text, available_at integer not null, claimed_at integer, delivered_at integer)",
  "create table brick_audit (seq integer primary key autoincrement, id text not null unique, at integer not null, service text not null, action text not null, resource text, record_id text, actor_id text, actor_label text, tenant text, trace_id text, request_id text, meta text)",
];

function effectApp() {
  const file = join(mkdtempSync(join(tmpdir(), "parity-")), "db.sqlite");
  const sqlite = new Database(file);
  for (const statement of DDL) sqlite.run(statement);
  const orders = sqliteTable("orders", {
    id: integer("id").primaryKey({ autoIncrement: true }),
    owner: text("owner").notNull(),
    status: text("status").notNull(),
  });
  const database = defineDatabase({
    tables: {
      orders,
      outbox: outboxTable("sqlite"),
      audit: auditTable("sqlite"),
    },
    sqlite: file,
  });
  const service = defineService("shop", {
    database,
    context: ({ request }) =>
      Effect.succeed({ user: request.headers.get("x-user") }),
    identity: ({ user }) => Effect.succeed(user && { id: String(user) }),
    events: { shipped: Schema.Struct({ id: Schema.Number }) },
  });
  crud(service, {
    name: "order",
    table: orders,
    access: "public",
    fields: crudFields,
    routes: { count: { path: "/total" } },
  } as any);
  const order: any = service.getResource("order");
  const scope = {
    scope: ({ ctx }: any) =>
      Effect.succeed(eq(orders.owner, ctx.user?.id ?? "")),
  };
  order.action({
    name: "archive",
    record: true,
    access: scope,
    output: Schema.Struct({ id: Schema.Number, status: Schema.String }),
    execute: ({ row }: any) =>
      Effect.succeed({ id: row.id, status: row.status }),
  });
  order.command("ship", {
    errors: { NOT_PAID: { status: 409, message: "Only paid orders can ship" } },
    access: scope,
    decide: (row: any, _input: unknown, { error }: any) =>
      row.status !== "paid"
        ? error.NOT_PAID()
        : { set: { status: "shipped" }, emit: { shipped: { id: row.id } } },
  });
  const app = track(
    brick({
      services: [service],
      events: {
        listeners: [
          defineListener({ name: "all", on: "*", run: () => Effect.void }),
        ],
        dispatch: { timer: false },
      },
      docs: false,
      requestLogging: false,
    }),
  );
  const read = (query: string) => sqlite.query(query).all() as any[];
  return {
    app,
    base: "/api/shop/order",
    outbox: () =>
      read("select name, source, payload from brick_outbox order by seq").map(
        (row) => ({ ...row, payload: JSON.parse(row.payload) }),
      ),
    audit: () =>
      read(
        "select action, resource, record_id, actor_id from brick_audit order by seq",
      ),
  };
}

function classicApp() {
  resetGlobalRegistry();
  const orders = coreSqliteTable("orders", {
    id: coreInteger("id").primaryKey({ autoIncrement: true }),
    owner: coreText("owner").notNull(),
    status: coreText("status").notNull(),
  });
  const outbox = coreOutbox("sqlite");
  const audit = coreAudit("sqlite");
  const database = coreDatabase({ tables: { orders, outbox, audit } });
  const db: any = database.getDb();
  syncSchema([orders, outbox, audit], db);
  const service = coreService("shop", {
    database,
    context: ({ request }) => ({ user: request.headers.get("x-user") }),
    identity: (ctx) => (ctx.user ? { id: String(ctx.user) } : null),
    events: { shipped: t.Object({ id: t.Number() }) },
  });
  const order = service.resource({ name: "order", table: orders }).use(
    coreCrud({
      access: "public",
      fields: crudFields as any,
      routes: { count: { path: "/total" } },
    }),
  );
  const scope = {
    scope: ({ ctx }: any) => coreEq(orders.owner, String(ctx.user ?? "")),
  };
  order.action({
    name: "archive",
    record: true,
    access: scope,
    output: t.Object({ id: t.Number(), status: t.String() }),
    execute: ({ row }: any) => ({ id: row.id, status: row.status }),
  });
  order.command("ship", {
    errors: { NOT_PAID: { status: 409, message: "Only paid orders can ship" } },
    access: scope,
    decide: (row: any, _input: unknown, { error }: any) =>
      row.status !== "paid"
        ? error.NOT_PAID()
        : { set: { status: "shipped" }, emit: { shipped: { id: row.id } } },
  });
  const app = coreBrick({
    services: [service],
    events: {
      listeners: [coreListener({ name: "all", on: "*", run: () => {} })],
      dispatch: { timer: false },
    },
    docs: false,
    requestLogging: false,
  });
  return {
    app,
    base: "/api/shop/order",
    outbox: () =>
      (
        db.$client
          .query("select name, source, payload from brick_outbox order by seq")
          .all() as any[]
      ).map((row) => ({ ...row, payload: JSON.parse(row.payload) })),
    audit: () =>
      db.$client
        .query(
          "select action, resource, record_id, actor_id from brick_audit order by seq",
        )
        .all() as any[],
  };
}

type Step = [method: string, path: string, user?: string, body?: unknown];

const script: Step[] = [
  ["POST", "", "ada", { owner: "ada", status: "paid" }],
  ["POST", "", "bob", { owner: "bob", status: "paid" }],
  ["POST", "", "ada", { owner: "ada", status: "placed" }],
  ["POST", "/1/archive", "ada", {}],
  ["POST", "/2/archive", "ada", {}],
  ["POST", "/99/archive", "ada", {}],
  ["POST", "/1/archive", undefined, {}],
  ["POST", "/3/ship", "ada", {}],
  ["POST", "/1/ship", "ada", {}],
  ["POST", "/1/ship", "ada", {}],
  ["POST", "/2/ship", "ada", {}],
  ["PATCH", "/3", "ada", { data: { status: "paid" } }],
  ["POST", "/total", "ada", {}],
  ["POST", "/count", "ada", {}],
  ["DELETE", "/3", "ada"],
];

test("record actions, commands, CRUD events, routes and the audit log answer as on core", async () => {
  const classic = classicApp();
  const next = effectApp();
  for (const [method, path, user, body] of script) {
    const answers = await Promise.all(
      [classic, next].map(async ({ app, base }) => {
        const response = await json(
          app,
          method,
          `${base}${path}`,
          body,
          user ? { "x-user": user } : {},
        );
        const answer = await response.json().catch(() => undefined);
        return {
          status: response.status,
          body:
            response.status < 400
              ? answer
              : {
                  code:
                    answer?.code === "not-found" ? "NOT_FOUND" : answer?.code,
                },
        };
      }),
    );
    expect(
      answers[1],
      `${method} ${path} ${user} ${JSON.stringify(body)}`,
    ).toEqual(answers[0]!);
  }
  expect(next.outbox()).toEqual(classic.outbox());
  expect(next.outbox().map((row) => row.name)).toEqual([
    "order.create",
    "order.create",
    "order.create",
    "shop.shipped",
    "order.update",
    "order.delete",
  ]);
  expect(next.audit()).toEqual(classic.audit());
  const routes = (app: {
    definition: { routes: readonly { method: string; path: string }[] };
  }) =>
    app.definition.routes
      .map((route) => `${route.method} ${route.path}`)
      .sort();
  expect(routes(next.app)).toEqual(routes(classic.app as never));
});
