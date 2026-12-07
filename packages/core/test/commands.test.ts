import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Schema } from "effect";
import {
  auditTable,
  brick,
  defineDatabase,
  defineListener,
  defineService,
  emitEvent,
  generateOpenApiSpec,
  defineMiddleware,
  outboxTable,
  toWireError,
  Unauthorized,
  type EventDelivery,
} from "../src";
import { postJson, track } from "./helpers";

class Actor extends Context.Service<Actor, { id: string }>()("test/Actor") {}
const Signed = defineMiddleware({
  provides: Actor,
  error: Unauthorized,
  resolve: ({ request }) => {
    const id = request.headers.get("x-user");
    return id
      ? Effect.succeed({ id })
      : Effect.fail(new Unauthorized({ message: "Sign in" }));
  },
  identity: (actor) => ({ id: actor.id }),
});

class NotPaid extends Schema.TaggedError<NotPaid>()(
  "NotPaid",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

const orders = sqliteTable("orders", {
  id: text("id").primaryKey(),
  owner: text("owner").notNull(),
  status: text("status").notNull(),
  total: integer("total").notNull().default(0),
});
const items = sqliteTable("order_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: text("order_id").notNull(),
  code: text("code").notNull(),
  qty: integer("qty").notNull(),
});
const outbox = outboxTable("sqlite");
const auditLog = auditTable("sqlite");

const DDL = [
  "create table orders (id text primary key, owner text not null, status text not null, total integer not null default 0)",
  "create table order_items (id integer primary key autoincrement, order_id text not null, code text not null, qty integer not null)",
  `create table brick_outbox (seq integer primary key autoincrement, id text not null unique, event_id text not null, listener text not null, name text not null, payload text not null, trace_id text, source text, occurred_at integer not null, status text not null, attempts integer not null default 0, last_error text, available_at integer not null, claimed_at integer, delivered_at integer)`,
  `create table brick_audit (seq integer primary key autoincrement, id text not null unique, at integer not null, service text not null, action text not null, resource text, record_id text, actor_id text, actor_label text, tenant text, trace_id text, request_id text, meta text)`,
  "insert into orders (id, owner, status) values ('o1', 'ada', 'paid'), ('o2', 'ada', 'placed'), ('o3', 'bob', 'paid')",
  "insert into order_items (order_id, code, qty) values ('o1', 'a', 1), ('o1', 'b', 2), ('o3', 'c', 3)",
];

const cleanups: (() => void)[] = [];
// The test's own SQLite handle and temp directory go after each test; the app is stopped by `track`.
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function fixture(extra?: (order: any) => void) {
  const dir = mkdtempSync(join(tmpdir(), "commands-"));
  const file = join(dir, "db.sqlite");
  const sqlite = new Database(file);
  cleanups.push(
    () => sqlite.close(),
    () => rmSync(dir, { recursive: true, force: true }),
  );
  for (const statement of DDL) sqlite.run(statement);
  const database = defineDatabase({
    tables: { orders, items, outbox, auditLog },
    sqlite: file,
  });
  const service = defineService("orders", {
    database,
    middleware: [Signed],
    events: {
      shipped: Schema.Struct({ id: Schema.String, trackingId: Schema.String }),
      itemAdded: Schema.Struct({ id: Schema.String, code: Schema.String }),
    },
  });
  const order: any = service.resource({
    name: "order",
    table: orders,
    children: { items: { table: items, parent: items.orderId } },
  });
  const access = {
    scope: function* () {
      const actor = yield* Actor;
      return eq(orders.owner, actor.id);
    },
  };
  const ship = order.command("ship", {
    input: Schema.Struct({ trackingId: Schema.String }),
    errors: [NotPaid],
    access,
    decide: (row: any, input: any) =>
      row.status !== "paid"
        ? new NotPaid({ message: "Only paid orders can ship" })
        : {
            set: { status: "shipped" },
            emit: { shipped: { id: row.id, trackingId: input.trackingId } },
          },
  });
  const editItems = order.command("editItems", {
    input: Schema.Struct({
      add: Schema.String,
      bump: Schema.optionalKey(Schema.Number),
      drop: Schema.optionalKey(Schema.Number),
    }),
    output: Schema.Struct({
      id: Schema.String,
      total: Schema.Number,
      items: Schema.Array(
        Schema.Struct({ code: Schema.String, qty: Schema.Number }),
      ),
    }),
    access,
    load: { children: ["items"] },
    decide: (row: any, input: any) => ({
      set: {
        total: row.items.reduce((sum: number, item: any) => sum + item.qty, 0),
      },
      children: {
        items: {
          insert: [{ code: input.add, qty: 5 }],
          update: input.bump === undefined ? [] : [{ id: input.bump, qty: 10 }],
          delete: input.drop === undefined ? [] : [input.drop],
        },
      },
      emit: { itemAdded: { id: row.id, code: input.add } },
    }),
  });
  extra?.(order);
  const seen: EventDelivery[] = [];
  const app = track(
    brick({
      services: [service],
      events: {
        listeners: [
          defineListener({
            name: "on-shipped",
            on: service.events.shipped,
            run: (delivery) => Effect.sync(() => void seen.push(delivery)),
          }),
          defineListener({
            name: "on-added",
            on: service.events.itemAdded,
            run: () => Effect.void,
          }),
        ],
        dispatch: { timer: false },
      },
      requestLogging: false,
      docs: false,
    }),
  );
  const call = (path: string, body: unknown, user = "ada") =>
    postJson(app, path, body, { "x-user": user });
  const q = (statement: string) => sqlite.query(statement).all() as any[];
  const status = (id: string) =>
    (q(`select status from orders where id = '${id}'`)[0] as any).status;
  return {
    sqlite,
    q,
    status,
    service,
    order,
    ship,
    editItems,
    app,
    call,
    seen,
  };
}

