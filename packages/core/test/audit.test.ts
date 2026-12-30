import { createHmac } from "node:crypto";
import { describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Logger, Schema } from "effect";
import * as Brick from "../src";
import { isInlineAudit } from "../src/audit";
import { AUDIT_DDL, postJson, sqliteFile, track } from "./helpers";
import { hmacSignature, webhook } from "../../webhooks/src";

const notes = sqliteTable("notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  body: text("body").notNull(),
  status: text("status").notNull().default("open"),
});
const auditLog = Brick.auditTable("sqlite");

const NOTES_DDL = `create table notes (id integer primary key autoincrement, body text not null, status text not null default 'open')`;

/** The caller named by `x-session`; none is an anonymous caller, who reaches the action and is recorded with no actor. */
class Session extends Context.Service<Session, { id: string | null }>()(
  "test/Session",
) {}
const Caller = Brick.Middleware({
  provides: Session,
  resolve: ({ request }) =>
    Effect.succeed({ id: request.headers.get("x-session") }),
  identity: ({ id }) =>
    id ? { id, label: `${id}@example.com`, tenant: "acme" } : null,
});

function fixture(options: { table?: boolean; identity?: boolean } = {}) {
  const { table = true, identity = true } = options;
  const { file, sqlite } = sqliteFile(
    table ? [NOTES_DDL, AUDIT_DDL] : [NOTES_DDL],
  );
  const database = Brick.Database("notes", {
    tables: table ? { notes, auditLog } : { notes },
    sqlite: file,
  });
  const service = Brick.Service("notes", {
    database,
    ...(identity && { middleware: [Caller] }),
  });
  const rows = (): any[] =>
    sqlite
      .query("select * from brick_audit order by seq")
      .all()
      .map((row: any) => ({
        ...row,
        meta: row.meta === null ? null : JSON.parse(row.meta),
      }));
  const status = () =>
    (
      sqlite.query("select status from notes").get() as
        | { status: string }
        | undefined
    )?.status;
  sqlite.run("insert into notes (body) values ('old')");
  return { database, service, rows, status, sqlite };
}

const as = (session?: string) => ({
  request: new Request("http://localhost", {
    headers: session ? { "x-session": session } : {},
  }),
});
/** A logger layer that collects what the call logs, each line as the arguments it was given. */
const spyLogs = () => {
  const lines: unknown[][] = [];
  const layer = Logger.layer([
    Logger.make(({ message }) => {
      lines.push(Array.isArray(message) ? message : [message]);
    }),
  ]);
  return { lines, layer };
};
const serve = (...services: Brick.AnyService[]) =>
  track(Brick.App({ services, requestLogging: false, docs: false }));
const run = <A, E>(
  made: ReturnType<typeof fixture>,
  effect: Effect.Effect<A, E, any>,
) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(made.database.layer)) as Effect.Effect<A, E>,
  );

function withRename(options: Parameters<typeof fixture>[0] = {}) {
  const made = fixture(options);
  const rename = made.service.action({
    name: "rename",
    input: Schema.Struct({ id: Schema.Number, body: Schema.String }),
    output: Schema.Struct({ id: Schema.Number, body: Schema.String }),
    audit: { resource: "note", record: ({ input }) => input.id },
    execute: ({ input, ctx }) =>
      Effect.gen(function* () {
        yield* ctx.db
          .update(notes)
          .set({ body: input.body })
          .where(eq(notes.id, input.id));
        return { id: input.id, body: input.body };
      }).pipe(Effect.orDie),
  });
  return { ...made, rename };
}

