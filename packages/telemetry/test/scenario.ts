// One app that does what makes spans: a request with SQL and `fetch`, a listener, a schedule and a socket. What a
// collector gets for it, without ids, times and ports, is compared with what 0.21.0 sent (`fixtures/otlp-0.21.json`).
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Deferred, Effect, Layer, Schema } from "effect";
import * as Brick from "../../core/src";
import { schedule, scheduleTable } from "../../schedules/src";
import { rawSocket } from "../../sockets/src";

type Value = Record<string, unknown>;
type KeyValue = { key: string; value: Value };
type Span = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  attributes: KeyValue[];
  events: { name: string; attributes: KeyValue[] }[];
  [key: string]: unknown;
};
export type Body = {
  resourceSpans: {
    resource: { attributes: KeyValue[] };
    scopeSpans: { scope: unknown; spans: Span[] }[];
  }[];
};

/** An OTLP/HTTP endpoint that keeps what it is sent. */
export function collector() {
  const bodies: Body[] = [];
  const headers: Headers[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      headers.push(request.headers);
      bodies.push((await request.json()) as Body);
      return new Response("{}");
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1/traces`,
    bodies,
    headers,
    spans: () =>
      bodies.flatMap(({ resourceSpans }) =>
        resourceSpans.flatMap(({ scopeSpans }) =>
          scopeSpans.flatMap(({ spans }) => spans),
        ),
      ),
    stop: () => server.stop(true),
  };
}

const VARYING: Record<string, string> = {
  "brick.trace_id": "TRACE",
  "brick.schedule.slot": "SLOT",
  "brick.socket.id": "SOCKET",
};

const steady = (attributes: KeyValue[]) =>
  attributes.map(({ key, value }) => ({
    key,
    value:
      key in VARYING
        ? { stringValue: VARYING[key] }
        : (JSON.parse(
            JSON.stringify(value).replace(
              /(127\.0\.0\.1|localhost):\d+/g,
              "$1:PORT",
            ),
          ) as Value),
  }));

/** The bodies as one, however they were batched, with a parent's name for each id. */
export function steadyOf(bodies: readonly Body[]) {
  const all = bodies.flatMap((body) => body.resourceSpans);
  const scopes = all.flatMap((resource) => resource.scopeSpans);
  const spans = scopes.flatMap((scope) => scope.spans);
  const names = new Map(spans.map((span) => [span.spanId, span.name]));
  const distinct = (values: unknown[]) =>
    [...new Set(values.map((value) => JSON.stringify(value)))].map(
      (value) => JSON.parse(value) as unknown,
    );
  return {
    resources: distinct(all.map((item) => item.resource)),
    scopes: distinct(scopes.map((item) => item.scope)),
    spans: spans
      .map(
        ({
          traceId: _trace,
          spanId: _span,
          parentSpanId,
          startTimeUnixNano: _start,
          endTimeUnixNano: _end,
          attributes,
          events,
          ...rest
        }) => ({
          ...rest,
          name: String(rest.name).replace(/(127\.0\.0\.1):\d+/, "$1:PORT"),
          parent: parentSpanId ? (names.get(parentSpanId) ?? "outside") : null,
          attributes: steady(attributes),
          events: events.map((event) => ({
            name: event.name,
            attributes: steady(event.attributes),
          })),
        }),
      )
      .toSorted((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
  };
}

const notes = sqliteTable("notes", { id: text().primaryKey() });

/** Runs the app once with `extra`, and stops it, which sends what the exporter still holds. */
export async function run(extra: object) {
  const stub = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const database = Brick.Database("traced", {
    sqlite: ":memory:",
    tables: {
      notes,
      outbox: Brick.outboxTable("sqlite"),
      schedules: scheduleTable("sqlite"),
    },
  });
  const heard = Deferred.makeUnsafe<void>();
  const crm = Brick.Service("crm", {
    database,
    events: { noted: Schema.Struct({ id: Schema.String }) },
  });
  crm.action({
    name: "note",
    input: Schema.Struct({ id: Schema.String }),
    execute: ({ input }) =>
      Effect.gen(function* () {
        const db = yield* database.Database;
        yield* db.insert(notes).values({ id: input.id });
        yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${stub.port}/seen`),
        );
        yield* Effect.log("noted");
        yield* Brick.emitEvent("crm.noted", { id: input.id });
        return { id: input.id };
      }),
  });
  crm.listener({
    name: "after",
    on: "crm.noted",
    run: () =>
      Effect.gen(function* () {
        const db = yield* database.Database;
        yield* db.select().from(notes);
        yield* Deferred.succeed(heard, undefined);
      }),
  });
  schedule(crm, {
    name: "sweep",
    cron: "0 0 1 1 *",
    run: () =>
      Effect.gen(function* () {
        const db = yield* database.Database;
        yield* db.delete(notes);
      }),
  });
  rawSocket(crm, {
    name: "media",
    message: ({ data, socket }) => socket.send(String(data)),
  });
  const app = Brick.App({
    services: [crm],
    docs: false,
    requestLogging: false,
    // Longer than the test: a tick of the timer has spans too.
    events: { dispatch: { intervalMs: 60_000 } },
    layer: Layer.effectDiscard(Brick.syncSchema(database)).pipe(
      Layer.provide(database.layer),
    ),
    ...extra,
  }) as Brick.App;
  try {
    const port = app.listen(0).port;
    await app.start();
    const answer = await app.fetch(
      new Request("http://localhost/api/crm/note", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "n1" }),
      }),
    );
    if (answer.status !== 200) throw new Error(await answer.text());
    await Effect.runPromise(Deferred.await(heard));
    await app.events!.schedules!.trigger("sweep");
    const ws = new WebSocket(`ws://localhost:${port}/api/crm/media`);
    await new Promise((resolve) => ws.addEventListener("open", resolve));
    const echoed = new Promise((resolve) =>
      ws.addEventListener("message", resolve, { once: true }),
    );
    ws.send("x");
    await echoed;
    const closed = new Promise((resolve) =>
      ws.addEventListener("close", resolve),
    );
    ws.close();
    await closed;
    await Bun.sleep(100);
  } finally {
    await app.stop();
    await stub.stop(true);
  }
}
