// Compile-time checks for what `layer` requires of its host: `bun run typecheck` fails when one regresses.
import type { PgClient } from "@effect/sql-pg/PgClient";
import { pgTable, text } from "drizzle-orm/pg-core";
import { type Cause, Context, Effect, Layer, Schema } from "effect";
import { HttpRouter } from "effect/http";
import * as Brick from "../src";
import type { ContextOf, RequirementOf } from "../src/plugin-types";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const assert = <_T extends true>() => {};
type Needs<L> = L extends Layer.Layer<any, any, infer R> ? R : never;

class Mailer extends Context.Service<
  Mailer,
  { send: (to: string) => Effect.Effect<void> }
>()("types/layer/Mailer") {}
class Sessions extends Context.Service<Sessions, { id: string }>()(
  "types/layer/Sessions",
) {}
class Billing extends Context.Service<Billing, { id: string }>()(
  "types/layer/Billing",
) {}
class Actor extends Context.Service<Actor, { id: string }>()(
  "types/layer/Actor",
) {}
const Authenticated = Brick.Middleware({
  provides: Actor,
  resolve: () => Sessions,
});
const MailerLive = Layer.succeed(Mailer)({ send: () => Effect.void });
const SessionsLive = Layer.succeed(Sessions)({ id: "u" });

const orders = pgTable("orders", { id: text("id").primaryKey() });
const shopDb = Brick.Database("shop", {
  engine: "postgres",
  tables: { orders },
});
const urlDb = Brick.Database("plain", {
  postgres: "postgres://x",
  tables: { orders },
});
declare const client: PgClient;

const plain = Brick.Service("plain", { database: urlDb });
const shop = Brick.Service("shop", {
  database: shopDb,
  uses: [Mailer],
  middleware: [Authenticated],
  events: { made: Schema.Struct({ id: Schema.String }) },
});
/** No `uses`, and a database that needs its client all the same. */
const bare = Brick.Service("bare", { database: shopDb });

// ── what each service adds ─────────────────────────────────────────────
const nothing = Brick.layer(Brick.App({ services: [plain] }));
assert<
  Equal<
    typeof nothing,
    Layer.Layer<Brick.RunningApp, Cause.UnknownError, HttpRouter.HttpRouter>
  >
>();
const all = Brick.layer(Brick.App({ services: [plain, shop] }));
assert<
  Equal<
    Needs<typeof all>,
    HttpRouter.HttpRouter | Mailer | Sessions | Brick.PostgresClient<"shop">
  >
>();
const hosted = Brick.layer(Brick.App({ services: [bare] }));
assert<
  Equal<
    Needs<typeof hosted>,
    HttpRouter.HttpRouter | Brick.PostgresClient<"shop">
  >
>();
// A list that is not typed asks for nothing it can name.
const untyped = Brick.layer(
  Brick.App({ services: [shop] as Brick.AnyService[] }),
);
assert<Equal<Needs<typeof untyped>, HttpRouter.HttpRouter>>();
// What the listed actions of a service without `uses` need, as in Brick.App().
const charge = plain.action({ name: "charge", execute: () => Billing });
const checked = Brick.layer(
  Brick.App({ services: [plain], actions: [charge] }),
);
assert<Equal<Needs<typeof checked>, HttpRouter.HttpRouter | Billing>>();

// ── a host that provides it all, and hosts that do not ─────────────────
const ClientLive = Layer.succeed(shopDb.Client)(client);
const start = <E>(
  app: Layer.Layer<Brick.RunningApp, E, HttpRouter.HttpRouter>,
) => app;
start(all.pipe(Layer.provide([MailerLive, SessionsLive, ClientLive])));
// @ts-expect-error nothing provides Mailer
start(all.pipe(Layer.provide([SessionsLive, ClientLive])));
// @ts-expect-error nothing provides what the middleware needs
start(all.pipe(Layer.provide([MailerLive, ClientLive])));
// @ts-expect-error nothing provides the client of `shop`
start(all.pipe(Layer.provide([MailerLive, SessionsLive])));
const otherDb = Brick.Database("other", {
  engine: "postgres",
  tables: { orders },
});
// @ts-expect-error the client of another database is not the client of `shop`
start(hosted.pipe(Layer.provide(Layer.succeed(otherDb.Client)(client))));

// ── an app that still needs something, and one that does not ───────────
const waiting = Brick.App({ services: [plain, shop] });
assert<
  Equal<
    typeof waiting,
    Brick.App<never, Mailer | Sessions | Brick.PostgresClient<"shop">>
  >
>();
// @ts-expect-error it needs Mailer, among others
void waiting.fetch("/");
// @ts-expect-error
void waiting.handle("/");
// @ts-expect-error
waiting.listen(0);
// @ts-expect-error
void waiting.serve({ port: 0 });
// @ts-expect-error
void waiting.start();
// @ts-expect-error an app that still needs a service is not one that runs
const runs: Brick.App = waiting;
void runs;
// What does not run it is there: the CLI reads the app through these.
void waiting.openApiDocument();
void waiting.definition.services;

const whole = Brick.App({ services: [plain], layer: MailerLive });
void whole.fetch("/");
assert<Equal<typeof whole, Brick.App<Mailer, never>>>();
assert<
  Equal<Needs<ReturnType<typeof Brick.layer<never>>>, HttpRouter.HttpRouter>
>();
const wholeLayer = Brick.layer(whole);
assert<Equal<Needs<typeof wholeLayer>, HttpRouter.HttpRouter>>();
// Its own layer may leave the client of a database to the host.
const mailed = Brick.App({
  services: [shop],
  layer: Layer.merge(MailerLive, SessionsLive),
});
const mailedLayer = Brick.layer(mailed);
assert<
  Equal<
    Needs<typeof mailedLayer>,
    HttpRouter.HttpRouter | Brick.PostgresClient<"shop">
  >
>();
Brick.App({
  services: [shop],
  layer: Layer.mergeAll(
    MailerLive,
    SessionsLive,
    Layer.succeed(shopDb.Client)(client),
  ),
}).listen(0);

// ── the running app ────────────────────────────────────────────────────
const program = Effect.gen(function* () {
  const brick = yield* Brick.RunningApp;
  yield* brick.run(Brick.emitEvent(shop.events.made, { id: "1" }));
  yield* brick.run(urlDb.Database);
  yield* brick.run(Mailer);
  return yield* brick.drain;
});
assert<Equal<Effect.Services<typeof program>, Brick.RunningApp | Mailer>>();

// ── a database without a URL ───────────────────────────────────────────
assert<Equal<Needs<typeof shopDb.layer>, Brick.PostgresClient<"shop">>>();
assert<Equal<typeof shopDb.name, "shop">>();
Brick.syncSchema(shopDb);
Brick.migrateDatabase(shopDb, "./drizzle");
// @ts-expect-error a database needs a name
Brick.Database({ engine: "postgres", tables: { orders } });
// @ts-expect-error only Postgres runs on a client of the host
Brick.Database("x", { engine: "sqlite", tables: { orders } });
// The CLI reads the app of a service whose database has no URL.
Brick.App({ services: [bare] });
// Its services take `crud` and plugins like any other.
Brick.crud(shop, {
  name: "order",
  table: orders,
  access: "public",
  fields: { id: { read: true, create: true } },
});
assert<Equal<ContextOf<typeof shop>["db"], ContextOf<typeof plain>["db"]>>();
assert<Equal<Extract<RequirementOf<typeof shop>, Sessions>, Sessions>>();