it("a tool and a plugin's action are recorded, with their own audit options", async () => {
  const made = fixture();
  const audit = {
    resource: "note",
    record: ({ input }: { input: { readonly id: number } }) => input.id,
  };
  const options = {
    input: Schema.Struct({ id: Schema.Number }),
    audit,
    execute: () => Effect.succeed("done"),
  };
  made.service.tool({ name: "close", http: true, ...options });
  made.service.use(
    Brick.Plugin({
      name: "@test/open",
      service: ({ routes }) => {
        routes.action({
          name: "open",
          path: "/open",
          method: "POST",
          ...options,
        });
      },
    })(),
  );
  const app = serve(made.service);
  for (const path of ["close", "open"])
    expect(
      (
        await postJson(
          app,
          `/api/notes/${path}`,
          { id: 7 },
          { "x-session": "a" },
        )
      ).status,
    ).toBe(200);
  expect(
    made.rows().map((row) => [row.action, row.resource, row.record_id]),
  ).toEqual([
    ["close", "note", "7"],
    ["open", "note", "7"],
  ]);
});

describe("a plain action is recorded", () => {
  it("over HTTP: who, what, which record, and the ids to find the request", async () => {
    const { service, rows } = withRename();
    const response = await postJson(
      serve(service),
      "/api/notes/rename",
      { id: 1, body: "new" },
      { "x-session": "u1", "x-trace-id": "tr_abc", "x-request-id": "req_abc" },
    );
    expect(response.status).toBe(200);
    expect(rows()).toEqual([
      {
        seq: 1,
        id: expect.any(String),
        at: expect.any(Number),
        service: "notes",
        action: "rename",
        resource: "note",
        record_id: "1",
        actor_id: "u1",
        actor_label: "u1@example.com",
        tenant: "acme",
        trace_id: "tr_abc",
        request_id: "req_abc",
        meta: null,
      },
    ]);
  });

  it("in process, as over HTTP", async () => {
    const made = withRename();
    await run(made, made.rename.run({ id: 1, body: "x" }, as("u2")));
    expect(made.rows()).toEqual([
      expect.objectContaining({
        action: "rename",
        record_id: "1",
        actor_id: "u2",
      }),
    ]);
  });

  it("has no resource or record unless the action says, and stores a record id that is not a string or number as JSON", async () => {
    const made = fixture();
    const ping = made.service.action({
      name: "ping",
      execute: () => Effect.succeed("pong"),
    });
    const keyed = made.service.action({
      name: "keyed",
      audit: { record: () => ({ a: 1 }) },
      execute: () => Effect.succeed("ok"),
    });
    await run(made, ping.run(undefined, as("u1")));
    await run(made, keyed.run(undefined, as("u1")));
    expect(made.rows().map((row) => [row.resource, row.record_id])).toEqual([
      [null, null],
      [null, '{"a":1}'],
    ]);
  });

  it("is not recorded when the action reads: GET, or audit: false", async () => {
    const made = fixture();
    const read = made.service.action({
      name: "read",
      method: "GET",
      execute: () => Effect.succeed("r"),
    });
    const quiet = made.service.action({
      name: "quiet",
      audit: false,
      execute: () => Effect.succeed("q"),
    });
    await run(made, read.run(undefined, as("u1")));
    await run(made, quiet.run(undefined, as("u1")));
    expect(made.rows()).toEqual([]);
  });

  it("records every method but GET", async () => {
    const made = fixture();
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const)
      made.service.action({
        name: method.toLowerCase(),
        method,
        execute: () => Effect.succeed(method),
      });
    const app = serve(made.service);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"])
      await app.handle(
        new Request(`http://localhost/api/notes/${method.toLowerCase()}`, {
          method,
          headers: { "x-session": "u1" },
        }),
      );
    expect(made.rows().map((row) => row.action)).toEqual([
      "post",
      "put",
      "patch",
      "delete",
    ]);
  });

  it("records nothing for an action that fails, is refused or is invalid", async () => {
    const made = fixture();
    spyOn(console, "error").mockImplementation(() => {});
    made.service.action({
      name: "boom",
      execute: () => Effect.die(new Error("boom")),
    });
    made.service.action({
      name: "refused",
      guard: () => Effect.fail(new Brick.Forbidden({ message: "Refused" })),
      execute: () => Effect.succeed(1),
    });
    made.service.action({
      name: "invalid",
      input: Schema.Struct({ n: Schema.Number }),
      execute: () => Effect.succeed(1),
    });
    made.service.action({
      name: "badOutput",
      output: Schema.Struct({ n: Schema.Number }),
      execute: () => Effect.succeed({ n: "x" as unknown as number }),
    });
    const app = serve(made.service);
    const headers = { "x-session": "u1" };
    expect((await postJson(app, "/api/notes/boom", {}, headers)).status).toBe(
      500,
    );
    expect(
      (await postJson(app, "/api/notes/refused", {}, headers)).status,
    ).toBe(403);
    expect(
      (await postJson(app, "/api/notes/invalid", { n: "x" }, headers)).status,
    ).toBe(400);
    expect(
      (await postJson(app, "/api/notes/bad-output", {}, headers)).status,
    ).toBe(500);
    expect(made.rows()).toEqual([]);
  });

  it("keeps the result when the audit insert fails and the logger throws", async () => {
    const made = fixture();
    made.sqlite.run("drop table brick_audit");
    const action = made.service.action({
      name: "act",
      input: Schema.Struct({}),
      output: Schema.Struct({ ok: Schema.Boolean }),
      audit: { resource: "note" },
      execute: () => Effect.succeed({ ok: true }),
    });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const layer = Logger.layer([
        Logger.make(() => {
          throw new Error("logger threw");
        }),
      ]);
      expect(
        await run(made, action.run({}, as("u1")).pipe(Effect.provide(layer))),
      ).toEqual({ ok: true });
      expect(errors.mock.calls.join()).toContain("logger threw");
    } finally {
      errors.mockRestore();
    }
  });

  it("keeps the result and logs the complete row when the audit insert fails", async () => {
    const made = fixture();
    made.sqlite.run("drop table brick_audit");
    const action = made.service.action({
      name: "act",
      input: Schema.Struct({ secret: Schema.String }),
      output: Schema.Struct({ ok: Schema.Boolean }),
      audit: { resource: "note", record: () => 7 },
      execute: () => Effect.succeed({ ok: true }),
    });
    const { lines: errors, layer } = spyLogs();
    const result = await run(
      made,
      action
        .run({ secret: "do-not-log" }, as("u1"))
        .pipe(Effect.provide(layer)),
    );
    expect(result).toEqual({ ok: true });
    expect(errors).toHaveLength(1);
    expect(errors[0]![0]).toBe(
      "audit: 'act' ran but its audit row was not written",
    );
    expect(errors[0]![1]).toMatchObject({
      action: "act",
      resource: "note",
      recordId: "7",
      actorId: "u1",
    });
    expect(JSON.stringify(errors[0]![1])).not.toContain("do-not-log");
  });

  it("logs the rest of the row, and keeps the result, when the record function throws", async () => {
    const made = fixture();
    const action = made.service.action({
      name: "act",
      audit: {
        record: () => {
          throw new Error("record failed");
        },
      },
      execute: () => Effect.succeed("done"),
    });
    const { lines: errors, layer } = spyLogs();
    expect(
      await run(
        made,
        action.run(undefined, as("u1")).pipe(Effect.provide(layer)),
      ),
    ).toBe("done");
    expect(errors).toHaveLength(1);
    expect(errors[0]![1]).toMatchObject({ action: "act", actorId: "u1" });
    expect(made.rows()).toEqual([]);
  });

  it("records anonymous calls with null actor, label and tenant", async () => {
    const made = fixture();
    const act = made.service.action({
      name: "act",
      execute: () => Effect.succeed(1),
    });
    await run(made, act.run(undefined, as()));
    expect(made.rows()).toEqual([
      expect.objectContaining({
        actor_id: null,
        actor_label: null,
        tenant: null,
      }),
    ]);
  });

  it("fails the call, before it runs, when identity is not an actor", async () => {
    const made = fixture();
    const BadIdentity = Brick.Middleware({
      provides: Session,
      resolve: () => Effect.succeed({ id: "u1" }),
      identity: () => ({ id: 7 }) as never,
    });
    let ran = false;
    const bad = Brick.Service("bad", {
      database: made.database,
      middleware: [BadIdentity],
    });
    const act = bad.action({
      name: "act",
      execute: () =>
        Effect.sync(() => {
          ran = true;
        }),
    });
    spyOn(console, "error").mockImplementation(() => {});
    const failure = await run(made, Effect.flip(act.run(undefined, as("u1"))));
    expect(failure).toMatchObject({ _tag: "InternalServerError" });
    expect(ran).toBe(false);
  });

  it("gives each nested call its own row, with one trace id", async () => {
    const made = fixture();
    const inner = made.service.action({
      name: "inner",
      execute: () => Effect.succeed("in"),
    });
    const outer = made.service.action({
      name: "outer",
      execute: ({ ctx }) => inner.run(undefined, ctx),
    });
    await run(made, outer.run(undefined, as("u1")));
    const rows = made.rows();
    expect(rows.map((row) => row.action)).toEqual(["inner", "outer"]);
    expect(new Set(rows.map((row) => row.trace_id)).size).toBe(1);
  });

  it("copies no input or output into the row", async () => {
    const made = withRename();
    await run(made, made.rename.run({ id: 1, body: "private-body" }, as("u1")));
    expect(JSON.stringify(made.rows())).not.toContain("private-body");
  });
});

