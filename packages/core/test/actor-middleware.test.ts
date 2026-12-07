import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Data, Effect, Layer, ManagedRuntime, Schema } from "effect";
import {
  CurrentIdentity,
  Events,
  Forbidden,
  Unauthorized,
  auditTable,
  brick,
  crud,
  defineDatabase,
  defineListener,
  defineSchedule,
  defineStorage,
  defineService,
  memory,
  defineMiddleware,
  outboxTable,
  scheduleTable,
  workflowEngine,
} from "../src";
import { createEvents } from "../src/events/hub";
import {
  OUTBOX_DDL,
  SCHEDULES_DDL,
  disposeAfter,
  waitFor,
} from "./events-helpers";
import { postJson, track } from "./helpers";

interface Caller {
  readonly id: string;
  readonly email: string;
  readonly teamId: string;
  readonly role: "admin" | "member";
}
class Undeclared extends Data.TaggedError("Undeclared") {}
class Actor extends Context.Service<Actor, Caller>()("test/Actor") {}
class ActiveTeam extends Context.Service<ActiveTeam, { id: string }>()(
  "test/ActiveTeam",
) {}

const people: Record<string, Caller> = {
  alice: { id: "alice", email: "alice@x.io", teamId: "t1", role: "admin" },
  bob: { id: "bob", email: "bob@x.io", teamId: "t2", role: "member" },
};
const token = (request: Request) =>
  request.headers.get("authorization")?.replace("Bearer ", "") ?? "";

let resolved = 0;
const Authenticated = defineMiddleware({
  provides: Actor,
  error: Unauthorized,
  resolve: ({ request }) => {
    resolved++;
    const actor = people[token(request)];
    return actor
      ? Effect.succeed(actor)
      : Effect.fail(new Unauthorized({ message: "Sign in" }));
  },
  identity: (actor) => ({
    id: actor.id,
    label: actor.email,
    tenant: actor.teamId,
  }),
});
// Another middleware reads what the first provided: a value derived from the request.
const TeamFromHeader = defineMiddleware({
  provides: ActiveTeam,
  resolve: function* ({ request }) {
    const actor = yield* Actor;
    return { id: request.headers.get("x-team") ?? actor.teamId };
  },
});

