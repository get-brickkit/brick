import { Database } from "bun:sqlite";
import { Effect } from "effect";
import * as Brick from "@brickkit/core";
import { schedule, scheduleTable } from "@brickkit/schedules";

// A schedule table in a file, which the app and the CLI's own processes share:
// `EFFECT_SCHEDULES_DB` names it. The table is made here, as `brick db` is not run.
const file = process.env.EFFECT_SCHEDULES_DB ?? ":memory:";
new Database(file).run(`create table if not exists brick_schedules (
  name text primary key,
  spec text not null,
  slot integer not null,
  next_at integer not null,
  attempts integer not null default 0,
  "trigger" text not null,
  run_id text,
  started_at integer,
  lease_until integer,
  last_success_at integer,
  runs text not null
)`);

const database = Brick.Database("schedules_effect_cli", {
  tables: { schedules: scheduleTable("sqlite") },
  sqlite: file,
});

export const ran: string[] = [];

const service = Brick.Service("schedules_effect_cli", { database });
schedule(service, {
  name: "warm-cache",
  every: "6h",
  run: () => Effect.sync(() => void ran.push("warm-cache")),
});
schedule(service, {
  name: "report",
  cron: "0 2 * * *",
  timeZone: "Europe/Berlin",
  enabled: false,
  run: () => Effect.sync(() => void ran.push("report")),
});
export default Brick.App({
  services: [service],
  events: {
    dispatch: { intervalMs: 20 },
  },
  requestLogging: false,
  docs: false,
});
