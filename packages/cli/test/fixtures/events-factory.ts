import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import {
  brick,
  defineDatabase,
  defineListener,
  defineService,
  emitEvent,
  outboxTable,
} from "@brickkit/core";

const OUTBOX_DDL = `create table if not exists brick_outbox (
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
)`;

/**
 * A service database whose outbox lives in a file, so the entry can seed rows
 * the app's own connection then delivers. The file goes when the process does.
 */
export function eventsDatabase() {
  const directory = mkdtempSync(join(tmpdir(), "brick-events-"));
  process.once("exit", () =>
    rmSync(directory, { recursive: true, force: true }),
  );
  const file = join(directory, "events.sqlite");
  const raw = new Database(file);
  raw.run(OUTBOX_DDL);
  const database = defineDatabase({
    tables: { outbox: outboxTable("sqlite") },
    sqlite: file,
  });
  /** A delivery that was pending (or had died) before the app booted. */
  const seedPending = (
    event: {
      id: string;
      listener: string;
      name: string;
      payload: unknown;
    },
    status: "pending" | "dead" = "pending",
  ) =>
    raw
      .prepare(
        `insert into brick_outbox
          (id, event_id, listener, name, payload, occurred_at, status, available_at, attempts, last_error)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `${event.id}:${event.listener}`,
        event.id,
        event.listener,
        event.name,
        JSON.stringify(event.payload),
        Date.now(),
        status,
        Date.now(),
        status === "dead" ? 8 : 0,
        status === "dead" ? "CRM answered 503" : null,
      );
  return { database, seedPending };
}

/**
 * An app with `POST /api/<serviceName>/note`, whose write records a
 * `note.create` event that the `collector` listener receives into `received`.
 */
export function createEventsApp(
  serviceName: string,
  dispatch: boolean | { intervalMs: number } = { intervalMs: 50 },
) {
  const { database, seedPending: seed } = eventsDatabase();
  const service = defineService(serviceName, { database });
  service.action({
    name: "note",
    method: "POST",
    input: Schema.Struct({ body: Schema.String }),
    output: Schema.Struct({ id: Schema.Number }),
    execute: ({ input }) =>
      Effect.gen(function* () {
        yield* emitEvent("note.create", {
          id: 1,
          row: { id: 1, body: input.body },
        });
        return { id: 1 };
      }),
  });
  const received: unknown[] = [];
  const seedPending = () =>
    seed({
      id: "evt_seeded",
      listener: "collector",
      name: "note.create",
      payload: { seeded: true },
    });
  const app = brick({
    services: [service],
    events: {
      listeners: [
        defineListener({
          name: "collector",
          on: "note.create",
          run: ({ payload }) => Effect.sync(() => void received.push(payload)),
        }),
      ],
      dispatch,
    },
    requestLogging: false,
    docs: false,
  });
  return { app, received, seedPending };
}