describe("setActionAudit", () => {
  const touch = (made: ReturnType<typeof fixture>, method?: "GET") =>
    made.service.action({
      name: "touch",
      ...(method && { method }),
      execute: ({ ctx }) =>
        Effect.gen(function* () {
          yield* ctx.db.update(notes).set({ status: "touched" });
          return "ok";
        }).pipe(Effect.orDie),
    });
  const count = async (made: ReturnType<typeof fixture>, session?: string) => {
    await run(
      made,
      made.service.getAction("touch")!.run(undefined, as(session)),
    );
    return made.rows().length;
  };

  it('"none" leaves a write unrecorded, though it is not a GET', async () => {
    const made = fixture();
    const action = touch(made);
    expect(await count(made, "u1")).toBe(1);
    Brick.setActionAudit(action, "none");
    expect(await count(made, "u1")).toBe(1);
  });

  it('"inline" records a GET, leaves the writing to the plugin, and adds no row of its own', async () => {
    const made = fixture();
    const action = made.service.action({
      name: "touch",
      method: "GET",
      execute: ({ ctx }) => Effect.succeed(isInlineAudit(ctx)),
    });
    expect(await run(made, action.run(undefined, as("u1")))).toBe(false);
    Brick.setActionAudit(action, "inline");
    expect(await run(made, action.run(undefined, as("u1")))).toBe(true);
    // The plugin writes the row in its own transaction: the stage adds none.
    expect(made.rows()).toEqual([]);
  });

  it("does not record an action with audit: false", async () => {
    const made = fixture();
    const action = made.service.action({
      name: "touch",
      audit: false,
      execute: () => Effect.succeed("ok"),
    });
    Brick.setActionAudit(action, "inline");
    await run(made, action.run(undefined, as("u1")));
    expect(made.rows()).toEqual([]);
  });
});

