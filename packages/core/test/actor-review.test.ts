import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, spyOn } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Schema } from "effect";
import {
  CurrentIdentity,
  Forbidden,
  Unauthorized,
  auditTable,
  brick,
  crud,
  defineDatabase,
  defineServicePlugin,
  defineService,
  hmacSignature,
  defineMiddleware,
} from "../src";
import { resolveAll } from "../src/middleware";
import { get, postJson, track } from "./helpers";

interface Caller {
  readonly id: string;
  readonly role: "admin" | "member";
}
class Actor extends Context.Service<Actor, Caller>()("review/Actor") {}
class Other extends Context.Service<Other, string>()("review/Other") {}
class Tag extends Context.Service<Tag, string>()("review/Tag") {}

const people: Record<string, Caller> = {
  alice: { id: "alice", role: "admin" },
  bob: { id: "bob", role: "member" },
};
const token = (request: Request) =>
  request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
const as = (who: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${who}`,
  ...extra,
});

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
  identity: (actor) => ({ id: actor.id }),
});
// The same service tag as `Authenticated`, but stricter: only an admin gets through.
const AdminOnly = defineMiddleware({
  provides: Actor,
  error: [Unauthorized, Forbidden],
  resolve: function* ({ request }) {
    const actor = people[token(request)];
    if (!actor) return yield* new Unauthorized({ message: "Sign in" });
    if (actor.role !== "admin")
      return yield* new Forbidden({ message: "Admins only" });
    return actor;
  },
  identity: (actor) => ({ id: actor.id }),
});

const quietly = async <A>(run: () => Promise<A>): Promise<A> => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    return await run();
  } finally {
    error.mockRestore();
  }
};

it("dies, as a 500, on any guard verdict but nothing, and never runs the handler", async () => {
  let ran = 0;
  const service = defineService("verdicts", { middleware: [Authenticated] });
  const verdicts = [false, true, null, 0, "", "no"];
  for (const [index, verdict] of verdicts.entries())
    service.action({
      name: `v${index}`,
      guard: (() => Effect.succeed(verdict)) as never,
      execute: () => Effect.sync(() => void ran++),
    });
  service.action({
    name: "allowed",
    guard: () => Effect.void,
    execute: () => Effect.succeed("ok"),
  });
  const server = track(brick({ services: [service], requestLogging: false }));
  await quietly(async () => {
    for (const index of verdicts.keys())
      expect(
        (await postJson(server, `/api/verdicts/v${index}`, {}, as("alice")))
          .status,
      ).toBe(500);
  });
  expect(ran).toBe(0);
  expect(
    (await postJson(server, "/api/verdicts/allowed", {}, as("alice"))).status,
  ).toBe(200);
});

const DDL = [
  "create table notes (id integer primary key autoincrement, body text not null)",
  `create table brick_audit (seq integer primary key autoincrement, id text not null unique, at integer not null, service text not null, action text not null, resource text, record_id text, actor_id text, actor_label text, tenant text, trace_id text, request_id text, meta text)`,
];
const notes = sqliteTable("notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  body: text("body").notNull(),
});
const sqliteFile = () => {
  const file = join(mkdtempSync(join(tmpdir(), "review-")), "db.sqlite");
  const sqlite = new Database(file);
  for (const statement of DDL) sqlite.run(statement);
  return {
    file,
    count: () => sqlite.query("select * from notes").all().length,
  };
};

it("denies a CRUD guard that returns false, on one row and on each item of a batch, and writes nothing", async () => {
  const { file, count } = sqliteFile();
  const database = defineDatabase({
    tables: { notes, auditLog: auditTable("sqlite") },
    sqlite: file,
  });
  const service = defineService("notes", {
    database,
    middleware: [Authenticated],
  });
  crud(service, {
    name: "note",
    table: notes,
    fields: { id: { read: true }, body: { read: true, create: true } },
    operations: { bulkCreate: true },
    access: { guard: (() => Effect.succeed(false)) as never },
  });
  const server = track(brick({ services: [service], requestLogging: false }));
  await quietly(async () => {
    const one = await postJson(
      server,
      "/api/notes/note",
      { body: "a" },
      as("alice"),
    );
    expect(one.status).toBe(500);
    const batch = await postJson(
      server,
      "/api/notes/note/bulk-create",
      { items: [{ body: "a" }, { body: "b" }] },
      as("alice"),
    );
    expect(batch.status).toBe(500);
  });
  expect(count()).toBe(0);
});

it("runs the target's stricter middleware for a call from another service that provided the same tag, and skips only its own", async () => {
  const strict = defineService("strict", { middleware: [AdminOnly] });
  const secret = strict.action({
    name: "secret",
    execute: () => Effect.succeed("secret"),
  });
  const lenient = defineService("lenient", { middleware: [Authenticated] });
  lenient.action({
    name: "via",
    execute: ({ ctx }) => secret.run(undefined, ctx),
  });
  const sibling = lenient.action({
    name: "inner",
    execute: () => Effect.succeed("inner"),
  });
  lenient.action({
    name: "chain",
    execute: ({ ctx }) => sibling.run(undefined, ctx),
  });
  const server = track(
    brick({ services: [strict, lenient], requestLogging: false }),
  );
  // Bob passes `Authenticated`, and would carry its Actor into the stricter service.
  const refused = await postJson(server, "/api/lenient/via", {}, as("bob"));
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: "FORBIDDEN" });
  const allowed = await postJson(server, "/api/lenient/via", {}, as("alice"));
  expect(await allowed.text()).toBe("secret");
  // The same middleware again resolves nothing: the call keeps what it provided.
  resolved = 0;
  const chained = await postJson(server, "/api/lenient/chain", {}, as("bob"));
  expect(await chained.text()).toBe("inner");
  expect(resolved).toBe(1);
});

it("keeps an actor the caller provided by hand, whatever middleware the target has", async () => {
  const strict = defineService("hand", { middleware: [AdminOnly] });
  const secret = strict.action({
    name: "secret",
    execute: function* () {
      return (yield* Actor).id;
    },
  });
  expect(
    await Effect.runPromise(
      secret.run().pipe(Effect.provideService(Actor, people.alice!)),
    ),
  ).toBe("alice");
});

it("counts calls the middleware refuses, in rate limits per ip and per function, and counts per actor after it", async () => {
  const service = defineService("limits", {
    middleware: [Authenticated],
    storage: undefined,
  });
  const { defineStorage, memory } = await import("../src");
  const keyed = defineService("keyed", {
    middleware: [Authenticated],
    storage: defineStorage({ driver: memory() }),
  });
  keyed.action({
    name: "by-key",
    rateLimit: {
      per: ({ ctx }) => ctx.request.headers.get("x-key"),
      max: 1,
      windowMs: 60_000,
    },
    execute: () => Effect.succeed("ok"),
  });
  keyed.action({
    name: "by-ip",
    rateLimit: { per: "ip", max: 1, windowMs: 60_000 },
    execute: () => Effect.succeed("ok"),
  });
  keyed.action({
    name: "by-actor",
    rateLimit: { per: "actor", max: 1, windowMs: 60_000 },
    execute: () => Effect.succeed("ok"),
  });
  void service;
  const server = track(
    brick({
      services: [keyed],
      requestLogging: false,
      clientIp: () => "203.0.113.9",
    }),
  );
  const status = (path: string, headers: Record<string, string> = {}) =>
    postJson(server, path, {}, headers).then(({ status }) => status);
  // Anonymous calls the middleware refuses with 401 still count: the second is over the limit.
  expect(await status("/api/keyed/by-key", { "x-key": "guess" })).toBe(401);
  expect(await status("/api/keyed/by-key", { "x-key": "guess" })).toBe(429);
  expect(await status("/api/keyed/by-ip")).toBe(401);
  expect(await status("/api/keyed/by-ip")).toBe(429);
  // A per-actor limit counts the actor: an anonymous caller is refused first and is not counted.
  expect(await status("/api/keyed/by-actor")).toBe(401);
  expect(await status("/api/keyed/by-actor")).toBe(401);
  expect(await status("/api/keyed/by-actor", as("alice"))).toBe(200);
  expect(await status("/api/keyed/by-actor", as("alice"))).toBe(429);
});

it("throws at definition for an option 0.17 removed, instead of ignoring it", () => {
  expect(() =>
    defineService("old", { context: () => ({ user: null }) } as never),
  ).toThrow(/`context` is gone: declare `middleware/);
  expect(() => defineService("old", { identity: () => null } as never)).toThrow(
    /`identity` is gone from the service: declare it on the middleware/,
  );
  const service = defineService("old", { middleware: [Authenticated] });
  const authorize = () => Effect.succeed(true);
  expect(() =>
    service.action({
      name: "a",
      authorize,
      execute: () => Effect.void,
    } as never),
  ).toThrow(/`authorize` is gone: use `guard`/);
  expect(() =>
    service.webhook({
      name: "w",
      verify: hmacSignature({ secret: "s", header: "x-signature" }),
      input: Schema.Struct({ id: Schema.String }),
      authorize,
      execute: () => Effect.void,
    } as never),
  ).toThrow(/`authorize` is gone/);
  expect(() =>
    service.socket({
      name: "s",
      input: {},
      output: {},
      authorize,
      handlers: {},
    } as never),
  ).toThrow(/`authorize` is gone/);
  expect(() =>
    service.rawSocket({
      name: "r",
      authorize,
      message: () => Effect.void,
    } as never),
  ).toThrow(/`authorize` is gone/);
  const resource = service.resource({ name: "note", table: notes });
  expect(() =>
    resource.command("close", {
      authorize,
      decide: () => Effect.void,
    } as never),
  ).toThrow(/`authorize` is gone/);
  expect(() =>
    crud(service as never, {
      name: "item",
      table: notes,
      fields: { id: { read: true } },
      access: { authorize } as never,
    }),
  ).toThrow(/`authorize` is gone/);
});

