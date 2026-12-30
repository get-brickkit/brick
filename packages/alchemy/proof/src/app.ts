// The app the proof runs: nothing of Cloudflare in it.
import * as Brick from "@brickkit/core";
import { files } from "@brickkit/files";
import { eq } from "drizzle-orm";
import { boolean, integer, pgTable, serial, text } from "drizzle-orm/pg-core";
import {
  Config,
  Context,
  Effect,
  Option,
  Redacted,
  Schema,
  Scope,
  Stream,
} from "effect";
import { schedule, scheduleTable } from "@brickkit/schedules";
import { webhook } from "@brickkit/webhooks";
import {
  Activity,
  durable,
  DurableClock,
  WorkflowEngine,
} from "@brickkit/workflows";
import { socket } from "@brickkit/sockets";

export class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string, id: string) => Effect.Effect<void> }
>()("proof/Mailer") {}

/** Delivers batches of a queue to this app at once. The queue of `alchemy dev` never does: it waits for each batch. */
export class Flood extends Context.Service<
  Flood,
  {
    readonly deliver: (queue: string, batches: number) => Effect.Effect<number>;
  }
>()("proof/Flood") {}

const orderTable = pgTable("shop_orders", {
  id: text().primaryKey(),
  email: text().notNull(),
  receipt: text(),
});
/** One row per run of a listener or a schedule, so the proof can count them. */
const runs = pgTable("shop_runs", {
  id: serial().primaryKey(),
  name: text().notNull(),
  key: text().notNull(),
  attempt: integer().notNull(),
  /** How many platform events ran a listener in the isolate at that moment. */
  events: integer().notNull().default(1),
});
const invoices = pgTable("ledger_invoices", {
  deliveryId: text("delivery_id").primaryKey(),
  orderId: text("order_id").notNull(),
  booked: boolean().notNull().default(false),
});

const receipts = files("receipts");
export const shopDb = Brick.Database("shop", {
  engine: "postgres",
  tables: {
    orders: orderTable,
    runs,
    outbox: Brick.outboxTable("postgres"),
    schedules: scheduleTable("postgres"),
  },
});
export const ledgerDb = Brick.Database("ledger", {
  engine: "postgres",
  tables: { invoices, outbox: Brick.outboxTable("postgres") },
});

const Order = Schema.Struct({ id: Schema.String, email: Schema.String });
const orders = Brick.Service("orders", {
  database: shopDb,
  uses: [Mailer, Flood, WorkflowEngine.WorkflowEngine, receipts],
  config: { stripeKey: Config.Redacted("STRIPE_KEY") },
  events: { placed: Order },
});
const billing = Brick.Service("billing", {
  database: ledgerDb,
  events: { invoiced: Schema.Struct({ orderId: Schema.String }) },
});

const noted = (name: string, key: string, attempt: number) => ({
  name,
  key,
  attempt,
});

/** The scope of each platform event that runs a listener now, with how many it runs. */
const live = new Map<Scope.Scope, number>();
const counted = <A, E, R>(run: (events: number) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.serviceOption(Scope.Scope), (found) => {
    const event = Option.getOrThrow(found);
    return Effect.acquireUseRelease(
      Effect.sync(() => live.set(event, (live.get(event) ?? 0) + 1).size),
      run,
      () =>
        Effect.sync(() => {
          const left = live.get(event)! - 1;
          if (left) live.set(event, left);
          else live.delete(event);
        }),
    );
  });

const place = (
  db: Context.Service.Shape<typeof shopDb.Database>,
  order: typeof Order.Type,
) =>
  Brick.runInTransaction(db, (tx) =>
    Effect.gen(function* () {
      yield* tx.insert(orderTable).values(order);
      yield* Brick.emitEvent(orders.events.placed, order);
      return order;
    }),
  );
const kick = (room: string): Effect.Effect<void> =>
  chat.kick(room, { reason: "asked" });
const chat = socket(orders, {
  name: "live",
  allowMissingOrigin: true,
  replay: { keep: 50, maxAgeMs: 60_000 },
  rooms: () => Effect.succeed(["room:all"]),
  join: () => Effect.succeed(true),
  input: { count: Schema.String, leave: Schema.String, order: Schema.String },
  output: { said: Schema.String, counted: Schema.Number },
  handlers: {
    // The database, the config and the services of the app, in the object of the connections.
    count: function* ({ socket, ctx }) {
      yield* (yield* Mailer).send("socket", "count");
      const rows = yield* ctx.db.select().from(orderTable);
      const known = Redacted.value(ctx.config.stripeKey) === "sk_proof";
      yield* socket.send("counted", known ? rows.length : -1);
    },
    leave: ({ input }) => kick(input),
    // An event recorded in the object of the connections reaches the queue too.
    order: ({ input, ctx }) =>
      place(ctx.db, { id: input, email: "socket@b.c" }).pipe(Effect.asVoid),
  },
});