describe("recordAudit", () => {
  const refund = (made: ReturnType<typeof fixture>, withTx = true) =>
    made.service.action({
      name: "refund",
      input: Schema.Struct({ id: Schema.Number }),
      execute: ({ input, ctx }) =>
        ctx.db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* tx
                .update(notes)
                .set({ status: "refunded" })
                .where(eq(notes.id, input.id));
              yield* Brick.recordAudit(
                ctx,
                {
                  resource: "note",
                  recordId: input.id,
                  meta: { reason: "late" },
                },
                withTx ? { tx } : undefined,
              );
              return "ok";
            }),
          )
          .pipe(Effect.orDie),
    });

  it("with tx is the call's record, and the automatic row is not written", async () => {
    const made = fixture();
    await run(made, refund(made).run({ id: 1 }, as("u1")));
    expect(made.rows()).toEqual([
      expect.objectContaining({
        action: "refund",
        resource: "note",
        record_id: "1",
        actor_id: "u1",
        meta: { reason: "late" },
      }),
    ]);
    expect(made.status()).toBe("refunded");
  });

  it("with tx rolls back with the transaction, and leaves the automatic row to Brick", async () => {
    const made = fixture();
    const act = made.service.action({
      name: "refund",
      execute: ({ ctx }) =>
        Effect.gen(function* () {
          yield* ctx.db
            .transaction((tx) =>
              Effect.gen(function* () {
                yield* Brick.recordAudit(
                  ctx,
                  { recordId: 1, meta: { forged: true } },
                  { tx },
                );
                return yield* Effect.fail("rolled back");
              }),
            )
            .pipe(Effect.ignore);
          return "done";
        }),
    });
    await run(made, act.run(undefined, as("u1")));
    expect(made.rows()).toEqual([
      expect.objectContaining({ action: "refund", meta: null, actor_id: "u1" }),
    ]);
  });

  it("without tx writes at once, and the automatic row is written too", async () => {
    const made = fixture();
    await run(made, refund(made, false).run({ id: 1 }, as("u1")));
    expect(made.rows().map((row) => row.meta)).toEqual([
      { reason: "late" },
      null,
    ]);
  });

  it("needs an action name where no recorded action is running, and a service with an audit table", async () => {
    const made = fixture();
    const read = made.service.action({
      name: "read",
      method: "GET",
      execute: ({ ctx }) =>
        Brick.recordAudit(ctx, { recordId: 1 }).pipe(
          Effect.as("x"),
          Effect.orDie,
        ),
    });
    const named = made.service.action({
      name: "named",
      method: "GET",
      execute: ({ ctx }) =>
        Brick.recordAudit(ctx, { action: "export", recordId: 1 }).pipe(
          Effect.as("x"),
          Effect.orDie,
        ),
    });
    const plain = fixture({ table: false, identity: false });
    const act = plain.service.action({
      name: "act",
      execute: ({ ctx }) =>
        Brick.recordAudit(ctx, { action: "x" }).pipe(
          Effect.as(1),
          Effect.orDie,
        ),
    });
    spyOn(console, "error").mockImplementation(() => {});
    expect(
      await run(made, Effect.flip(read.run(undefined, as("u1")))),
    ).toMatchObject({ _tag: "InternalServerError" });
    await run(made, named.run(undefined, as("u1")));
    expect(await run(plain, Effect.flip(act.run()))).toMatchObject({
      _tag: "InternalServerError",
    });
    expect(made.rows().map((row) => row.action)).toEqual(["export"]);
  });

  it("cannot take the outer action's name in a nested action that is not recorded", async () => {
    const made = fixture();
    const inner = made.service.action({
      name: "inner",
      method: "GET",
      execute: ({ ctx }) =>
        Brick.recordAudit(ctx, { recordId: 1 }).pipe(
          Effect.as("x"),
          Effect.orDie,
        ),
    });
    const outer = made.service.action({
      name: "outer",
      execute: ({ ctx }) =>
        Effect.flip(inner.run(undefined, ctx)).pipe(
          Effect.as("ok"),
          Effect.orDie,
        ),
    });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      await run(made, outer.run(undefined, as("u1")));
    } finally {
      log.mockRestore();
    }
    expect(made.rows().map((row) => row.action)).toEqual(["outer"]);
  });
});

