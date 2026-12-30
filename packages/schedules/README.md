# @brickkit/schedules

Schedules for a [Brick](https://www.brickkit.dev) app: a cron expression or an interval, and each due time runs once among all the processes that share the schedule table.

```sh
bun add @brickkit/schedules
```

```ts
import * as Brick from "@brickkit/core";
import { schedule, scheduleTable } from "@brickkit/schedules";
import { Effect } from "effect";

const database = Brick.Database("reports", {
  sqlite: "reports.db",
  tables: { schedules: scheduleTable("sqlite") },
});

export const reports = Brick.Service("reports", { database });

export const prune = schedule(reports, {
  name: "prune",
  cron: "0 3 * * *",
  run: ({ slot }) => Effect.log("prune", slot),
});
```

`Brick.App({ services: [reports] })` runs it. Your migration tool creates the table.