orders.action({
  name: "place",
  input: Order,
  output: Order,
  execute: ({ input, ctx }) => place(ctx.db, input),
});
orders.action({
  name: "flood",
  input: Schema.Struct({ queue: Schema.String, batches: Schema.Number }),
  execute: function* ({ input }) {
    return yield* (yield* Flood).deliver(input.queue, input.batches);
  },
});
orders.action({
  name: "say",
  input: Schema.Struct({ text: Schema.String }),
  execute: function* ({ input }) {
    for (const part of input.text.split(" "))
      yield* chat.emit(["room:all", "room:kept"], "said", part);
  },
});
orders.action({
  name: "receipt",
  input: Schema.Struct({
    id: Schema.String,
    type: Schema.String,
    inline: Schema.Boolean,
    megabytes: Schema.Number,
  }),
  execute: function* ({ input }) {
    const files = receipts.in("acme", { ids: "key" });
    const stored = input.megabytes
      ? yield* files.putStream(
          Stream.range(1, input.megabytes).pipe(
            Stream.map((n) => new Uint8Array(1024 * 1024).fill(n)),
          ),
          { id: input.id, contentType: input.type, maxBytes: 40 * 1024 * 1024 },
        )
      : yield* files.put(new Blob(["paid"], { type: input.type }), {
          id: input.id,
        });
    const read = yield* files.get(input.id);
    return {
      ...stored,
      read: read?.size,
      last: read
        ? new Uint8Array(
            yield* Effect.promise(() => read.slice(-1).arrayBuffer()),
          )[0]
        : undefined,
      url: yield* files.url(input.id, {
        disposition: input.inline ? "inline" : "attachment",
        download: "receipt.txt",
      }),
      missing: (yield* files.get("nothing/here")) === undefined,
    };
  },
});
orders.action({
  name: "limited",
  method: "GET",
  rateLimit: { per: "ip", max: 3, windowMs: 5000 },
  execute: () => Effect.succeed("ok"),
});
webhook(orders, {
  name: "paid",
  verify: () => Effect.succeed(true),
  input: Schema.Struct({ id: Schema.String }),
  eventId: ({ input }) => Effect.succeed(input.id),
  execute: function* ({ input, ctx }) {
    yield* ctx.db.insert(runs).values(noted("webhook", input.id, 1));
  },
});

orders.listener({
  name: "send-receipt",
  on: orders.events.placed,
  claimTimeout: "4 seconds",
  run: ({ payload, attempt, ctx }) =>
    counted((events) =>
      Effect.gen(function* () {
        yield* ctx.db
          .insert(runs)
          .values({ ...noted("send-receipt", payload.id, attempt), events });
        if (payload.email.startsWith("flaky") && attempt === 1)
          return yield* Effect.die(new Error("mail server down"));
        // Long enough for the proof to end the process in the middle.
        yield* Effect.sleep(
          payload.email.startsWith("slow") && attempt === 1
            ? "60 seconds"
            : "100 millis",
        );
        yield* (yield* Mailer).send(payload.email, payload.id);
        yield* ctx.db
          .update(orderTable)
          .set({ receipt: `attempt ${attempt}` })
          .where(eq(orderTable.id, payload.id));
      }),
    ),
});
billing.listener({
  name: "invoice-order",
  on: orders.events.placed,
  run: function* ({ payload, deliveryId, ctx }) {
    yield* Brick.runInTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        yield* tx
          .insert(invoices)
          .values({ deliveryId, orderId: payload.id })
          .onConflictDoNothing();
        yield* Brick.emitEvent(billing.events.invoiced, {
          orderId: payload.id,
        });
      }),
    );
  },
});
billing.listener({
  name: "book-invoice",
  on: billing.events.invoiced,
  concurrency: 4,
  run: function* ({ payload, ctx }) {
    yield* ctx.db
      .update(invoices)
      .set({ booked: true })
      .where(eq(invoices.orderId, payload.orderId));
  },
});

/** Two steps with a sleep between them, each written once however often the run is resumed. */
const steps = (key: string, note: (step: string) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    yield* Activity.make({ name: "first", execute: note("first") });
    yield* DurableClock.sleep({ name: "pause", duration: "6 seconds" });
    yield* Activity.make({ name: "second", execute: note("second") });
  }).pipe(Effect.annotateLogs({ key }));
orders.listener({
  name: "onboard",
  on: orders.events.placed,
  run: durable(({ payload, ctx }) =>
    payload.email.startsWith("workflow")
      ? steps(payload.id, (step) =>
          ctx.db
            .insert(runs)
            .values(noted(`onboard-${step}`, payload.id, 1))
            .pipe(Effect.asVoid, Effect.orDie),
        )
      : Effect.void,
  ),
});
schedule(orders, {
  name: "yearly",
  cron: "@yearly",
  run: durable(({ slot, ctx }) =>
    steps(slot, (step) =>
      ctx.db
        .insert(runs)
        .values(noted(`yearly-${step}`, slot, 1))
        .pipe(Effect.asVoid, Effect.orDie),
    ),
  ),
});

schedule(orders, {
  name: "tick",
  every: "1m",
  run: function* ({ slot, attempt, ctx }) {
    yield* ctx.db.insert(runs).values(noted("tick", slot, attempt));
  },
});
schedule(orders, {
  name: "berlin",
  cron: "0 9 * * 1-5",
  timeZone: "Europe/Berlin",
  backoff: "2s",
  run: function* ({ slot, attempt, ctx }) {
    yield* ctx.db.insert(runs).values(noted("berlin", slot, attempt));
    if (attempt === 1) return yield* Effect.die(new Error("first try"));
  },
});

/** Only an endpoint reads it, so only the app can list it. */
const mailKey = Config.Redacted("MAIL_KEY");

export const app = Brick.App({
  services: [orders, billing],
  config: { mailKey },
  endpoints: [
    {
      method: "GET",
      path: "/mail-key",
      handler: () =>
        Effect.map(Effect.orDie(mailKey), (key) =>
          Redacted.value(key) === "mail_proof" ? "known" : "wrong",
        ),
    },
  ],
  requestLogging: false,
});