const as = (who: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${who}`,
  ...extra,
});
const systemLayer = Layer.succeed(Actor)({
  id: "system:jobs",
  email: "jobs@system",
  teamId: "t1",
  role: "admin",
});

const docs = defineService("docs", { middleware: [Authenticated] });
const whoami = docs.action({
  name: "whoami",
  output: Schema.Struct({ id: Schema.String, identity: Schema.String }),
  execute: function* () {
    const actor = yield* Actor;
    const identity = yield* CurrentIdentity;
    return { id: actor.id, identity: `${identity?.id}@${identity?.tenant}` };
  },
});
docs.action({
  name: "remove",
  guard: function* () {
    const actor = yield* Actor;
    if (actor.role !== "admin")
      return yield* new Forbidden({ message: "Admins only" });
  },
  execute: () => Effect.succeed("removed"),
});
docs.action({
  name: "ping",
  public: true,
  execute: () => Effect.succeed("pong"),
});
const app = () => track(brick({ services: [docs], requestLogging: false }));

it("answers 401 when the middleware fails, and runs it once per call", async () => {
  const server = app();
  resolved = 0;
  const denied = await postJson(server, "/api/docs/whoami");
  expect(denied.status).toBe(401);
  expect(await denied.json()).toMatchObject({
    name: "ActionExecutionError",
    code: "UNAUTHORIZED",
    message: "Sign in",
    status: 401,
  });
  expect(resolved).toBe(1);
  resolved = 0;
  const ok = await postJson(server, "/api/docs/remove", {}, as("alice"));
  expect(ok.status).toBe(200);
  // The guard and the handler both see the one actor.
  expect(resolved).toBe(1);
});

it("provides the actor and its identity to the handler", async () => {
  const response = await postJson(app(), "/api/docs/whoami", {}, as("bob"));
  expect(await response.json()).toEqual({ id: "bob", identity: "bob@t2" });
});

it("answers 403 when a guard fails, and lets a public action skip the middleware", async () => {
  const server = app();
  const forbidden = await postJson(server, "/api/docs/remove", {}, as("bob"));
  expect(forbidden.status).toBe(403);
  expect(await forbidden.json()).toMatchObject({
    name: "ActionExecutionError",
    code: "FORBIDDEN",
    message: "Admins only",
    status: 403,
  });
  resolved = 0;
  const pong = await postJson(server, "/api/docs/ping");
  expect(await pong.text()).toBe("pong");
  expect(resolved).toBe(0);
});

it("lets a later middleware read what an earlier one provided", async () => {
  const team = defineService("team", {
    middleware: [Authenticated, TeamFromHeader],
  });
  team.action({
    name: "current",
    execute: function* () {
      const active = yield* ActiveTeam;
      return `${(yield* Actor).id}:${active.id}`;
    },
  });
  const server = track(brick({ services: [team], requestLogging: false }));
  const response = await postJson(
    server,
    "/api/team/current",
    {},
    as("alice", { "x-team": "t9" }),
  );
  expect(await response.text()).toBe("alice:t9");
});

it("takes the actor of an in-process call from the caller, and resolves it from the request otherwise", async () => {
  const run = (effect: Effect.Effect<unknown, unknown, Actor>) =>
    Effect.runPromise(Effect.provide(effect, systemLayer));
  expect(await run(whoami.run())).toEqual({
    id: "system:jobs",
    identity: "system:jobs@t1",
  });
  // Nothing provided: the middleware resolves from the request, and a request-less call is refused.
  const unprovided = whoami.run() as Effect.Effect<unknown, unknown>;
  expect(await Effect.runPromise(Effect.flip(unprovided))).toBeInstanceOf(
    Unauthorized,
  );
});

it("refuses a guard that returns false, as an old authorize did, instead of letting the call through", async () => {
  const strict = defineService("strict", { middleware: [Authenticated] });
  strict.action({
    name: "old",
    guard: (() => Effect.succeed(false)) as never,
    execute: () => Effect.succeed("ran"),
  });
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await postJson(
      track(brick({ services: [strict], requestLogging: false })),
      "/api/strict/old",
      {},
      as("alice"),
    );
    expect(response.status).toBe(500);
  } finally {
    error.mockRestore();
  }
});

it("type: a public action cannot read the actor, and run needs it", () => {
  const typed = defineService("typed", { middleware: [Authenticated] });
  // @ts-expect-error a public action skips the middleware, so it has no Actor
  typed.action({
    name: "no",
    public: true,
    execute: function* () {
      return (yield* Actor).id;
    },
  });
  const yes = typed.action({
    name: "yes",
    execute: function* () {
      return (yield* Actor).id;
    },
  });
  // @ts-expect-error run needs the Actor in its context
  const bare: Effect.Effect<string, unknown, never> = yes.run();
  const provided: Effect.Effect<string, unknown, never> = Effect.provide(
    yes.run(),
    systemLayer,
  );
  expect([bare, provided]).toHaveLength(2);
  typed.action({
    name: "guarded",
    // @ts-expect-error a guard fails with a standard or declared error
    guard: () => Effect.fail(new Undeclared()),
    execute: () => Effect.void,
  });
});

const notes = sqliteTable("notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  body: text("body").notNull(),
  teamId: text("team_id").notNull(),
});
const AUDIT_DDL = `create table brick_audit (seq integer primary key autoincrement, id text not null unique, at integer not null, service text not null, action text not null, resource text, record_id text, actor_id text, actor_label text, tenant text, trace_id text, request_id text, meta text)`;

it("feeds the identity to the audit log and per-actor rate limits, and CRUD access reads the actor", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "actor-")), "db.sqlite");
  const sqlite = new Database(file);
  sqlite.run(AUDIT_DDL);
  sqlite.run(
    "create table notes (id integer primary key autoincrement, body text not null, team_id text not null)",
  );
  const database = defineDatabase({
    tables: { notes, auditLog: auditTable("sqlite") },
    sqlite: file,
  });
  const service = defineService("notes", {
    database,
    storage: defineStorage({ driver: memory() }),
    middleware: [Authenticated],
  });
  const api = crud(service, {
    name: "note",
    table: notes,
    fields: {
      id: { read: true },
      body: { read: true },
      teamId: { read: true },
    },
    access: {
      // Reads the actor from the context, as any callback may.
      guard: function* () {
        yield* Actor;
      },
      scope: function* () {
        const actor = yield* Actor;
        return actor.teamId === "t1" ? undefined : eqTeam(actor.teamId);
      },
    },
  });
  expect(typeof api.list.run).toBe("function");
  const post = service.action({
    name: "post",
    input: Schema.Struct({ body: Schema.String }),
    rateLimit: { per: "actor", max: 1, windowMs: 60_000 },
    execute: function* ({ input, ctx }) {
      const actor = yield* Actor;
      yield* ctx.db
        .insert(notes)
        .values({ body: input.body, teamId: actor.teamId });
    },
  });
  expect(post.name).toBe("post");
  const server = track(brick({ services: [service], requestLogging: false }));
  const send = (who: string) =>
    postJson(server, "/api/notes/post", { body: "hi" }, as(who));
  expect((await send("alice")).status).toBe(200);
  expect((await send("alice")).status).toBe(429);
  expect((await send("bob")).status).toBe(200);
  const rows = new Database(file)
    .query("select actor_id, actor_label, tenant, action from brick_audit")
    .all();
  expect(rows).toEqual([
    {
      actor_id: "alice",
      actor_label: "alice@x.io",
      tenant: "t1",
      action: "post",
    },
    { actor_id: "bob", actor_label: "bob@x.io", tenant: "t2", action: "post" },
  ]);
  const list = await postJson(server, "/api/notes/note/query", {}, as("bob"));
  expect(list.status).toBe(200);
  expect((await list.json()).items).toEqual([
    { id: 2, body: "hi", teamId: "t2" },
  ]);
  const anonymous = await postJson(server, "/api/notes/note/query", {});
  expect(anonymous.status).toBe(401);
});

const eqTeam = (teamId: string) => eq(notes.teamId, teamId);

it("runs an action in-process from a listener, a schedule and a workflow, with the system actor the app's layer provides", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "actor-system-")), "db.sqlite");
  const database = defineDatabase({
    tables: {
      outbox: outboxTable("sqlite"),
      schedules: scheduleTable("sqlite"),
    },
    sqlite: file,
  });
  const jobs = defineService("jobs", { database, middleware: [Authenticated] });
  const seen: string[] = [];
  const note = jobs.action({
    name: "note",
    input: Schema.Struct({ from: Schema.String }),
    execute: function* ({ input }) {
      seen.push(`${input.from}:${(yield* Actor).id}`);
    },
  });
  const events = createEvents(
    {
      dispatch: { timer: false, maxBackoffMs: 1 },
      listeners: [
        defineListener({
          name: "plain",
          on: "item.create",
          run: () => note.run({ from: "listener" }),
        }),
        defineListener({
          name: "flow",
          on: "item.create",
          workflow: true,
          run: () => note.run({ from: "workflow" }),
        }),
      ],
      schedules: [
        defineSchedule({
          name: "nightly",
          every: "1h",
          run: () => note.run({ from: "schedule" }),
        }),
      ],
    },
    [jobs],
  );
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db: any) =>
      Effect.andThen(db.run(OUTBOX_DDL), db.run(SCHEDULES_DDL)),
    ),
  ).pipe(Layer.provide(database.layer)) as Layer.Layer<never, any, never>;
  const runtime = disposeAfter(
    ManagedRuntime.make(
      events.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            database.layer,
            migrate,
            workflowEngine(database),
            systemLayer,
          ),
        ),
      ),
    ) as ManagedRuntime.ManagedRuntime<any, any>,
  );
  const hub = events.bind(runtime);
  const db: any = await runtime.runPromise(database.Database as never);
  await runtime.runPromise(
    Events.use((events) =>
      events.transaction(
        db,
        { traceId: "tr_1", source: "jobs.test" },
        (_tx, record) => record("item.create", { id: 1 }),
      ),
    ) as never,
  );
  await hub.drain();
  expect(await hub.schedules!.trigger("nightly")).toBe(true);
  await hub.schedules!.drain();
  await waitFor(() => seen.length === 3);
  expect(seen.sort()).toEqual([
    "listener:system:jobs",
    "schedule:system:jobs",
    "workflow:system:jobs",
  ]);
});
