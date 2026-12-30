# Workflows

Docs: `https://www.brickkit.dev/docs/workflows.md`, `/docs/guides/onboarding-with-a-durable-sleep.md`

Workflows are a package of their own: `bun add @brickkit/core @brickkit/workflows`, with the same version for every `@brickkit` package.

```ts title="src/onboarding.ts"
import * as Brick from "@brickkit/core";
import {
  Activity,
  durable,
  DurableClock,
  WorkflowEngine,
  workflowEngine,
} from "@brickkit/workflows";
import { Context, Effect, Layer, Schema } from "effect";

class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string, template: string) => Effect.Effect<void> }
>()("app/Mailer") {}

const database = Brick.Database("accounts", {
  sqlite: "./app.db",
  tables: { outbox: Brick.outboxTable("sqlite") },
});
const accounts = Brick.Service("accounts", {
  database,
  uses: [Mailer, WorkflowEngine.WorkflowEngine],
  events: { signedUp: Schema.Struct({ email: Schema.String }) },
});

const send = (to: string, template: string) =>
  Activity.make({
    name: `send-${template}`,
    execute: Effect.flatMap(Mailer, (mailer) => mailer.send(to, template)),
  });

accounts.listener({
  name: "onboarding",
  on: accounts.events.signedUp,
  run: durable(function* ({ payload }) {
    yield* send(payload.email, "welcome");
    yield* DurableClock.sleep({ name: "wait", duration: "3 days" });
    yield* send(payload.email, "tips");
  }),
});

export default Brick.App({
  services: [accounts],
  layer: Layer.mergeAll(
    Layer.succeed(Mailer)({ send: (to, name) => Effect.log(to, name) }),
    workflowEngine(database),
  ),
});
```

- Put `workflowEngine(database)` in `Brick.App({ layer })`.
- A listener or a schedule with `run: durable(run)` has a durable `run`. A schedule comes from `@brickkit/schedules`. Or define a workflow with `Workflow.make` and register it with `.toLayer`.
- The steps are `Activity.make({ name, success, error, execute })`, `DurableClock` and `DurableDeferred`. All come from `@brickkit/workflows`, as `Workflow` and `workflowEngine` do.
- A service whose listener or schedule uses these steps needs `uses: [WorkflowEngine.WorkflowEngine]`.
- A finished activity does not run again after a restart. The code between activities does. Keep every side effect inside an activity.
- Give `success` when the activity returns a value and `error` when it can fail. An activity without `error` may not fail.
- `workflow: true` and `Brick.workflowEngine` are gone. An app that has them follows `https://www.brickkit.dev/docs/upgrade-from-0-21.md`.
- `concurrency`, `rateLimit` and `claimTimeout` are not allowed on a workflow listener.
- `DurableDeferred` waits for something outside the run, such as an approval. `/docs/workflows.md` has the example.