describe("commands", () => {
  it("decide runs alone, without a database", () => {
    const { ship } = fixture();
    const rejected = ship.decide(
      { id: "o2", owner: "ada", status: "placed", total: 0 },
      { id: "o2", trackingId: "t" },
    );
    expect(rejected).toBeInstanceOf(NotPaid);
    expect(toWireError(rejected as NotPaid)).toMatchObject({
      code: "NOT_PAID",
      status: 409,
    });
    expect(
      ship.decide(
        { id: "o1", owner: "ada", status: "paid", total: 0 },
        { id: "o1", trackingId: "t" },
      ),
    ).toEqual({
      set: { status: "shipped" },
      emit: { shipped: { id: "o1", trackingId: "t" } },
    });
  });

  it("mounts at /:id/<kebab name> and is registered as <resource>.<name>", () => {
    const { app, service } = fixture();
    expect(service.getAction("order.ship")).toBeDefined();
    const paths = app.definition.routes.map((r) => `${r.method} ${r.path}`);
    expect(paths).toContain("POST /api/orders/order/:id/ship");
    expect(paths).toContain("POST /api/orders/order/:id/edit-items");
  });

  it("writes the change and records the event in one transaction", async () => {
    const { q, status, call, app, seen } = fixture();
    const response = await call("/api/orders/order/o1/ship", {
      trackingId: "trk_1",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "o1" });
    expect(status("o1")).toBe("shipped");
    expect(
      q("select name, listener, payload, source from brick_outbox").map(
        (row) => ({ ...row, payload: JSON.parse(row.payload) }),
      ),
    ).toEqual([
      {
        name: "orders.shipped",
        listener: "on-shipped",
        payload: { id: "o1", trackingId: "trk_1" },
        source: "orders.order",
      },
    ]);
    await app.events!.drain();
    expect(seen.map((delivery) => delivery.payload)).toEqual([
      { id: "o1", trackingId: "trk_1" },
    ]);
  });

  it("a rejection writes nothing and records no event", async () => {
    const { q, status, call } = fixture();
    const response = await call("/api/orders/order/o2/ship", {
      trackingId: "t",
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "NOT_PAID" });
    expect(status("o2")).toBe("placed");
    expect(q("select * from brick_outbox")).toEqual([]);
  });

  it("rolls the write back when the event cannot be recorded", async () => {
    const { sqlite, status, call } = fixture();
    sqlite.run("drop table brick_outbox");
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await call("/api/orders/order/o1/ship", {
        trackingId: "t",
      });
      expect(response.status).toBe(500);
    } finally {
      log.mockRestore();
    }
    expect(status("o1")).toBe("paid");
  });

  it("answers with the row after a command changed its id", async () => {
    const { status, call } = fixture((order) =>
      order.command("rekey", {
        access: "public",
        output: Schema.Struct({ id: Schema.String, status: Schema.String }),
        decide: () => ({ set: { id: "o9" } }),
      }),
    );
    const response = await call("/api/orders/order/o1/rekey", {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "o9", status: "paid" });
    expect(status("o9")).toBe("paid");
  });

  it("refuses to load a child named like a column of the resource", () => {
    const boxes = sqliteTable("boxes", {
      id: text("id").primaryKey(),
      items: text("items").notNull(),
    });
    const box: any = defineService("boxes").resource({
      name: "box",
      table: boxes,
      children: { items: { table: items, parent: items.orderId } },
    });
    expect(() =>
      box.command("open", {
        access: "public",
        load: { children: ["items"] },
        decide: () => ({}),
      }),
    ).toThrow("also a column of 'box'");
  });

  it("loads the row through its access scope: a hidden row is 404", async () => {
    const { q, status, call } = fixture();
    const hidden = await call("/api/orders/order/o3/ship", { trackingId: "t" });
    expect(hidden.status).toBe(404);
    const missing = await call("/api/orders/order/nope/ship", {
      trackingId: "t",
    });
    expect(missing.status).toBe(404);
    expect(status("o3")).toBe("paid");
    expect(q("select * from brick_outbox")).toEqual([]);
  });

  it("loads child rows and applies inserts, updates and deletes to this parent only", async () => {
    const { q, call } = fixture();
    const [a, b] = q(
      "select id from order_items where order_id = 'o1' order by id",
    );
    const other = q("select id from order_items where order_id = 'o3'")[0];
    // Updating or deleting another order's item changes nothing.
    const response = await call("/api/orders/order/o1/edit-items", {
      add: "z",
      bump: a.id,
      drop: other.id,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: "o1",
      total: 3,
      items: [
        { code: "a", qty: 10 },
        { code: "b", qty: 2 },
        { code: "z", qty: 5 },
      ],
    });
    await call("/api/orders/order/o1/edit-items", { add: "y", drop: b.id });
    expect(
      q("select order_id, code from order_items order by id").map(
        (item) => `${item.order_id}:${item.code}`,
      ),
    ).toEqual(["o1:a", "o3:c", "o1:z", "o1:y"]);
  });

  it("records an audit row in its own transaction, with the command's name and the record's id", async () => {
    const { q, call } = fixture();
    await call("/api/orders/order/o1/ship", { trackingId: "t" });
    await call("/api/orders/order/o1/ship", { trackingId: "t" });
    expect(
      q("select action, resource, record_id, actor_id from brick_audit"),
    ).toEqual([
      {
        action: "order.ship",
        resource: "order",
        record_id: "o1",
        actor_id: "ada",
      },
    ]);
  });

  it("leaves a command with audit: false out of the log", async () => {
    const { q, call } = fixture((order) =>
      order.command("quiet", {
        access: "public",
        audit: false,
        decide: () => ({ set: { status: "quiet" } }),
      }),
    );
    expect((await call("/api/orders/order/o1/quiet", {})).status).toBe(200);
    expect(q("select * from brick_audit")).toEqual([]);
  });
});

