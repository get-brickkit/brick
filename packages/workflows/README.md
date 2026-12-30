# @brickkit/workflows

Durable workflows for a [Brick](https://www.brickkit.dev) app: a listener or a schedule whose run survives a restart, with its state in the app's own database.

```sh
bun add @brickkit/workflows
```

```ts
import * as Brick from "@brickkit/core";
import {
  Activity,
  durable,
  WorkflowEngine,
  workflowEngine,
} from "@brickkit/workflows";
import { Effect, Schema } from "effect";

const database = Brick.Database("orders", {
  sqlite: "orders.db",
  tables: { outbox: Brick.outboxTable("sqlite") },
});

const orders = Brick.Service("orders", {
  database,
  events: { cancelled: Schema.Struct({ id: Schema.String }) },
  uses: [WorkflowEngine.WorkflowEngine],
});

export const refund = orders.listener({
  name: "refund",
  on: orders.events.cancelled,
  run: durable(function* ({ payload }) {
    yield* Activity.make({ name: "pay-back", execute: Effect.log(payload.id) });
  }),
});

export default Brick.App({
  services: [orders],
  layer: workflowEngine(database),
});
```

The engine creates its table. A schedule of `@brickkit/schedules` takes `run: durable(...)` too.
