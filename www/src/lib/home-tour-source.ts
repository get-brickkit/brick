// The snippets of the home page tour, one per building block. `setup` is
// checked and never shown. `bun run docs:check` typechecks both, with the
// hero source in `hero-source.ts`. Keep them in step with the docs pages.
export interface TourStop {
  id: string;
  label: string;
  serves: string[];
  setup: string;
  code: string;
}

export const tourStops: TourStop[] = [
  {
    id: "action",
    label: "Action",
    serves: ["POST /api/users/get-user", "api.users.getUser()"],
    setup: `import { defineService, NotFound } from "@brickkit/core";
import { Schema } from "effect";

const users = new Map([["usr_42", { id: "usr_42", name: "Ada" }]]);
const usersService = defineService("users");`,
    code: `export const getUser = usersService.action({
  name: "getUser",
  input: Schema.Struct({ id: Schema.String }),
  execute: function* ({ input }) {
    const user = users.get(input.id);
    if (!user) return yield* new NotFound({ message: "User not found" });
    return user;
  },
});`,
  },
  {
    id: "resource",
    label: "Resource",
    serves: [
      "POST /api/orders/order/query",
      "GET PATCH DELETE /api/orders/order/:id",
    ],
    setup: `import { crud, defineDatabase, defineService } from "@brickkit/core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

const ordersTable = sqliteTable("orders", {
  id: text("id").primaryKey(),
  status: text("status").notNull(),
});
const orders = defineService("orders", {
  database: defineDatabase({ sqlite: ":memory:", tables: { ordersTable } }),
});`,
    code: `export const order = crud(orders, {
  name: "order",
  table: ordersTable,
  access: "public",
  fields: {
    id: { read: true, filter: ["eq", "in"] },
    status: { read: true, update: true, sort: true },
  },
});`,
  },
  {
    id: "command",
    label: "Command",
    serves: ["POST /api/orders/order/:id/ship", "api.orders.order.ship()"],
    setup: `import { defineDatabase, defineService } from "@brickkit/core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Schema } from "effect";

const ordersTable = sqliteTable("orders", {
  id: text("id").primaryKey(),
  status: text("status").notNull(),
});
const orders = defineService("orders", {
  database: defineDatabase({ sqlite: ":memory:", tables: { ordersTable } }),
  events: {
    shipped: Schema.Struct({ id: Schema.String, trackingId: Schema.String }),
  },
});
const order = orders.resource({ name: "order", table: ordersTable });`,
    code: `class NotPaid extends Schema.TaggedError<NotPaid>()(
  "NotPaid",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

export const ship = order.command("ship", {
  access: "public",
  input: Schema.Struct({ trackingId: Schema.String }),
  errors: [NotPaid],
  decide: (row, input) =>
    row.status !== "paid"
      ? new NotPaid({ message: "Only paid orders ship" })
      : {
          set: { status: "shipped" },
          emit: { shipped: { id: row.id, trackingId: input.trackingId } },
        },
});`,
  },
  {
    id: "event",
    label: "Event",
    serves: ["orders.shipped → send-tracking"],
    setup: `import { defineDatabase, defineListener, defineService } from "@brickkit/core";
import { Effect, Schema } from "effect";

const database = defineDatabase({ sqlite: ":memory:", tables: {} });
const mailer = {
  tracking: (id: string, trackingId: string) => Effect.void,
};`,
    code: `export const orders = defineService("orders", {
  database,
  events: {
    shipped: Schema.Struct({ id: Schema.String, trackingId: Schema.String }),
  },
});

export const sendTracking = defineListener({
  name: "send-tracking",
  on: orders.events.shipped,
  run: ({ payload }) => mailer.tracking(payload.id, payload.trackingId),
});`,
  },
  {
    id: "socket",
    label: "Socket",
    serves: ["GET /api/chat/live (upgrade)", "api.chat.live.connect()"],
    setup: `import { defineService, middleware, Unauthorized } from "@brickkit/core";
import { Context, Effect, Schema } from "effect";

class Actor extends Context.Service<Actor, { readonly id: string }>()(
  "app/Actor",
) {}
const Authenticated = middleware({
  provides: Actor,
  resolve: ({ request }) => {
    const id = request.headers.get("x-user");
    return id
      ? Effect.succeed({ id })
      : Effect.fail(new Unauthorized({ message: "Sign in" }));
  },
});`,
    code: `const chat = defineService("chat", { middleware: [Authenticated] });

export const live = chat.socket({
  name: "live",
  input: {
    say: Schema.Struct({
      text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
    }),
  },
  output: {
    message: Schema.Struct({ text: Schema.String }),
  },
  handlers: {
    say: ({ input, socket }) => socket.send("message", { text: input.text }),
  },
});`,
  },
  {
    id: "tool",
    label: "MCP",
    serves: ["tools/list", "tools/call search_docs"],
    setup: `import { defineService } from "@brickkit/core";
import { Effect, Schema } from "effect";

const docsService = defineService("docs");
declare function search(
  query: string,
  limit?: number,
): { id: string; title: string }[];`,
    code: `export const searchDocs = docsService.tool({
  name: "search_docs",
  description: "Search knowledge base documents by query string",
  input: Schema.Struct({
    query: Schema.String.annotate({ description: "Search terms or keywords" }),
    limit: Schema.optional(Schema.Number),
  }),
  output: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
  execute: ({ input }) => Effect.succeed(search(input.query, input.limit)),
});`,
  },
];
