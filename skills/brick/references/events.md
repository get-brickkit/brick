# Events and listeners

Docs: `https://www.brickkit.dev/docs/events-and-listeners.md`, `/docs/guides/retry-a-failed-listener.md`, `/docs/cli/events.md`

```ts title="src/orders.ts"
import * as Brick from "@brickkit/core";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer, Schema } from "effect";

const orders = sqliteTable("orders", {
  id: text("id").primaryKey(),
  status: text("status").notNull(),
});
class Mailer extends Context.Service<
  Mailer,
  { readonly send: (key: string, text: string) => Effect.Effect<void> }
>()("app/Mailer") {}

const service = Brick.Service("orders", {
  database: Brick.Database("orders", {
    sqlite: "./app.db",
    tables: { orders, outbox: Brick.outboxTable("sqlite") },
  }),
  uses: [Mailer],
  events: { shipped: Schema.Struct({ id: Schema.String }) },
});

service.action({
  name: "ship",
  public: true,
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ id: Schema.String }),
  execute: ({ input, ctx }) =>
    Brick.runInTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        yield* tx
          .update(orders)
          .set({ status: "shipped" })
          .where(eq(orders.id, input.id));
        yield* Brick.emitEvent(service.events.shipped, { id: input.id });
        return { id: input.id };
      }),
    ),
});

service.listener({
  name: "mail-shipped",
  on: service.events.shipped,
  maxAttempts: 5, // 8 unless set
  run: function* ({ payload, deliveryId }) {
    yield* (yield* Mailer).send(deliveryId, `Order ${payload.id} has shipped`);
  },
});

export default Brick.App({
  services: [service],
  layer: Layer.succeed(Mailer)({ send: (key, text) => Effect.log(key, text) }),
});
```

## Emit

- Declare each payload in `Brick.Service(name, { events: { shipped: Schema.Struct(...) } })`. Read it as `service.events.shipped`.
- `yield* Brick.emitEvent(ref, payload)` takes no `ctx`. It reads the running call. Outside a call, it uses the outbox that the event name belongs to.
- Emitting needs an `outboxTable()` in the service's database. When no listener in the emitting process wants the event, Brick records nothing.
- Every process that emits must load the listeners: import them in the entry that all processes share, not in the worker's alone. Otherwise the event is lost. A process with the role `api` or `dispatch: false` logs `The event '...' was dropped` once per name when it emits an event that no loaded listener wants; CRUD events are not logged. Only an app with the role `api` and no listener, schedule or `events` option fails the emit instead.
- Group writes and events with `runInTransaction(ctx.db, (tx) => ...)`.
- Outside a request, use `app.runPromise(emitEvent(...))`.

## Listen

- `service.listener({ name, on, run })` belongs to a service, and the app that serves the service runs it. No list and no `events` option is needed. `Brick.App({ events: { dispatch } })` only tunes delivery.
- `on` takes a declared event of any service (`other.events.shipped`), an event name, a list, or a prefix such as `orders.*`. The payload of an event name is `unknown`.
- `run` receives the delivery and `ctx.db`, the database of the listener's own service.
- What `run` reads from the layer must be in the service's `uses`, or it is a type error: see `layers.md`.
- A listener on `*` for the whole app gets a service of its own, which needs no database.
- A listener runs without the emitting request's context. `DashboardIdentity` is not there, and its trace is its own. Read `traceId` and the rest from the delivery.
- No middleware runs, so provide a system actor to call a guarded action: see `auth.md`.

## Retries and dead deliveries

- Delivery is at least once. Use `deliveryId` as the idempotency key, or insert with it and `onConflictDoNothing()`.
- A failed delivery runs again after a delay that doubles, from 1 second up to 5 minutes, and a random part of up to half of it on top. In a test, move the clock by 1.5 times the delay. After `maxAttempts` attempts (8 by default) it is dead. Set `maxAttempts` on the listener, or for all in `events: { dispatch: { maxAttempts } }`.
- `errors: [AddressRejected]` with `retry: (error) => "dead"` or `"retry"` decides per error. `retry` gets the declared instance, or `{ _tag: "UnknownFailure" }` for anything else. These errors need no `httpApiStatus`.
- `app.events.listDead()` and `retryDead(deliveryId?)`, or `brick events [--retry <id|all>]`, show dead deliveries and put them back in line.

## Slow listeners

- A delivery that runs past its claim timeout is interrupted and tried again until its attempts run out. The default is 60 seconds (`dispatch.claimTimeoutMs`).
- `claimTimeout: "10 minutes"` on the listener replaces it. Set it above the longest run. A slow job does not need a workflow for that.
- `concurrency: n` is the most deliveries of that listener that run at once in one process, over all its outboxes. It does not count across processes. A listener at its cap leaves the others unclaimed.
- A long backlog of a listener at its `concurrency` or `rateLimit` does not slow down the others when the outbox has the index `brick_outbox_waiting`. An app with older migrations adds it with `brick db generate` and `brick db migrate`. Without it, delivery is correct but each claim reads the backlog.
- Both come from the listener definition of the process that claims. In a rolling deploy, an older process still applies its own timeout.
- Neither is allowed on a listener with `run: durable(run)`: see `workflows.md`.

## A listener that calls a rate-limited service

- `rateLimit: { max: 5, windowMs: 2_000 }` on the listener starts at most 5 deliveries per 2 seconds. Retries count too. `concurrency` does not do this: it limits how many run at once, not how many start.
- The rest wait as `pending`, without a claim. An attempt is used only when the listener starts, also after a crash. `drain()` leaves them. Beside a running timer it also leaves the listener's deliveries that became due after the call, so set `timer: false` in tests.
- It counts in the `storage` of the service, else the app's: across processes with `redis()`, per process with `memory()`. Without a storage, a process that delivers does not start. While Redis is down, each process counts alone.
- The window is fixed, so up to twice `max` can start around its end. Set `max` below a strict limit.
- On Cloudflare, use a window of a second or more: the next window comes back by a message that takes at least a second.
- It takes no `per`, no `whenStorageDown` and no list, and is not allowed with `run: durable(run)`.

In a test, deliver with `events.drain()`: see `testing.md`.