it("resolves only what the middleware provides, with the identity, and nothing else of the caller's context", async () => {
  const request = new Request("http://x", { headers: as("alice") });
  const provided = await Effect.runPromise(
    resolveAll("svc", [Authenticated], request, true).pipe(
      Effect.provideService(Other, "leaked"),
    ) as Effect.Effect<Context.Context<never>>,
  );
  expect(Context.getOption(provided, Actor)._tag).toBe("Some");
  expect(Context.getOption(provided, Other)._tag).toBe("None");
  const identity = Effect.gen(function* () {
    return yield* CurrentIdentity;
  });
  expect(
    await Effect.runPromise(Effect.provideContext(identity, provided)),
  ).toEqual({ id: "alice" });
});

it("keeps an earlier middleware's identity when a later one has none", async () => {
  const Labelled = defineMiddleware({
    provides: Tag,
    resolve: () => Effect.succeed("tag"),
    identity: () => null,
  });
  const service = defineService("ident", {
    middleware: [Authenticated, Labelled],
  });
  service.action({
    name: "who",
    execute: function* () {
      return `${(yield* CurrentIdentity)?.id}:${yield* Tag}`;
    },
  });
  const server = track(brick({ services: [service], requestLogging: false }));
  expect(
    await (await postJson(server, "/api/ident/who", {}, as("alice"))).text(),
  ).toBe("alice:tag");
});

