import { expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Layer, Schema } from "effect";
import { brick, defineDatabase, defineService } from "../src";
import { createTestApp } from "../src/testing";
import { postJson, track } from "./helpers";

const notes = sqliteTable("notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  body: text("body").notNull(),
});

const database = defineDatabase({ tables: { notes }, sqlite: ":memory:" });

const migrate = Layer.effectDiscard(
  Effect.flatMap(database.Database, (db) =>
    db.run(
      sql`create table notes (id integer primary key autoincrement, body text not null)`,
    ),
  ),
).pipe(Layer.provide(database.layer));

function notesService() {
  const service = defineService("notes", { database });
  const add = service.action({
    name: "add",
    input: Schema.Struct({ body: Schema.String }),
    output: Schema.Struct({ id: Schema.Number, body: Schema.String }),
    execute: ({ input, ctx }) =>
      Effect.gen(function* () {
        const [row] = yield* ctx.db.insert(notes).values(input).returning();
        return row!;
      }),
  });
  const read = service.action({
    name: "read",
    method: "GET",
    input: Schema.Struct({ id: Schema.NumberFromString }),
    output: Schema.Struct({ id: Schema.Number, body: Schema.String }),
    execute: ({ input, ctx, error }) =>
      Effect.gen(function* () {
        const [row] = yield* ctx.db
          .select()
          .from(notes)
          .where(eq(notes.id, input.id));
        return row ?? (yield* error.NOT_FOUND("No such note"));
      }),
  });
  return { service, add, read };
}

it("reads and writes a drizzle table through ctx.db", async () => {
  const { service } = notesService();
  const app = track(
    brick({ services: [service], layer: migrate, requestLogging: false }),
  );
  const created = await postJson(app, "/api/notes/add", { body: "hello" });
  expect(created.status).toBe(200);
  expect(await created.json()).toEqual({ id: 1, body: "hello" });
  const found = await app.handle(
    new Request("http://localhost/api/notes/read?id=1"),
  );
  expect(await found.json()).toEqual({ id: 1, body: "hello" });
  const missing = await app.handle(
    new Request("http://localhost/api/notes/read?id=7"),
  );
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({
    code: "NOT_FOUND",
    message: "No such note",
  });
});

it("runs an action in-process against the database layer", async () => {
  const { add, read } = notesService();
  const program = Effect.gen(function* () {
    yield* add.run({ body: "in process" });
    return yield* read.run({ id: 1 });
  }).pipe(Effect.provide(Layer.merge(database.layer, migrate)));
  expect(await Effect.runPromise(program)).toEqual({
    id: 1,
    body: "in process",
  });
});

it("shares one connection per app, closed when it stops", async () => {
  const { service } = notesService();
  let connection:
    | { run: (query: any) => Effect.Effect<unknown, any> }
    | undefined;
  service.action({
    name: "probe",
    output: Schema.Struct({ ok: Schema.Boolean }),
    execute: ({ ctx }) =>
      Effect.sync(() => {
        connection = ctx.db;
        return { ok: true };
      }),
  });
  const { app, fetch, cleanup } = createTestApp({
    services: [service],
    layer: migrate,
  });
  // Stops the app even when an assertion below fails.
  track(app);
  expect(app.definition.routes).toHaveLength(3);
  await fetch("/api/notes/probe", { method: "POST", body: "{}" });
  await fetch("/api/notes/add", {
    method: "POST",
    body: JSON.stringify({ body: "a" }),
  });
  const second = await fetch("/api/notes/add", {
    method: "POST",
    body: JSON.stringify({ body: "b" }),
  });
  expect(await second.json()).toEqual({ id: 2, body: "b" });
  const query = () =>
    Effect.runPromise(Effect.result(connection!.run(sql`select 1`)));
  expect((await query())._tag).toBe("Success");
  await cleanup();
  expect((await query())._tag).toBe("Failure");
});

it("fails with a typed error naming the package when a driver is not installed", async () => {
  // Resolution of the driver fails, as it does when the package is not installed.
  Bun.plugin({
    name: "hide-sql-pg",
    setup: (build) => {
      build.onResolve({ filter: /^@effect\/sql-pg\/PgClient$/ }, () => {
        throw new Error("Cannot find module '@effect/sql-pg/PgClient'");
      });
    },
  });
  try {
    const exit = await Effect.runPromiseExit(
      Layer.build(
        defineDatabase({ tables: { notes }, postgres: "postgres://x/y" }).layer,
      ).pipe(Effect.scoped),
    );
    expect(exit._tag).toBe("Failure");
    const failure =
      exit._tag === "Failure"
        ? exit.cause.reasons.find((reason) => reason._tag === "Fail")
        : undefined;
    expect(failure).toBeDefined();
    expect(String((failure as { error: Error }).error.message)).toContain(
      "@effect/sql-pg",
    );
  } finally {
    Bun.plugin.clearAll();
  }
});
