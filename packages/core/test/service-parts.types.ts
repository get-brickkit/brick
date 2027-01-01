// Compile-time checks for a service's `uses`, `listener` and `schedule`: `bun run typecheck` fails when one regresses.
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer, Schema } from "effect";
import * as Brick from "../src";
import { assert, type Equal } from "./type-assert";

class Mailer extends Context.Service<
  Mailer,
  { send: (to: string) => Effect.Effect<void> }
>()("types/Mailer") {}
class Billing extends Context.Service<
  Billing,
  { charge: Effect.Effect<void> }
>()("types/Billing") {}
class Sessions extends Context.Service<Sessions, { id: string }>()(
  "types/Sessions",
) {}
class Actor extends Context.Service<Actor, { id: string }>()("types/Actor") {}

const MailerLive = Layer.succeed(Mailer)({ send: () => Effect.void });
const BillingLive = Layer.succeed(Billing)({ charge: Effect.void });
const SessionsLive = Layer.succeed(Sessions)({ id: "u" });
const Authenticated = Brick.Middleware({
  provides: Actor,
  resolve: function* () {
    return { id: (yield* Sessions).id };
  },
});

const notes = sqliteTable("notes", { body: text("body").notNull() });
const database = Brick.Database("listed", {
  tables: { notes },
  sqlite: ":memory:",
});
type Db = Context.Service.Shape<typeof database.Database>;

const orders = Brick.Service("orders", {
  events: {
    shipped: Schema.Struct({ id: Schema.String }),
    refunded: Schema.Struct({ amount: Schema.Number }),
  },
});

const listed = Brick.Service("listed", {
  database,
  middleware: [Authenticated],
  uses: [Mailer, Billing],
});
const mailing = Brick.Service("mailing", { database, uses: [Mailer] });
const plain = Brick.Service("plain");
const none = Brick.Service("none", { uses: [] });

// ── payload and ctx ────────────────────────────────────────────────────
const added = mailing.listener({
  name: "add",
  on: orders.events.shipped,
  run: function* ({ payload, ctx, attempt }) {
    assert<Equal<typeof payload, { readonly id: string }>>();
    assert<Equal<typeof ctx.db, Db>>();
    assert<Equal<typeof attempt, number>>();
    yield* Brick.runInTransaction(ctx.db, (tx) =>
      tx.insert(notes).values({ body: payload.id }),
    );
    yield* Brick.emitEvent(orders.events.refunded, { amount: 1 });
  },
});
assert<Equal<typeof added, Brick.EventListener<{ readonly id: string }>>>();
mailing.listener({
  name: "either",
  on: [orders.events.shipped, orders.events.refunded],
  run: ({ payload }) => {
    assert<
      Equal<
        typeof payload,
        { readonly id: string } | { readonly amount: number }
      >
    >();
    return Effect.void;
  },
});
mailing.listener({
  name: "pattern",
  on: ["orders.*", orders.events.shipped],
  run: ({ payload }) => {
    assert<Equal<typeof payload, unknown>>();
    return Effect.void;
  },
});
mailing.schedule({
  name: "nightly",
  cron: "0 3 * * *",
  run: ({ ctx, slot, attempt }) => {
    assert<Equal<typeof ctx.db, Db>>();
    assert<Equal<typeof attempt, number>>();
    return Effect.asVoid(ctx.db.insert(notes).values({ body: slot }));
  },
});
plain.listener({
  name: "no-db",
  on: orders.events.shipped,
  // @ts-expect-error the service has no database, so ctx has no db
  run: ({ ctx }) => Effect.log(ctx.db),
});
mailing.schedule({
  name: "no-request",
  every: "1h",
  // @ts-expect-error ctx is not a request's
  run: ({ ctx }) => Effect.log(ctx.traceId),
});

// ── the config's own rules still hold ──────────────────────────────────
mailing.listener({
  name: "typed-retry",
  on: orders.events.shipped,
  concurrency: 2,
  rateLimit: { max: 5, windowMs: 2_000 },
  retry: (error) => (error._tag === "UnknownFailure" ? "dead" : "retry"),
  run: () => Effect.void,
});
// @ts-expect-error a schedule has cron or every, not both
mailing.schedule({
  name: "both",
  cron: "* * * * *",
  every: "1h",
  run: () => Effect.void,
});

