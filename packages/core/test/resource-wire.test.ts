import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Schema } from "effect";
import {
  auditTable,
  brick,
  crud,
  defineDatabase,
  defineListener,
  defineService,
  defineMiddleware,
  outboxTable,
} from "../src";
import { recorded } from "./recorded";
import { json } from "./crud-helpers";
import { track } from "./helpers";
import {
  crudFields,
  routesOf,
  script,
  selectAudit,
  selectOutbox,
  stepAnswer,
} from "./resource-wire-shared";

// An anonymous caller is a caller with no user, as core's `context` gave: it reaches the action.
class Actor extends Context.Service<Actor, { user: string | null }>()(
  "test/Actor",
) {}
const Caller = defineMiddleware({
  provides: Actor,
  resolve: ({ request }) =>
    Effect.succeed({ user: request.headers.get("x-user") }),
  identity: (actor) => (actor.user ? { id: actor.user } : null),
});

class NotPaid extends Schema.TaggedError<NotPaid>()(
  "NotPaid",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

// The same resource as core 0.16 answered it: CRUD, a record action and a command.
const DDL = [
  "create table orders (id integer primary key autoincrement, owner text not null, status text not null)",
  "create table brick_outbox (seq integer primary key autoincrement, id text not null unique, event_id text not null, listener text not null, name text not null, payload text not null, trace_id text, source text, occurred_at integer not null, status text not null, attempts integer not null default 0, last_error text, available_at integer not null, claimed_at integer, delivered_at integer)",
  "create table brick_audit (seq integer primary key autoincrement, id text not null unique, at integer not null, service text not null, action text not null, resource text, record_id text, actor_id text, actor_label text, tenant text, trace_id text, request_id text, meta text)",
];

function effectApp() {
  const file = join(mkdtempSync(join(tmpdir(), "wire-")), "db.sqlite");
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
    middleware: [Caller],
    events: { shipped: Schema.Struct({ id: Schema.Number }) },
  });
  crud(service, {
    name: "order",
    table: orders,
    access: { guard: () => Effect.void },
    fields: crudFields,
    routes: { count: { path: "/total" } },
  } as any);
  const order: any = service.getResource("order");
  const scope = {
    scope: function* () {
      const actor = yield* Actor;
      return eq(orders.owner, actor.user ?? "");
    },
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
    errors: [NotPaid],
    access: scope,
    decide: (row: any, _input: unknown) =>
      row.status !== "paid"
        ? new NotPaid({ message: "Only paid orders can ship" })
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
      read(selectOutbox).map((row) => ({
        ...row,
        payload: JSON.parse(row.payload),
      })),
    audit: () => read(selectAudit),
  };
}

test("record actions, commands, CRUD events, routes and the audit log answer as on core", async () => {
  const expected = await recorded<any>("resource/script");
  expect(expected.answers).toHaveLength(script.length);
  const next = effectApp();
  for (const [index, [method, path, user, body]] of script.entries()) {
    const answer = await stepAnswer(
      await json(
        next.app,
        method,
        `${next.base}${path}`,
        body,
        user ? { "x-user": user } : {},
      ),
    );
    expect(answer, `${method} ${path} ${user} ${JSON.stringify(body)}`).toEqual(
      expected.answers[index],
    );
  }
  expect(next.outbox()).toEqual(expected.outbox);
  expect(next.outbox().map((row) => row.name)).toEqual([
    "order.create",
    "order.create",
    "order.create",
    "shop.shipped",
    "order.update",
    "order.delete",
  ]);
  expect(next.audit()).toEqual(expected.audit);
  expect(routesOf(next.app)).toEqual(expected.routes);
});
