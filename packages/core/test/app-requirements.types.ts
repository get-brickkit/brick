// Compile-time checks for `Brick.App({ actions })` and the typed `runPromise`: `bun run typecheck` fails when one regresses.
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer } from "effect";
import type { MissingFromLayer } from "../src/app-requirements";
import * as Brick from "../src";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const assert = <_T extends true>() => {};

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

const Authenticated = Brick.Middleware({
  provides: Actor,
  error: Brick.Unauthorized,
  resolve: () => Effect.succeed({ id: "u" }),
});

const notes = sqliteTable("notes", { body: text("body") });
const database = Brick.Database("orders", {
  tables: { notes },
  sqlite: ":memory:",
});

const orders = Brick.Service("orders", {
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
const outside = Brick.Service("outside").action({
  name: "outside",
  execute: () => Effect.flatMap(Mailer, (mailer) => mailer.send("x")),
});

// A layer that provides what the actions need passes. The middleware's Actor and the database need no layer.
Brick.App({
  services: [orders],
  actions: [ship, cancel, ping],
  layer: Layer.mergeAll(MailerLive, BillingLive),
});
Brick.App({ services: [orders], actions: [ping] });

// A service the layer lacks is a type error that names it.
Brick.App({
  services: [orders],
  actions: [ship, cancel],
  // @ts-expect-error Billing is not provided
  layer: MailerLive,
});
// Without a layer the app is a value, and cannot run by itself.
const unmet = Brick.App({ services: [orders], actions: [ship] });
// @ts-expect-error there is no layer, and ship needs Mailer
void unmet.start();
Brick.App({
  services: [orders],
  actions: [outside],
  // @ts-expect-error Billing is not what the action needs, and Mailer is missing
  layer: BillingLive,
});

// Nothing is checked without `actions`, or with a list that is not typed.
Brick.App({ services: [orders], layer: MailerLive });
Brick.App({ services: [orders] });
Brick.App({ services: [orders], actions: [] as Brick.AnyAction[] });

// The check reads each action's own requirements: `services` is not needed to excuse the middleware's Actor.
Brick.App({ actions: [ship], layer: MailerLive });
Brick.App({
  services: [orders] as Brick.AnyService[],
  actions: [ship],
  layer: MailerLive,
});

// A service the action's own service has no middleware for is not excused: Actor is missing, not provided.
const bare = Brick.Service("bare");
const leak = bare.action({
  name: "leak",
  execute: function* () {
    yield* Actor;
  },
});
Brick.App({
  services: [orders, bare],
  actions: [ship, leak],
  // @ts-expect-error nothing provides Actor to `leak`, though `orders`' middleware provides it to its own actions
  layer: MailerLive,
});
// @ts-expect-error the same without `services`
Brick.App({ actions: [leak], layer: MailerLive });
assert<
  Equal<MissingFromLayer<[typeof ship, typeof leak], typeof MailerLive>, Actor>
>();

// An action inside `runInTransaction` needs only what its body yields: nothing, not `unknown`.
const write = orders.action({
  name: "write",
  execute: function* ({ ctx }) {
    yield* Brick.runInTransaction(ctx.db, (tx) =>
      tx.insert(notes).values({ body: "x" }),
    );
  },
});
Brick.App({ services: [orders], actions: [write, ping] });
void Brick.App({ services: [orders], actions: [write] }).runPromise(
  Effect.flatMap(database.Database, (db) =>
    Brick.runInTransaction(db, (tx) => tx.insert(notes).values({ body: "y" })),
  ),
);

// One action whose requirements are `any` does not hide the missing services of the others.
declare const anything: Effect.Effect<void, never, any>;
const loose = orders.action({ name: "loose", execute: () => anything });
assert<
  Equal<
    MissingFromLayer<[typeof loose, typeof cancel], Layer.Layer<never>>,
    Billing
  >
>();
const unmetToo = Brick.App({ services: [orders], actions: [loose, cancel] });
// @ts-expect-error Billing is missing, whatever `loose` needs
unmetToo.listen(0);

// `runPromise` and `runFork` take what the layer, the databases and Brick provide.
const app = Brick.App({ services: [orders], layer: MailerLive });
void app.runPromise(Mailer.use((mailer) => mailer.send("a")));
void app.runPromise(database.Database);
// @ts-expect-error Billing is not in the app's layer
void app.runPromise(Billing.use((billing) => billing.charge));
// @ts-expect-error an app without a layer provides no Mailer
void Brick.App({ services: [orders] }).runFork(Mailer.use((m) => m.send("a")));

// Migrating in the app's layer: the database's own layer provides what `migrateDatabase` needs.
const migrated = Layer.effectDiscard(
  Brick.migrateDatabase(database, "./drizzle/orders"),
).pipe(Layer.provide(database.layer));
assert<Equal<Layer.Services<typeof migrated>, never>>();
Brick.App({ services: [orders], layer: migrated });
