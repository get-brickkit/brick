import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import {
  brick,
  defineDatabase,
  defineListener,
  defineSchedule,
  defineService,
  emitEvent,
  outboxTable,
  scheduleTable,
} from "@brickkit/core";

// A listener and a schedule that log, and an action that dies: what `brick dev` prints and the Logs view lists.
const directory = mkdtempSync(join(tmpdir(), "brick-dev-logs-"));
process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
const file = join(directory, "app.sqlite");
const raw = new Database(file);
raw.run(`create table if not exists brick_outbox (
  seq integer primary key autoincrement,
  id text not null unique,
  event_id text not null,
  listener text not null,
  name text not null,
  payload text not null,
  trace_id text,
  source text,
  occurred_at integer not null,
  status text not null,
  attempts integer not null default 0,
  last_error text,
  available_at integer not null,
  claimed_at integer,
  delivered_at integer
)`);
raw.run(`create table if not exists brick_schedules (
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

const database = defineDatabase({
  tables: { outbox: outboxTable("sqlite"), schedules: scheduleTable("sqlite") },
  sqlite: file,
});
const notes = defineService("notes", { database });
notes.action({
  name: "create",
  method: "POST",
  input: Schema.Struct({ title: Schema.String }),
  output: Schema.Struct({ ok: Schema.Boolean }),
  execute: ({ input }) =>
    Effect.gen(function* () {
      yield* Effect.log(`request line ${input.title}`);
      yield* emitEvent("notes.created", { title: input.title });
      return { ok: true };
    }),
});
notes.action({
  name: "explode",
  method: "POST",
  execute: () => Effect.die(new Error("db down")),
});

export default brick({
  services: [notes],
  telemetry: true,
  events: {
    listeners: [
      defineListener({
        name: "log-created",
        on: "notes.created",
        run: ({ payload }) =>
          Effect.log(`listener line ${(payload as { title: string }).title}`),
      }),
    ],
    schedules: [
      defineSchedule({
        name: "tick",
        every: "1h",
        run: () => Effect.log("schedule line"),
      }),
    ],
    dispatch: { intervalMs: 20 },
  },
  docs: false,
});