describe("event catalog", () => {
  it("names events <service>.<event>, and OpenAPI and the architecture list the routes", async () => {
    const { service, app } = fixture();
    expect(service.events.shipped.name).toBe("orders.shipped");
    expect(
      Object.keys(generateOpenApiSpec({ services: [service] }).paths),
    ).toContain("/api/orders/order/{id}/ship");
    const architecture = await (
      await app.handle(new Request("http://localhost/_brick/services"))
    ).json();
    expect(architecture.services[0].events.map((e: any) => e.name)).toEqual([
      "orders.shipped",
      "orders.itemAdded",
    ]);
  });

  it("emitEvent refuses to emit when the app has no events", async () => {
    const { service } = fixture();
    const run = (name: any, payload: unknown) =>
      Effect.runPromise(emitEvent(name, payload));
    // Nothing runs the events layer here, so the app has no events: say so.
    await expect(
      run(service.events.shipped, { id: "o1", trackingId: "x" }),
    ).rejects.toThrow("the app has no events");
  });

  it("a command that emits an undeclared event or a bad payload writes nothing", async () => {
    const { q, status, call } = fixture((order) => {
      order.command("cancel", {
        access: "public",
        decide: () => ({ set: { status: "x" }, emit: { cancelled: {} } }),
      });
      order.command("shipBadly", {
        access: "public",
        decide: (row: any) => ({
          set: { status: "x" },
          emit: { shipped: { id: row.id } },
        }),
      });
    });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const path of ["cancel", "ship-badly"])
        expect((await call(`/api/orders/order/o1/${path}`, {})).status).toBe(
          500,
        );
    } finally {
      log.mockRestore();
    }
    expect(status("o1")).toBe("paid");
    expect(q("select * from brick_outbox")).toEqual([]);
  });

  it("rejects catalog names that are not plain identifiers", () => {
    expect(() =>
      defineService("bad", { events: { "a.b": Schema.Struct({}) } }),
    ).toThrow(/plain name/);
  });
});

describe("a command's declaration", () => {
  it("needs decide, refuses the audit table, and names children it has", () => {
    const { order } = fixture();
    expect(() => order.command("noDecide", { access: "public" })).toThrow(
      "needs a decide function",
    );
    expect(() =>
      order.command("loadsNothing", {
        access: "public",
        load: { children: ["nope"] },
        decide: () => ({}),
      }),
    ).toThrow("has no child table 'nope'");
    const service = defineService("audited", {
      database: defineDatabase({ tables: { auditLog }, sqlite: ":memory:" }),
      middleware: [Signed],
    });
    const log: any = service.resource({
      name: "log",
      table: auditLog,
      id: auditLog.seq,
    });
    expect(() =>
      log.command("rewrite", { access: "public", decide: () => ({}) }),
    ).toThrow("The audit log takes no commands");
  });
});
