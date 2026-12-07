// The code the home page shows. `setup` is checked and never shown. `bun run
// docs:check` typechecks every snippet, so the page cannot drift from the API.
// Results shown beside the code come from running these same snippets: see
// `landing-content.tsx`.
export interface LandingSnippet {
  /** The file name shown on the window's title bar. */
  file: string;
  setup?: string;
  code: string;
}

/** The first screen: one complete app. */
export const heroSnippet: LandingSnippet = {
  file: "src/app.ts",
  code: `import { brick, defineService } from "@brickkit/core";
import { Schema } from "effect";

class OutOfStock extends Schema.TaggedError<OutOfStock>()(
  "OutOfStock",
  { message: Schema.String, sku: Schema.String },
  { httpApiStatus: 409 },
) {}

const stock = new Map([["mug", 3]]);
const shop = defineService("shop");

shop.action({
  name: "reserve",
  input: Schema.Struct({ sku: Schema.String, quantity: Schema.Int }),
  output: Schema.Struct({ reserved: Schema.Int }),
  errors: [OutOfStock],
  execute: function* ({ input }) {
    if ((stock.get(input.sku) ?? 0) < input.quantity)
      return yield* new OutOfStock({ message: "Sold out", sku: input.sku });
    return { reserved: input.quantity };
  },
});

export default brick({ services: [shop], telemetry: true });`,
};

// The orders table and the service that owns it, hidden where a section is
// about something else.
const ordersSetup = `import {
  Activity,
  brick,
  defineDatabase,
  defineListener,
  defineSchedule,
  defineService,
  DurableClock,
  emitEvent,
  outboxTable,
  runInTransaction,
  scheduleTable,
  syncSchema,
  workflowEngine,
} from "@brickkit/core";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer, Schema } from "effect";

export const orders = sqliteTable("orders", {
  id: text("id").primaryKey(),
  item: text("item").notNull(),
  total: integer("total").notNull(),
  status: text("status").notNull().default("paid"),
});

export class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string, text: string) => Effect.Effect<void> }
>()("shop/Mailer") {}`;

const shippedSetup = `${ordersSetup}

export const database = defineDatabase({
  sqlite: "./shop.db",
  tables: {
    orders,
    outbox: outboxTable("sqlite"),
    schedules: scheduleTable("sqlite"),
  },
});
export const shop = defineService("shop", {
  database,
  events: {
    shipped: Schema.Struct({ id: Schema.String, email: Schema.String }),
  },
});

export const ship = shop.action({
  name: "ship",
  input: Schema.Struct({ id: Schema.String, email: Schema.String }),
  execute: ({ input, ctx }) =>
    runInTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        yield* tx
          .update(orders)
          .set({ status: "shipped" })
          .where(eq(orders.id, input.id));
        yield* emitEvent(shop.events.shipped, input);
      }),
    ),
});

export const sendReceipt = defineListener({
  name: "send-receipt",
  on: shop.events.shipped,
  run: function* ({ payload }) {
    const mailer = yield* Mailer;
    yield* mailer.send(payload.email, \`Order \${payload.id} has shipped.\`);
  },
});`;

export const quoteSnippet: LandingSnippet = {
  file: "src/shop.ts",
  setup: `import { defineService, NotFound } from "@brickkit/core";
import { Schema } from "effect";

export const shop = defineService("shop");`,
  code: `const prices = new Map([["mug", 1200], ["poster", 800]]);

export const quote = shop.action({
  name: "quote",
  input: Schema.Struct({
    sku: Schema.String,
    quantity: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  }),
  output: Schema.Struct({ total: Schema.Int }),
  execute: function* ({ input }) {
    const price = prices.get(input.sku);
    if (price === undefined)
      return yield* new NotFound({ message: "No such item" });
    return { total: price * input.quantity };
  },
});`,
};

/** The generated contract's types, as \`brick gen client\` writes them. */
const contractSetup = `import {
  createBrickClient,
  type BrickClientAction,
  type InferActionFailure,
} from "@brickkit/core/client";

type AppContract = {
  shop: {
    quote: BrickClientAction<
      { sku: string; quantity: number },
      { total: number },
      {}
    >;
    ship: BrickClientAction<
      { id: string },
      { status: string },
      { ALREADY_SHIPPED: { message: string; status: 409 } }
    >;
  };
};
declare const contract: AppContract;
const api = createBrickClient({ baseUrl: "http://localhost:4000", contract });`;

