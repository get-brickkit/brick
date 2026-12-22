import { expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Layer, Schema } from "effect";
import * as Brick from "../src";
import { effectTestApp, postJson, track } from "./helpers";

const notes = sqliteTable("notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  body: text("body").notNull(),
});

const database = Brick.Database("notes", {
  tables: { notes },
  sqlite: ":memory:",
});

const migrate = Layer.effectDiscard(
  Effect.flatMap(database.Database, (db) =>
    db.run(
      sql`create table notes (id integer primary key autoincrement, body text not null)`,
    ),
  ),
).pipe(Layer.provide(database.layer));

function notesService() {
  const service = Brick.Service("notes", { database });
  const add = service.action({
    name: "add",
    input: Schema.Struct({ body: Schema.String }),
    output: Schema.Struct({ id: Schema.Number, body: Schema.String }),
    execute: ({ input, ctx }) =>
      Effect.gen(function* () {
        const [row] = yield* ctx.db.insert(notes).values(input).returning();
        return row!;
      }).pipe(Effect.orDie),
  });
  const read = service.action({
    name: "read",
    method: "GET",
    input: Schema.Struct({ id: Schema.NumberFromString }),
    output: Schema.Struct({ id: Schema.Number, body: Schema.String }),
    execute: ({ input, ctx }) =>
      Effect.gen(function* () {
        const [row] = yield* ctx.db
          .select()
          .from(notes)
          .where(eq(notes.id, input.id))
          .pipe(Effect.orDie);
        return row ?? (yield* new Brick.NotFound({ message: "No such note" }));
      }),
  });
  return { service, add, read };
}

it("reads and writes a drizzle table through ctx.db", async () => {
  const { service } = notesService();
  const app = track(
    Brick.App({ services: [service], layer: migrate, requestLogging: false }),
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
  const { app, fetch, cleanup } = await effectTestApp({
    services: [service],
    layer: migrate,
  });
  // Stops the app even when an assertion below fails.
  track(app);
  expect(app.definition.routes).toHaveLength(3);
  await fetch("/api/notes/probe", { method: "POST", body: "{}" });
  const post = (body: string) =>
    fetch("/api/notes/add", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body }),
    });
  await post("a");
  const second = await post("b");
  expect(await second.json()).toEqual({ id: 2, body: "b" });
  const query = () =>
    Effect.runPromise(Effect.result(connection!.run(sql`select 1`)));
  expect((await query())._tag).toBe("Success");
  await cleanup();
  expect((await query())._tag).toBe("Failure");
});

it("fails with a typed error naming the package when a driver is not installed", async () => {
  // A fresh process: in this one another test may have loaded the driver already.
  const child = Bun.spawn(
    [process.execPath, `${import.meta.dir}/fixtures/missing-driver.ts`],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const out = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  const result = JSON.parse(out.trim().split("\n").at(-1)!);
  expect(result.exit).toBe("Failure");
  expect(result.message).toContain("@effect/sql-pg");
});

it("has the client on the database and none on a transaction, whose queries it joins", async () => {
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* database.Database;
      const { $client } = db;
      yield* $client`create table notes (id integer primary key, body text)`;
      const count = Effect.map(
        $client<{ n: number }>`select count(*) as n from notes`,
        ([row]) => row!.n,
      );
      let within = 0;
      let onTx = true;
      yield* Effect.exit(
        Brick.runInTransaction(db, (tx) =>
          Effect.gen(function* () {
            onTx = "$client" in tx;
            yield* $client`insert into notes (body) values (${"a"})`;
            within = yield* count;
            return yield* Effect.fail("undo");
          }),
        ),
      );
      return { onTx, within, after: yield* count };
    }).pipe(Effect.provide(database.layer), Effect.scoped),
  );
  expect(seen).toEqual({ onTx: false, within: 1, after: 0 });
});
