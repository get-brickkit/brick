// The code the home page shows. `setup` is checked and never shown. `bun run
// docs:check` typechecks it, so the page cannot drift from the API.
export interface LandingSnippet {
  setup?: string;
  code: string;
}

const imports = `import * as Brick from "@brickkit/core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Schema } from "effect";
`;

/** One action. The answers beside it in `landing-content.ts` come from a run of this code. */
export const actionSnippet: LandingSnippet = {
  setup: `${imports}
const shop = Brick.Service("shop");`,
  code: `shop.action({
  name: "quote",
  input: Schema.Struct({ quantity: Schema.Int }),
  output: Schema.Struct({ total: Schema.Int }),
  execute: ({ input }) =>
    Effect.succeed({ total: input.quantity * 12 }),
});`,
};

export const tableSnippet: LandingSnippet = {
  setup: `${imports}
const orders = sqliteTable("orders", {
  id: text("id").primaryKey(),
  item: text("item").notNull(),
  status: text("status").notNull().default("paid"),
  margin: integer("margin"),
});
const database = Brick.Database("shop", {
  sqlite: ":memory:",
  tables: { orders },
});
const shop = Brick.Service("shop", { database });`,
  code: `Brick.crud(shop, {
  name: "order",
  table: orders,
  access: "public",
  fields: {
    id: { read: true, create: true },
    item: { read: true, create: true },
    status: { read: true, update: true },
  },
});`,
};

export const workflowSnippet: LandingSnippet = {
  setup: `${imports}
import { WorkflowEngine } from "@brickkit/workflows";
class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string, text: string) => Effect.Effect<void> }
>()("shop/Mailer") {}
const send = (to: string, text: string) => Mailer.use((m) => m.send(to, text));
const shop = Brick.Service("shop", {
  database: Brick.Database("shop", {
    sqlite: ":memory:",
    tables: { outbox: Brick.outboxTable("sqlite") },
  }),
  uses: [Mailer, WorkflowEngine.WorkflowEngine],
  events: { shipped: Schema.Struct({ email: Schema.String }) },
});
const { shipped } = shop.events;`,
  code: `import { Activity, durable, DurableClock } from "@brickkit/workflows";

shop.listener({
  name: "follow-up",
  on: shipped,
  run: durable(function* ({ payload }) {
    yield* DurableClock.sleep({
      name: "wait",
      duration: "3 days",
    });
    yield* Activity.make({
      name: "ask",
      execute: send(payload.email, "How is it?"),
    });
  }),
});`,
};

export const snippets = [actionSnippet, tableSnippet, workflowSnippet];