export const quoteClientSnippet: LandingSnippet = {
  file: "web/quote.ts",
  setup: contractSetup,
  code: `const { total } = await api.shop.quote({ sku: "mug", quantity: 2 });
//      ^? number`,
};

export const crudSnippet: LandingSnippet = {
  file: "src/orders.ts",
  setup: `import { crud, defineDatabase, defineService } from "@brickkit/core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";`,
  code: `export const orders = sqliteTable("orders", {
  id: text("id").primaryKey(),
  item: text("item").notNull(),
  total: integer("total").notNull(),
  status: text("status").notNull().default("paid"),
});

const database = defineDatabase({ sqlite: "./shop.db", tables: { orders } });
export const shop = defineService("shop", { database });

export const order = crud(shop, {
  name: "order",
  table: orders,
  access: "public",
  fields: {
    id: { read: true, create: true, filter: ["eq", "in"] },
    item: { read: true, create: true, filter: ["contains"] },
    total: { read: true, create: true, sort: true },
    status: { read: true, update: true, filter: ["eq"] },
  },
});`,
};

export const errorSnippet: LandingSnippet = {
  file: "src/ship.ts",
  setup: `import { defineDatabase, defineService, NotFound } from "@brickkit/core";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Schema } from "effect";

export const orders = sqliteTable("orders", {
  id: text("id").primaryKey(),
  item: text("item").notNull(),
  total: integer("total").notNull(),
  status: text("status").notNull().default("paid"),
});
const database = defineDatabase({ sqlite: "./shop.db", tables: { orders } });
export const shop = defineService("shop", { database });`,
  code: `class AlreadyShipped extends Schema.TaggedError<AlreadyShipped>()(
  "AlreadyShipped",
  { message: Schema.String, orderId: Schema.String },
  { httpApiStatus: 409 },
) {}

export const ship = shop.action({
  name: "ship",
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ status: Schema.String }),
  errors: [AlreadyShipped],
  execute: function* ({ input, ctx }) {
    const [order] = yield* ctx.db
      .select()
      .from(orders)
      .where(eq(orders.id, input.id));
    if (!order) return yield* new NotFound({ message: "No such order" });
    if (order.status === "shipped")
      return yield* new AlreadyShipped({
        message: "Already shipped",
        orderId: order.id,
      });
    yield* ctx.db
      .update(orders)
      .set({ status: "shipped" })
      .where(eq(orders.id, input.id));
    return { status: "shipped" };
  },
});`,
};

export const errorClientSnippet: LandingSnippet = {
  file: "web/ship.ts",
  setup: contractSetup,
  code: `try {
  await api.shop.ship({ id: "ord_1" });
} catch (error) {
  if (error instanceof Error && error.name === "ActionExecutionError") {
    const failure = error as InferActionFailure<AppContract["shop"]["ship"]>;
    // "ALREADY_SHIPPED" | "NOT_FOUND" | "UNAUTHORIZED" | ...
    if (failure.code === "ALREADY_SHIPPED") console.log(failure.message);
  }
}`,
};

export const outboxSnippet: LandingSnippet = {
  file: "src/ship.ts",
  setup: `${ordersSetup}
`,
  code: `const database = defineDatabase({
  sqlite: "./shop.db",
  tables: { orders, outbox: outboxTable("sqlite") },
});

export const shop = defineService("shop", {
  database,
  events: {
    shipped: Schema.Struct({ id: Schema.String, email: Schema.String }),
  },
});

export const ship = shop.action({
  name: "ship",
  input: Schema.Struct({ id: Schema.String, email: Schema.String }),
  execute: ({ input, ctx }) =>
    runInTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        yield* tx
          .update(orders)
          .set({ status: "shipped" })
          .where(eq(orders.id, input.id));
        yield* emitEvent(shop.events.shipped, input);
      }),
    ),
});

export const sendReceipt = defineListener({
  name: "send-receipt",
  on: shop.events.shipped,
  run: function* ({ payload }) {
    const mailer = yield* Mailer;
    yield* mailer.send(payload.email, \`Order \${payload.id} has shipped.\`);
  },
});`,
};

