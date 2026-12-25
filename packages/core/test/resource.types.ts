// Compile-time checks of record actions and commands. `bun run typecheck` runs them.
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";
import * as Brick from "../src";

const orders = sqliteTable("typed_orders", {
  id: text("id").primaryKey(),
  status: text("status").notNull(),
});
const items = sqliteTable("typed_items", {
  id: integer("id").primaryKey(),
  orderId: text("order_id").notNull(),
  qty: integer("qty").notNull(),
});

class NotPaid extends Schema.TaggedError<NotPaid>()(
  "NotPaid",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

const service = Brick.Service("typed", {
  events: { shipped: Schema.Struct({ id: Schema.String }) },
});
const order = service.resource({
  name: "order",
  table: orders,
  children: { items: { table: items, parent: items.orderId } },
});

const archive = order.action({
  name: "archive",
  record: true,
  access: "public",
  input: Schema.Struct({ reason: Schema.String }),
  output: Schema.Struct({ ok: Schema.Boolean }),
  execute: ({ input, row }) => {
    const reason: string = input.reason;
    const id: string | number = input.id;
    const status: string = row.status;
    // @ts-expect-error The row has no such column.
    void row.nothing;
    void reason;
    void id;
    void status;
    return Effect.succeed({ ok: true });
  },
});
// The record's id joins the input.
void archive.run({ id: "o1", reason: "done" });
// @ts-expect-error The reason is required.
void archive.run({ id: "o1" });
// @ts-expect-error The id is required.
void archive.run({ reason: "done" });

const importCsv = order.action({
  name: "importCsv",
  input: Schema.Struct({ csv: Schema.String }),
  execute: ({ input, row }) => {
    const csv: string = input.csv;
    // A plain action has no row.
    const none: undefined = row;
    void csv;
    void none;
    return Effect.void;
  },
});
void importCsv.run({ csv: "a" });

const ship = order.command("ship", {
  input: Schema.Struct({ trackingId: Schema.String }),
  errors: [NotPaid],
  access: "public",
  load: { children: ["items"] },
  decide: (row, input) => {
    const quantity: number = row.items.reduce((sum, item) => sum + item.qty, 0);
    void quantity;
    return row.status !== "paid"
      ? new NotPaid({ message: "Only paid orders can ship" })
      : {
          set: { status: "shipped" },
          children: { items: { insert: [{ qty: 1 }] } },
          emit: { shipped: { id: row.id, trackingId: input.trackingId } },
        };
  },
});
void ship.run({ id: "o1", trackingId: "t" });
// @ts-expect-error The tracking id is required.
void ship.run({ id: "o1" });
ship.decide(
  { id: "o1", status: "paid", items: [] },
  { id: "o1", trackingId: "t" },
);

order.command("badEvent", {
  access: "public",
  decide: (row) => ({
    // @ts-expect-error The payload comes from the catalog.
    emit: { shipped: { id: 1 } },
    set: { status: row.status },
  }),
});

order.command("badLoad", {
  access: "public",
  // @ts-expect-error A command loads only the children the resource has.
  load: { children: ["nothing"] },
  decide: () => ({}),
});

// A variable: an object written in place would fail for any key that is not declared.
const crudAccess = {
  scope: () => Effect.succeed(undefined),
  guard: () => Effect.void,
};
order.command("guarded", {
  // @ts-expect-error `guard` goes beside `access`, not inside it, as the message says.
  access: crudAccess,
  decide: () => ({}),
});
order.command("guardedBeside", {
  access: "public",
  guard: () => Effect.void,
  decide: () => ({}),
});

const stored = Brick.Service("stored", {
  database: Brick.Database("stored", {
    tables: { orders },
    sqlite: ":memory:",
  }),
});
const refuse = () => Effect.fail(new Brick.Forbidden({ message: "No" }));
Brick.crud(stored, {
  name: "order",
  table: orders,
  access: {
    guard: refuse,
    // @ts-expect-error `rateLimit` goes beside `access`, not inside it.
    rateLimit: { per: "ip", max: 1, windowMs: 1 },
  },
  fields: { id: { read: true } },
});
Brick.crud(stored, {
  name: "order",
  table: orders,
  access: { guard: refuse },
  fields: {
    id: { read: true },
    // @ts-expect-error A field has no guard.
    status: { read: true, guard: refuse },
  },
});
Brick.crud(stored, {
  name: "order",
  table: orders,
  // @ts-expect-error `write` is no option of `access`: it would be ignored.
  access: { guard: refuse, write: refuse },
  fields: { id: { read: true } },
});
