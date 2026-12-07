// Compile-time checks for `brick({ actions })` and the typed `runPromise`: `bun run typecheck` fails when one regresses.
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer } from "effect";
import {
  brick,
  defineAction,
  defineDatabase,
  defineService,
  Unauthorized,
  middleware,
  type AnyAction,
  type AnyService,
} from "../src";

class Mailer extends Context.Service<
  Mailer,
  { send: (to: string) => Effect.Effect<void> }
>()("types/Mailer") {}
class Billing extends Context.Service<
  Billing,
  { charge: Effect.Effect<void> }
>()("types/Billing") {}
class Actor extends Context.Service<Actor, { id: string }>()("types/Actor") {}

const MailerLive = Layer.succeed(Mailer)({ send: () => Effect.void });
const BillingLive = Layer.succeed(Billing)({ charge: Effect.void });

const Authenticated = middleware({
  provides: Actor,
  error: Unauthorized,
  resolve: () => Effect.succeed({ id: "u" }),
});

const notes = sqliteTable("notes", { body: text("body") });
const database = defineDatabase({ tables: { notes }, sqlite: ":memory:" });

const orders = defineService("orders", {
  middleware: [Authenticated],
  database,
});
const ship = orders.action({
  name: "ship",
  execute: function* () {
    const actor = yield* Actor;
    yield* (yield* Mailer).send(actor.id);
    yield* database.Database;
  },
});
const cancel = orders.action({
  name: "cancel",
  execute: function* () {
    yield* (yield* Billing).charge;
  },
});
const ping = orders.action({
  name: "ping",
  public: true,
  execute: () => Effect.void,
});
const outside = defineAction({
  name: "outside",
  execute: () => Effect.flatMap(Mailer, (mailer) => mailer.send("x")),
});

// A layer that provides what the actions need passes. The middleware's Actor and the database need no layer.
brick({
  services: [orders],
  actions: [ship, cancel, ping],
  layer: Layer.mergeAll(MailerLive, BillingLive),
});
brick({ services: [orders], actions: [ping] });

// A service the layer lacks is a type error that names it.
brick({
  services: [orders],
  actions: [ship, cancel],
  // @ts-expect-error Billing is not provided
  layer: MailerLive,
});
// @ts-expect-error there is no layer, and ship needs Mailer
brick({ services: [orders], actions: [ship] });
brick({
  services: [orders],
  actions: [outside],
  // @ts-expect-error Billing is not what the action needs, and Mailer is missing
  layer: BillingLive,
});

// Nothing is checked without `actions`, or with a list that is not typed.
brick({ services: [orders], layer: MailerLive });
brick({ services: [orders] });
brick({ services: [orders], actions: [] as AnyAction[] });
brick({
  services: [orders] as AnyService[],
  actions: [ship, cancel],
  layer: MailerLive,
});

// `runPromise` and `runFork` take what the layer, the databases and Brick provide.
const app = brick({ services: [orders], layer: MailerLive });
void app.runPromise(Mailer.use((mailer) => mailer.send("a")));
void app.runPromise(database.Database);
// @ts-expect-error Billing is not in the app's layer
void app.runPromise(Billing.use((billing) => billing.charge));
// @ts-expect-error an app without a layer provides no Mailer
void brick({ services: [orders] }).runFork(Mailer.use((m) => m.send("a")));