export const workflowSnippet: LandingSnippet = {
  file: "src/follow-up.ts",
  setup: `${shippedSetup}

const MailerLive = Layer.succeed(Mailer)({ send: () => Effect.void });`,
  code: `export const followUp = defineListener({
  name: "follow-up",
  on: shop.events.shipped,
  workflow: true,
  run: function* ({ payload }) {
    yield* Activity.make({
      name: "thanks",
      execute: Mailer.use((m) => m.send(payload.email, "Thank you")),
    });
    yield* DurableClock.sleep({
      name: "wait-3-days",
      duration: "3 days",
    });
    yield* Activity.make({
      name: "review",
      execute: Mailer.use((m) => m.send(payload.email, "How is it?")),
    });
  },
});

export const cancelUnpaid = defineSchedule({
  name: "cancel-unpaid",
  cron: "0 3 * * *",
  timeZone: "Europe/Berlin",
  run: function* () {
    const db = yield* database.Database;
    yield* db
      .update(orders)
      .set({ status: "cancelled" })
      .where(eq(orders.status, "unpaid"));
  },
});

export default brick({
  services: [shop],
  layer: Layer.mergeAll(MailerLive, workflowEngine(database)),
  events: { listeners: [sendReceipt, followUp], schedules: [cancelUnpaid] },
  telemetry: true,
});`,
};

export const socketSnippet: LandingSnippet = {
  file: "src/live.ts",
  setup: `import {
  defineDatabase,
  defineService,
  runInTransaction,
} from "@brickkit/core";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";

export const orders = sqliteTable("orders", {
  id: text("id").primaryKey(),
  item: text("item").notNull(),
  total: integer("total").notNull(),
  status: text("status").notNull().default("paid"),
});
const database = defineDatabase({ sqlite: "./shop.db", tables: { orders } });
export const shop = defineService("shop", { database });`,
  code: `export const live = shop.socket({
  name: "live",
  input: {},
  output: {
    status: Schema.Struct({ id: Schema.String, status: Schema.String }),
  },
  join: ({ room }) => Effect.succeed(room.startsWith("order:")),
  handlers: {},
});

export const ship = shop.action({
  name: "ship",
  input: Schema.Struct({ id: Schema.String }),
  execute: ({ input, ctx }) =>
    runInTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        yield* tx
          .update(orders)
          .set({ status: "shipped" })
          .where(eq(orders.id, input.id));
        yield* live.emit(
          \`order:\${input.id}\`,
          "status",
          { id: input.id, status: "shipped" },
          { after: tx },
        );
      }),
    ),
});`,
};

export const socketClientSnippet: LandingSnippet = {
  file: "web/live.ts",
  setup: `import {
  createBrickClient,
  type BrickClientSocket,
} from "@brickkit/core/client";

type AppContract = {
  shop: {
    live: BrickClientSocket<{}, { status: { id: string; status: string } }, {}>;
  };
};
declare const contract: AppContract;
const api = createBrickClient({ baseUrl: "http://localhost:4000", contract });`,
  code: `const live = api.shop.live.connect();

live.on("status", (order) => console.log(order.id, order.status));

await live.ready;
await live.join("order:ord_1");`,
};

export const testSnippet: LandingSnippet = {
  file: "test/ship.test.ts",
  // The test runs on an in-memory database.
  setup: shippedSetup.replace('"./shop.db"', '":memory:"'),
  code: `import { expect, test } from "bun:test";
import { TestApp } from "@brickkit/core/testing";
import { TestClock } from "effect/testing";

const sent: string[] = [];
let attempts = 0;
const FlakyMailer = Layer.succeed(Mailer)({
  send: (_to, text) =>
    ++attempts === 1
      ? Effect.die(new Error("SMTP timeout"))
      : Effect.sync(() => void sent.push(text)),
});

const migrated = Layer.effectDiscard(syncSchema(database)).pipe(
  Layer.provide(database.layer),
);

test("a failed receipt is sent again after one second", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { app } = yield* TestApp;
      yield* ship.run({ id: "o1", email: "ada@example.com" });

      yield* Effect.promise(() => app.events!.drain());
      expect(sent).toEqual([]);

      yield* TestClock.adjust("1 second");
      yield* Effect.promise(() => app.events!.drain());
      expect(sent).toEqual(["Order o1 has shipped."]);
    }).pipe(
      Effect.provide(
        TestApp.layer({
          services: [shop],
          layer: Layer.mergeAll(migrated, FlakyMailer),
          events: { listeners: [sendReceipt], dispatch: { timer: false } },
        }),
      ),
    ),
  ));`,
};

export const snippets = [
  heroSnippet,
  quoteSnippet,
  quoteClientSnippet,
  crudSnippet,
  errorSnippet,
  errorClientSnippet,
  outboxSnippet,
  workflowSnippet,
  socketSnippet,
  socketClientSnippet,
  testSnippet,
];