describe("when a service records, and what it costs", () => {
  it("fails at build, naming the service, when it has an audit table and no identity", () => {
    expect(() => fixture({ identity: false })).toThrow(
      'Service "notes": its database holds an audit table, but no middleware of the service declares an identity',
    );
  });

  it("records nothing, and needs no identity, in a service without the table", async () => {
    const made = fixture({ table: false, identity: false });
    const act = made.service.action({
      name: "act",
      execute: () => Effect.succeed("ok"),
    });
    expect(await run(made, act.run())).toBe("ok");
  });

  it("keeps the columns 0.16 had", () => {
    expect(Object.keys(auditLog).sort()).toEqual(
      [
        "seq",
        "id",
        "at",
        "service",
        "action",
        "resource",
        "recordId",
        "actorId",
        "actorLabel",
        "tenant",
        "traceId",
        "requestId",
        "meta",
      ].sort(),
    );
  });
});

describe("webhooks", () => {
  it("records a handled delivery, and no row for a refused or failed one", async () => {
    const made = fixture();
    const hooks = Brick.Service("hooks", {
      database: made.database,
      middleware: [Caller],
    });
    let fail = false;
    webhook(hooks, {
      name: "billing",
      verify: hmacSignature({
        secret: "test-only",
        header: "x-signature",
      }),
      replay: false,
      input: Schema.Struct({ id: Schema.String }),
      audit: { resource: "invoice", record: ({ input }) => input.id },
      execute: () =>
        fail ? Effect.die(new Error("handler failed")) : Effect.void,
    });
    const app = serve(hooks);
    const deliver = (body: string, signature: string) =>
      app.handle(
        new Request("http://localhost/api/hooks/billing", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-signature": signature,
          },
          body,
        }),
      );
    const sign = (body: string) =>
      createHmac("sha256", "test-only").update(body).digest("hex");
    const body = JSON.stringify({ id: "in_1" });
    expect((await deliver(body, sign(body))).status).toBe(200);
    expect((await deliver(body, "forged")).status).toBe(401);
    fail = true;
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await deliver(body, sign(body))).status).toBe(500);
    } finally {
      error.mockRestore();
    }
    expect(
      made
        .rows()
        .map((row) => [row.action, row.resource, row.record_id, row.actor_id]),
    ).toEqual([["billing", "invoice", "in_1", null]]);
  });
});

