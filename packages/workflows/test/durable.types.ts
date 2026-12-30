// Compile-time checks for `durable(run)`: `bun run typecheck` fails when one regresses.
import * as Brick from "@brickkit/core";
import { Context, Effect, Schema } from "effect";
import { assert, type Equal } from "../../core/test/type-assert";
import { schedule, type WorkflowScheduleRun } from "@brickkit/schedules";
import { Activity, durable, WorkflowEngine } from "../src";

class Mailer extends Context.Service<
  Mailer,
  { send: (to: string) => Effect.Effect<void> }
>()("types/Mailer") {}

const receipts = Brick.Files("receipts");
const invoices = Brick.Files("invoices");
const orders = Brick.Service("orders", {
  events: { cancelled: Schema.Struct({ id: Schema.String }) },
  files: [receipts],
  uses: [WorkflowEngine.WorkflowEngine],
});
const step = Activity.make({ name: "step", execute: Effect.void });
const send = Mailer.use((mailer) => mailer.send("a"));

// An Effect or a generator, with the payload and `ctx` inferred.
orders.listener({
  name: "effect",
  on: orders.events.cancelled,
  run: durable(({ payload, deliveryId }) => {
    assert<Equal<typeof payload, { readonly id: string }>>();
    assert<Equal<typeof deliveryId, string>>();
    return Effect.asVoid(step);
  }),
});
orders.listener({
  name: "generator",
  on: orders.events.cancelled,
  run: durable(function* ({ payload, ctx }) {
    assert<Equal<typeof payload, { readonly id: string }>>();
    assert<Equal<typeof ctx, {}>>();
    yield* step;
  }),
});
// A run written elsewhere.
const refund = (event: Brick.WorkflowEvent<{ readonly id: string }>) =>
  Effect.log(event.payload.id);
orders.listener({
  name: "separate",
  on: orders.events.cancelled,
  run: durable(refund),
});
schedule(orders, {
  name: "close",
  every: "1h",
  run: durable(({ slot }) => {
    assert<Equal<typeof slot, string>>();
    return Effect.asVoid(step);
  }),
});

// Only a durable run has a WorkflowInstance.
orders.listener({
  name: "plain",
  on: orders.events.cancelled,
  // @ts-expect-error nothing provides a WorkflowInstance
  run: () => Effect.asVoid(step),
});
schedule(orders, {
  name: "plain",
  every: "1h",
  // @ts-expect-error nothing provides a WorkflowInstance
  run: () => Effect.asVoid(step),
});

// A durable run has no attempt.
orders.listener({
  name: "attempt",
  on: orders.events.cancelled,
  // @ts-expect-error a workflow's run has no attempt
  run: durable(({ attempt }) => Effect.log(attempt)),
});
schedule(orders, {
  name: "attempt",
  every: "1h",
  // @ts-expect-error a workflow's run has no attempt
  run: durable(({ attempt }) => Effect.log(attempt)),
});
const tried = (event: Brick.EventDelivery<{ readonly id: string }>) =>
  Effect.log(event.attempt);
orders.listener({
  name: "attempt-elsewhere",
  on: orders.events.cancelled,
  // @ts-expect-error a workflow's run has no attempt
  run: durable(tried),
});
const counted = (run: WorkflowScheduleRun) => Effect.log(run.slot);
schedule(orders, { name: "elsewhere", every: "1h", run: durable(counted) });

// `uses` and `files` hold through it.
orders.listener({
  name: "unlisted",
  on: orders.events.cancelled,
  // @ts-expect-error Mailer is not in `uses`
  run: durable(() => send),
});
orders.listener({
  name: "files",
  on: orders.events.cancelled,
  run: durable(() => receipts.in("a").delete("b")),
});
schedule(orders, {
  name: "other-files",
  every: "1h",
  // @ts-expect-error `invoices` is not in `files`
  run: durable(function* () {
    yield* invoices.in("a").delete("b");
  }),
});

// A durable listener takes no limits of a delivery.
orders.listener({
  name: "concurrency",
  on: orders.events.cancelled,
  // @ts-expect-error its delivery ends once the workflow started
  concurrency: 2,
  run: durable(() => Effect.void),
});
orders.listener({
  name: "claim-timeout",
  on: orders.events.cancelled,
  // @ts-expect-error its delivery ends once the workflow started
  claimTimeout: "1 minute",
  run: durable(() => Effect.void),
});

// The old option is gone.
orders.listener({
  name: "old",
  on: orders.events.cancelled,
  // @ts-expect-error `workflow: true` is `run: durable(run)`
  workflow: true,
  run: () => Effect.void,
});
