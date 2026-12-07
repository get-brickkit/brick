import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import {
  ProcessRole,
  background,
  brick,
  defineDatabase,
  defineListener,
  defineSchedule,
  defineService,
  scheduleTable,
} from "@brickkit/core";
import { eventsDatabase } from "./events-factory";

// A process of its own: it prints the role its background work sees, the
// pending event it delivers, and the schedule it runs.
const events = eventsDatabase();
events.seedPending({
  id: "evt_role",
  listener: "printer",
  name: "note.create",
  payload: {},
});

const directory = mkdtempSync(join(tmpdir(), "brick-worker-role-"));
process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
const file = join(directory, "schedules.sqlite");
new Database(file).run(`create table brick_schedules (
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
const schedules = defineDatabase({
  tables: { schedules: scheduleTable("sqlite") },
  sqlite: file,
});

export default brick({
  services: [
    defineService("worker_role_events", { database: events.database }),
    defineService("worker_role_schedules", { database: schedules }),
  ],
  layer: background(
    "print-role",
    Effect.gen(function* () {
      console.log(`role: ${yield* ProcessRole}`);
    }),
  ) as Layer.Layer<never, any, never>,
  events: {
    listeners: [
      defineListener({
        name: "printer",
        on: "note.create",
        run: () => Effect.sync(() => console.log("delivered: evt_role")),
      }),
    ],
    schedules: [
      defineSchedule({
        name: "tick",
        every: "1h",
        run: () => Effect.sync(() => console.log("scheduled: tick")),
      }),
    ],
    dispatch: { intervalMs: 20 },
  },
  requestLogging: false,
  docs: false,
});
