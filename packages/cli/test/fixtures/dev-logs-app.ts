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

// Listeners and schedules that log, some through a child span that ends before
// their first await, listeners that fail, and an action that dies: what
// `brick dev` prints and the Logs view lists.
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
  name: "fail",
  method: "POST",
  execute: () => Effect.as(emitEvent("notes.failing", {}), { ok: true }),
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
      defineListener({
        name: "split",
        on: "notes.created",
        run: () =>
          Effect.gen(function* () {
            yield* Effect.log("split root 1");
            yield* Effect.log("split child").pipe(Effect.withSpan("child"));
            yield* Effect.sleep(30);
            yield* Effect.log("split root 2");
          }),
      }),
      defineListener({
        name: "gen",
        on: "notes.created",
        run: function* () {
          yield* Effect.log("gen line");
        },
      }),
      defineListener({
        name: "flaky",
        on: "notes.failing",
        maxAttempts: 2,
        run: ({ attempt }) =>
          Effect.gen(function* () {
            yield* Effect.log(`flaky try ${attempt}`);
            return yield* Effect.fail(new Error("flaky boom"));
          }),
      }),
      defineListener({
        name: "silent",
        on: "notes.failing",
        maxAttempts: 1,
        run: () => Effect.die(new Error("silent boom")),
      }),
    ],
    schedules: [
      defineSchedule({
        name: "tick",
        every: "1h",
        run: () => Effect.log("schedule line"),
      }),
      defineSchedule({
        name: "purge",
        every: "1h",
        run: () =>
          Effect.gen(function* () {
            yield* Effect.log("purge start");
            yield* Effect.sync(() => 3).pipe(Effect.withSpan("count rows"));
            yield* Effect.sleep(30);
            yield* Effect.log("purge done");
          }),
      }),
    ],
    dispatch: { intervalMs: 20, maxBackoffMs: 20 },
  },
  docs: false,
});
