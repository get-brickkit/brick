# Workflows

Docs: `https://www.brickkit.dev/docs/workflows.md`, `/docs/guides/onboarding-with-a-durable-sleep.md`

```ts title="src/onboarding.ts"
import * as Brick from "@brickkit/core";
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
  uses: [Mailer, Brick.WorkflowEngine.WorkflowEngine],
  events: { signedUp: Schema.Struct({ email: Schema.String }) },
});

const send = (to: string, template: string) =>
  Brick.Activity.make({
    name: `send-${template}`,
    execute: Effect.flatMap(Mailer, (mailer) => mailer.send(to, template)),
  });

accounts.listener({
  name: "onboarding",
  on: accounts.events.signedUp,
  workflow: true,
  run: function* ({ payload }) {
    yield* send(payload.email, "welcome");
    yield* Brick.DurableClock.sleep({ name: "wait", duration: "3 days" });
    yield* send(payload.email, "tips");
  },
});

export default Brick.App({
  services: [accounts],
  layer: Layer.mergeAll(
    Layer.succeed(Mailer)({ send: (to, name) => Effect.log(to, name) }),
    Brick.workflowEngine(database),
  ),
});
```

- Put `workflowEngine(database)` in `Brick.App({ layer })`.
- A listener or a schedule with `workflow: true` has a durable `run`. Or define a workflow with `Workflow.make` and register it with `.toLayer`.
- The steps are `Activity.make({ name, success, error, execute })`, `DurableClock` and `DurableDeferred`. All come from `@brickkit/core`.
- A service whose listener or schedule uses these steps needs `uses: [WorkflowEngine.WorkflowEngine]`.
- A finished activity does not run again after a restart. The code between activities does. Keep every side effect inside an activity.
- Give `success` when the activity returns a value and `error` when it can fail. An activity without `error` may not fail.
- `concurrency`, `rateLimit` and `claimTimeout` are not allowed on a workflow listener.
- `DurableDeferred` waits for something outside the run, such as an approval. `/docs/workflows.md` has the example.