describe("crud and the audit log", () => {
  it("refuses writes over the audit table, but allows reading it", () => {
    const { service } = fixture();
    const options = {
      name: "entry",
      table: auditLog,
      access: "public",
      fields: { seq: { read: true }, action: { read: true } },
    } as const;
    expect(() => Brick.crud(service, options)).toThrow(/over the audit table/);
    expect(() =>
      Brick.crud(service, { ...options, operations: { bulkDelete: true } }),
    ).toThrow(/over the audit table/);
    const reads = Brick.crud(service, {
      ...options,
      operations: { create: false, update: false, delete: false },
    });
    expect(Object.keys(reads).sort()).toEqual([
      "count",
      "exists",
      "findOne",
      "get",
      "list",
    ]);
  });

  it("records a write with its resource and record, and a read not at all", async () => {
    const { sqlite, service } = fixture();
    Brick.crud(service, {
      name: "note",
      table: notes,
      access: "public",
      fields: {
        id: { read: true, filter: ["eq"] },
        body: { read: true, create: true, update: true },
      },
    });
    const app = serve(service);
    // The fixture seeds row 1, so the row created here is 2.
    const base = "/api/notes/note";
    const audited = () =>
      sqlite.query("select action, resource, record_id from brick_audit").all();
    for (const path of ["query", "count", "exists", "find-one"])
      expect((await postJson(app, `${base}/${path}`)).status).toBe(200);
    expect(audited()).toEqual([]);
    expect((await postJson(app, base, { body: "x" })).status).toBe(200);
    const patch = await app.handle(
      new Request(`http://localhost${base}/2`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: { body: "y" } }),
      }),
    );
    expect(patch.status).toBe(200);
    expect(audited()).toEqual([
      { action: "note.create", resource: "note", record_id: "2" },
      { action: "note.update", resource: "note", record_id: "2" },
    ]);
  });
});

