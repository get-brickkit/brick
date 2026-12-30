import { expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer, ManagedRuntime, Schema } from "effect";
import * as Brick from "../src";
import { makeListener } from "../src/events/listener";
import { makeSchedule } from "../../schedules/src/schedule";
import { createEvents } from "../src/events/hub";
import { schedulerPart } from "../../schedules/src/part";
import {
  OUTBOX_DDL,
  SCHEDULES_DDL,
  disposeAfter,
  waitFor,
} from "./events-helpers";
import { AUDIT_DDL, postJson, sqliteFile, track } from "./helpers";
import { scheduleTable } from "../../schedules/src";
import { durable, workflowEngine } from "../../workflows/src";

interface Caller {
  readonly id: string;
  readonly email: string;
  readonly teamId: string;
  readonly role: "admin" | "member";
}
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
const Authenticated = Brick.Middleware({
  provides: Actor,
  error: Brick.Unauthorized,
  resolve: ({ request }) => {
    resolved++;
    const actor = people[token(request)];
    return actor
      ? Effect.succeed(actor)
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" }));
  },
  identity: (actor) => ({
    id: actor.id,
    label: actor.email,
    tenant: actor.teamId,
  }),
});
// Another middleware reads what the first provided: a value derived from the request.
const TeamFromHeader = Brick.Middleware({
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

const docs = Brick.Service("docs", { middleware: [Authenticated] });
const whoami = docs.action({
  name: "whoami",
  output: Schema.Struct({ id: Schema.String, identity: Schema.String }),
  execute: function* () {
    const actor = yield* Actor;
    const identity = yield* Brick.CurrentIdentity;
    return { id: actor.id, identity: `${identity?.id}@${identity?.tenant}` };
  },
});
docs.action({
  name: "remove",
  guard: function* () {
    const actor = yield* Actor;
    if (actor.role !== "admin")
      return yield* new Brick.Forbidden({ message: "Admins only" });
  },
  execute: () => Effect.succeed("removed"),
});
docs.action({
  name: "ping",
  public: true,
  execute: () => Effect.succeed("pong"),
});
const app = () => track(Brick.App({ services: [docs], requestLogging: false }));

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
  const team = Brick.Service("team", {
    middleware: [Authenticated, TeamFromHeader],
  });
  team.action({
    name: "current",
    execute: function* () {
      const active = yield* ActiveTeam;
      return `${(yield* Actor).id}:${active.id}`;
    },
  });
  const server = track(Brick.App({ services: [team], requestLogging: false }));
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
    Brick.Unauthorized,
  );
});

const notes = sqliteTable("notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  body: text("body").notNull(),
  teamId: text("team_id").notNull(),
});

it("feeds the identity to the audit log and per-actor rate limits, and CRUD access reads the actor", async () => {
  const { file, sqlite } = sqliteFile([
    AUDIT_DDL,
    "create table notes (id integer primary key autoincrement, body text not null, team_id text not null)",
  ]);
  const database = Brick.Database("notes", {
    tables: { notes, auditLog: Brick.auditTable("sqlite") },
    sqlite: file,
  });
  const service = Brick.Service("notes", {
    database,
    storage: Brick.Storage({ driver: Brick.memory() }),
    middleware: [Authenticated],
  });
  Brick.crud(service, {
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
        return actor.teamId === "t1"
          ? undefined
          : eq(notes.teamId, actor.teamId);
      },
    },
  });
  service.action({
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
  const server = track(
    Brick.App({ services: [service], requestLogging: false }),
  );
  const send = (who: string) =>
    postJson(server, "/api/notes/post", { body: "hi" }, as(who));
  expect((await send("alice")).status).toBe(200);
  expect((await send("alice")).status).toBe(429);
  expect((await send("bob")).status).toBe(200);
  const rows = sqlite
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

it("runs an action in-process from a listener, a schedule and a workflow, with the system actor the app's layer provides", async () => {
  const { file } = sqliteFile();
  const database = Brick.Database("jobs", {
    tables: {
      outbox: Brick.outboxTable("sqlite"),
      schedules: scheduleTable("sqlite"),
    },
    sqlite: file,
  });
  const jobs = Brick.Service("jobs", { database, middleware: [Authenticated] });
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
        makeListener({
          name: "plain",
          on: "item.create",
          run: () => note.run({ from: "listener" }),
        }),
        makeListener({
          name: "flow",
          on: "item.create",
          run: durable(() => note.run({ from: "workflow" })),
        }),
      ],
      parts: [
        schedulerPart([
          makeSchedule({
            name: "nightly",
            every: "1h",
            run: () => note.run({ from: "schedule" }),
          }),
        ]),
      ],
    },
    [jobs],
  );
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db) =>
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
  const db = await runtime.runPromise(database.Database);
  await runtime.runPromise(
    Brick.Events.use((events) =>
      events.transaction(
        db,
        { traceId: "tr_1", source: "jobs.test" },
        (_tx, record) => record("item.create", { id: 1 }),
      ),
    ),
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
