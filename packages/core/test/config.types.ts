// Compile-time checks for `config` and the options that take a `Config`: `bun run typecheck` fails when one regresses.
import { pgTable, text } from "drizzle-orm/pg-core";
import { Config, Effect, type Redacted, Schema } from "effect";
import * as Brick from "../src";
import { s3 } from "../../files/src";
import type { Equal } from "./type-assert";
import { schedule } from "../../schedules/src";
import { hmacSignature, stripeSignature } from "../../webhooks/src";
import { redisBroker, socket } from "../../sockets/src";

const same = <A, B>(_equal: Equal<A, B>) => {};

const orders = pgTable("orders", { id: text("id").primaryKey() });
const database = Brick.Database("shop", {
  postgres: Config.Redacted("DATABASE_URL"),
  tables: { orders },
});
const shop = Brick.Service("shop", {
  database,
  config: { stripeKey: Config.Redacted("STRIPE_KEY"), port: Config.Port("P") },
  events: { placed: Schema.Struct({ id: Schema.String }) },
});
shop.action({
  name: "pay",
  guard: ({ ctx }) => {
    same<typeof ctx.config.stripeKey, Redacted.Redacted<string>>(true);
    return Effect.void;
  },
  execute: function* ({ ctx }) {
    same<typeof ctx.config.stripeKey, Redacted.Redacted<string>>(true);
    same<typeof ctx.config.port, number>(true);
    // @ts-expect-error it is not listed
    void ctx.config.other;
    // @ts-expect-error a value is read, not set
    ctx.config.port = 1;
    yield* ctx.db.select().from(orders);
  },
});
shop.listener({
  name: "hear",
  on: shop.events.placed,
  run: function* ({ payload, ctx }) {
    same<typeof ctx.config.port, number>(true);
    yield* ctx.db.insert(orders).values({ id: payload.id });
  },
});
schedule(shop, {
  name: "tick",
  every: "1m",
  run: ({ ctx }) => Effect.log(ctx.config.port),
});
socket(shop, {
  name: "live",
  input: {},
  output: {},
  guard: ({ ctx }) => Effect.log(ctx.config.port),
  handlers: {},
});

const plain = Brick.Service("plain");
plain.action({
  name: "none",
  // @ts-expect-error a service without `config` has no ctx.config
  execute: ({ ctx }) => Effect.log(ctx.config),
});
// @ts-expect-error a value is not a Config
Brick.Service("wrong", { config: { key: "sk_live" } });

Brick.App({ config: { stripeKey: Config.Redacted("STRIPE_KEY") } });
// @ts-expect-error a value is not a Config
Brick.App({ config: { key: "sk_live" } });

// ── the options that take one ──────────────────────────────────────────
Brick.Database("a", { sqlite: Config.String("FILE"), tables: {} });
// @ts-expect-error an address is text
Brick.Database("b", { postgres: Config.Port("PORT"), tables: {} });
Brick.redis({ url: Config.Redacted("REDIS_URL") });
redisBroker({ url: Config.String("REDIS_URL") });
s3({ bucket: "b", secretAccessKey: Config.Redacted("KEY") });
stripeSignature({
  secret: [Config.Redacted("NEW"), Config.String("OLD"), "plain"],
});
hmacSignature({
  header: "x",
  secret: () => Effect.succeed(Config.Redacted("TENANT")),
});

// ── a plugin ───────────────────────────────────────────────────────────
Brick.Plugin({
  name: "@acme/brick-pay",
  config: { key: Config.Redacted("PAY_KEY") },
  service: ({ config, routes }) => {
    routes.action({
      name: "pay",
      path: "/pay",
      method: "POST",
      // The value needs no declared error: the app checked it at start.
      execute: function* () {
        const key = yield* config.key;
        same<typeof key, Redacted.Redacted<string>>(true);
      },
    });
  },
});