// ── what `uses` lists ──────────────────────────────────────────────────
mailing.listener({
  name: "effect",
  on: orders.events.shipped,
  run: ({ payload }) => Mailer.use((mailer) => mailer.send(payload.id)),
});
mailing.listener({
  name: "generator",
  on: orders.events.shipped,
  run: function* ({ payload }) {
    yield* (yield* Mailer).send(payload.id);
  },
});
mailing.schedule({
  name: "generator",
  every: "1h",
  run: function* ({ slot }) {
    yield* (yield* Mailer).send(slot);
  },
});
mailing.schedule({
  name: "effect",
  every: "1h",
  run: () => Mailer.use((mailer) => mailer.send("a")),
});

// ── what it does not ───────────────────────────────────────────────────
mailing.listener({
  name: "generator",
  on: orders.events.shipped,
  // @ts-expect-error Billing is not in `uses`
  run: function* () {
    yield* (yield* Billing).charge;
  },
});
mailing.listener({
  name: "effect",
  on: orders.events.shipped,
  // @ts-expect-error Billing is not in `uses`
  run: () => Billing.use((billing) => billing.charge),
});
mailing.schedule({
  name: "generator",
  every: "1h",
  // @ts-expect-error Billing is not in `uses`
  run: function* () {
    yield* (yield* Billing).charge;
  },
});
mailing.schedule({
  name: "effect",
  every: "1h",
  // @ts-expect-error Billing is not in `uses`
  run: () => Billing.use((billing) => billing.charge),
});
// Without `uses`, a listener and a schedule may need nothing.
plain.listener({
  name: "no-uses",
  on: orders.events.shipped,
  // @ts-expect-error the service has no `uses`
  run: () => Mailer.use((mailer) => mailer.send("a")),
});
plain.schedule({
  name: "no-uses",
  every: "1h",
  // @ts-expect-error the service has no `uses`
  run: function* () {
    yield* Mailer;
  },
});
// The middleware does not run for a listener.
listed.listener({
  name: "actor",
  on: orders.events.shipped,
  // @ts-expect-error nothing provides Actor
  run: function* () {
    yield* Actor;
  },
});
// Needs that are not known are not checked.
declare const anything: Effect.Effect<void, never, any>;
plain.listener({ name: "any", on: "x", run: () => anything });

// ── workflows ──────────────────────────────────────────────────────────
const step = Brick.Activity.make({ name: "step", execute: Effect.void });
const durable = Brick.Service("durable", {
  uses: [Brick.WorkflowEngine.WorkflowEngine],
});
durable.listener({
  name: "workflow",
  on: orders.events.shipped,
  workflow: true,
  run: function* ({ payload, ctx }) {
    assert<Equal<typeof payload, { readonly id: string }>>();
    assert<Equal<typeof ctx, {}>>();
    yield* step;
  },
});
durable.listener({
  name: "workflow-attempt",
  on: orders.events.shipped,
  workflow: true,
  // @ts-expect-error a workflow's run has no attempt
  run: ({ attempt }) => Effect.log(attempt),
});
// @ts-expect-error a workflow listener takes no concurrency
durable.listener({
  name: "workflow-concurrency",
  on: orders.events.shipped,
  workflow: true,
  concurrency: 2,
  run: () => Effect.void,
});
// @ts-expect-error a workflow listener takes no rateLimit
durable.listener({
  name: "workflow-rate-limit",
  on: orders.events.shipped,
  workflow: true,
  rateLimit: { max: 1, windowMs: 1000 },
  run: () => Effect.void,
});
mailing.listener({
  name: "rate-limit-per",
  on: orders.events.shipped,
  // @ts-expect-error every delivery of a listener counts together
  rateLimit: { max: 1, windowMs: 1000, per: "ip" },
  run: () => Effect.void,
});
durable.schedule({
  name: "workflow",
  every: "1h",
  workflow: true,
  run: () => Effect.asVoid(step),
});
// @ts-expect-error only the run of a `workflow: true` schedule has a WorkflowInstance
durable.schedule({
  name: "not-a-workflow",
  every: "1h",
  run: () => Effect.asVoid(step),
});