describe("crud writes record their row in their own transaction", () => {
  const withCrud = () => {
    const made = fixture();
    const api: any = Brick.crud(made.service, {
      name: "note",
      table: notes,
      // Behind the middleware, which is where the actor comes from.
      access: { guard: () => Effect.void },
      fields: {
        id: { read: true },
        body: { read: true, create: true, update: true },
      },
      operations: { bulkCreate: true, bulkUpdate: true, bulkDelete: true },
    });
    return { ...made, api };
  };
  const rowsOf = (made: ReturnType<typeof fixture>) =>
    made.rows().map((row) => `${row.action}:${row.record_id}`);

  it("records a create with the id of the new row, and each item of a bulk write with its own", async () => {
    const made = withCrud();
    await run(made, made.api.create.run({ body: "a" }, as("u1")));
    await run(
      made,
      made.api.bulkCreate.run(
        { items: [{ body: "b" }, { body: "c" }] },
        as("u1"),
      ),
    );
    await run(
      made,
      made.api.bulkUpdate.run(
        { items: [{ id: 2, data: { body: "b2" } }] },
        as("u1"),
      ),
    );
    await run(made, made.api.bulkDelete.run({ ids: [2, 3] }, as("u1")));
    expect(rowsOf(made)).toEqual([
      "note.create:2",
      "note.create:3",
      "note.create:4",
      "note.update:2",
      "note.delete:2",
      "note.delete:3",
    ]);
    expect(made.rows()[0]).toMatchObject({
      service: "notes",
      resource: "note",
      actor_id: "u1",
      tenant: "acme",
      meta: null,
    });
  });

  it("records one row per record of a bulk call made over HTTP", async () => {
    const made = withCrud();
    const app = serve(made.service);
    const response = await postJson(
      app,
      "/api/notes/note/bulk-create",
      { items: [{ body: "a" }, { body: "b" }] },
      { "x-session": "u1" },
    );
    expect(response.status).toBe(200);
    expect(rowsOf(made)).toEqual(["note.create:2", "note.create:3"]);
  });

  it("keeps neither the write nor its row when the audit insert fails", async () => {
    const made = withCrud();
    made.sqlite.run("drop table brick_audit");
    await expect(
      run(made, made.api.create.run({ body: "a" }, as("u1"))),
    ).rejects.toThrow();
    expect(made.sqlite.query("select count(*) as n from notes").get()).toEqual({
      n: 1,
    });
  });

  it("keeps no row of a write that fails before it, or of a bulk write that fails on a later item", async () => {
    const made = withCrud();
    await expect(
      run(made, made.api.update.run({ id: 99, data: { body: "x" } }, as("u1"))),
    ).rejects.toMatchObject({ _tag: "NotFound" });
    await expect(
      run(
        made,
        made.api.bulkUpdate.run(
          {
            items: [
              { id: 1, data: { body: "changed" } },
              { id: 99, data: { body: "x" } },
            ],
          },
          as("u1"),
        ),
      ),
    ).rejects.toMatchObject({ _tag: "NotFound" });
    expect(made.rows()).toEqual([]);
    expect(
      made.sqlite.query("select body from notes where id = 1").get(),
    ).toEqual({ body: "old" });
  });

  it("copies no row data into the log", async () => {
    const made = withCrud();
    await run(made, made.api.create.run({ body: "Visible" }, as("u1")));
    expect(JSON.stringify(made.rows())).not.toContain("Visible");
  });
});

describe("the committed-row check", () => {
  it("adds no second row when the check itself fails", async () => {
    const made = fixture();
    const act = made.service.action({
      name: "refund",
      execute: ({ ctx }) =>
        Effect.gen(function* () {
          yield* ctx.db.transaction((tx) =>
            Brick.recordAudit(ctx, { recordId: 1 }, { tx }),
          );
          // From here on, reads of the audit table fail.
          const real = ctx.db;
          ctx.db = new Proxy(real, {
            get: (target, key) =>
              key === "select"
                ? () => ({
                    from: () => ({
                      where: () => Effect.fail("transient read failure"),
                    }),
                  })
                : Reflect.get(target, key),
          });
          return "ok";
        }).pipe(Effect.orDie),
    });
    const { lines, layer } = spyLogs();
    await run(made, act.run(undefined, as("u1")).pipe(Effect.provide(layer)));
    expect(made.rows()).toHaveLength(1);
    expect(lines[0]![0]).toContain("could not tell whether the audit rows");
  });
});