it("gives a public action no identity, even when an authenticated call runs it in-process", async () => {
  const service = defineService("pub", { middleware: [Authenticated] });
  const peek = service.action({
    name: "peek",
    public: true,
    execute: function* () {
      return (yield* CurrentIdentity)?.id ?? "none";
    },
  });
  service.action({
    name: "outer",
    execute: function* ({ ctx }) {
      const mine = (yield* CurrentIdentity)?.id;
      return `${mine}:${yield* peek.run(undefined, ctx)}`;
    },
  });
  const server = track(brick({ services: [service], requestLogging: false }));
  expect(
    await (await postJson(server, "/api/pub/outer", {}, as("alice"))).text(),
  ).toBe("alice:none");
});

it("records the dashboard user as the audit actor of a public write tool", async () => {
  const { file } = sqliteFile();
  const database = defineDatabase({
    tables: { notes, auditLog: auditTable("sqlite") },
    sqlite: file,
  });
  const service = defineService("tools", {
    database,
    middleware: [Authenticated],
  });
  const write = service.action({
    name: "write",
    public: true,
    execute: () => Effect.void,
  });
  const dashboard = { user: { id: "d1", name: "Dee" } };
  await Effect.runPromise(
    Effect.provide(write.run(undefined, { dashboard }), database.layer),
  );
  expect(
    new Database(file)
      .query("select actor_id, actor_label from brick_audit")
      .all(),
  ).toEqual([{ actor_id: "d1", actor_label: "Dee" }]);
});

it("lets a plugin endpoint opt out of the middleware with public", async () => {
  const service = defineService("plug", { middleware: [Authenticated] });
  service.use(
    defineServicePlugin({
      name: "ends",
      setup: ({ routes }) => {
        routes.endpoint({
          name: "closed",
          method: "GET",
          path: "/closed",
          handler: () => Effect.succeed("closed"),
        });
        routes.endpoint({
          name: "open",
          method: "GET",
          path: "/open",
          public: true,
          handler: () => Effect.succeed("open"),
        });
      },
    }),
  );
  const server = track(brick({ services: [service], requestLogging: false }));
  expect((await get(server, "/api/plug/closed")).status).toBe(401);
  const open = await get(server, "/api/plug/open");
  expect(await open.text()).toBe("open");
});