// ── actions and webhooks ───────────────────────────────────────────────
listed.action({
  name: "ok",
  guard: () => Effect.asVoid(Billing),
  execute: function* ({ ctx }) {
    const actor = yield* Actor;
    yield* (yield* Mailer).send(actor.id);
    yield* ctx.db.insert(notes).values({ body: actor.id });
    yield* database.Database;
  },
});
mailing.action({
  name: "effect",
  execute: () => Mailer.use((mailer) => mailer.send("a")),
});
mailing.action({
  name: "missing-generator",
  // @ts-expect-error Billing is not in `uses`
  execute: function* () {
    yield* (yield* Billing).charge;
  },
});
mailing.action({
  name: "missing-effect",
  // @ts-expect-error Billing is not in `uses`
  execute: () => Billing.use((billing) => billing.charge),
});
mailing.action({
  name: "missing-guard",
  guard: () => Billing.use((billing) => billing.charge),
  // @ts-expect-error the guard needs Billing, which is not in `uses`
  execute: () => Effect.void,
});
mailing.action({
  name: "missing-public",
  public: true,
  // @ts-expect-error Billing is not in `uses`
  execute: () => Billing.use((billing) => billing.charge),
});
none.action({
  name: "none",
  // @ts-expect-error an empty `uses` lists nothing
  execute: () => Mailer.use((mailer) => mailer.send("a")),
});
const verify = Brick.hmacSignature({ secret: "s", header: "x-signature" });
mailing.webhook({
  name: "ok",
  verify,
  input: Schema.Struct({ id: Schema.String }),
  execute: ({ input }) => Mailer.use((mailer) => mailer.send(input.id)),
});
mailing.webhook({
  name: "missing",
  verify,
  input: Schema.Struct({ id: Schema.String }),
  // @ts-expect-error Billing is not in `uses`
  execute: () => Billing.use((billing) => billing.charge),
});
// A service without `uses` does not check its actions and webhooks.
plain.action({
  name: "unchecked",
  execute: () => Mailer.use((mailer) => mailer.send("a")),
});
plain.webhook({
  name: "unchecked-hook",
  verify,
  input: Schema.Struct({}),
  execute: function* () {
    yield* Mailer;
  },
});

// ── the layer ──────────────────────────────────────────────────────────
Brick.App({ services: [mailing, plain, orders], layer: MailerLive });
Brick.App({ services: [plain, none, orders] });
Brick.App({
  services: [mailing, plain],
  // @ts-expect-error `mailing` uses Mailer
  layer: BillingLive,
});
// @ts-expect-error there is no layer, and `mailing` uses Mailer
Brick.App({ services: [mailing] }).listen(0);
// What the middleware of a service with `uses` needs is checked too.
Brick.App({
  services: [listed],
  layer: Layer.mergeAll(MailerLive, BillingLive, SessionsLive),
});
Brick.App({
  services: [listed],
  // @ts-expect-error Authenticated needs Sessions
  layer: Layer.mergeAll(MailerLive, BillingLive),
});
// A list that is not typed is not checked.
Brick.App({ services: [mailing] as Brick.AnyService[] });
const options: Brick.AppOptions = { services: [mailing] };
Brick.App(options);
// Both checks at once: each reads its own list.
const ship = plain.action({
  name: "ship",
  execute: () => Billing.use((billing) => billing.charge),
});
Brick.App({
  services: [mailing, plain],
  actions: [ship],
  layer: Layer.mergeAll(MailerLive, BillingLive),
});
Brick.App({
  services: [mailing, plain],
  actions: [ship],
  // @ts-expect-error `ship` needs Billing
  layer: MailerLive,
});

// Beside how the events are delivered.
mailing.schedule({ name: "loose", every: "1h", run: () => Effect.void });
Brick.App({
  services: [mailing],
  layer: MailerLive,
  events: {
    dispatch: { timer: false },
  },
});

// A plugin's parts may need any service: what its host lists is not known to it.
Brick.Plugin({
  name: "@acme/brick-hears",
  service: ({ service }) => {
    service.listener({
      name: "hears",
      on: "*",
      run: ({ ctx }) =>
        Effect.andThen(
          Mailer.use((mailer) => mailer.send("x")),
          ctx.db.run("select 1"),
        ),
    });
  },
});

// Any service is an `AnyService`, whatever it uses.
const services: Brick.AnyService[] = [listed, mailing, plain, none, durable];
void services;
