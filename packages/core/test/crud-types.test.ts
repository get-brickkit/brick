import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer, ManagedRuntime, Schema } from "effect";
import { crud, defineDatabase, defineService } from "../src";

const posts = sqliteTable("typed_posts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  body: text("body"),
  secret: text("secret"),
});

class Mailer extends Context.Service<Mailer, { sent: string[] }>()(
  "test/Mailer",
) {}

const database = defineDatabase({ tables: { posts }, sqlite: ":memory:" });
const migrate = Layer.effectDiscard(
  Effect.flatMap(database.Database, (db) =>
    db.run(
      sql`create table typed_posts (id integer primary key autoincrement, title text not null, body text, secret text)`,
    ),
  ),
).pipe(Layer.provide(database.layer));
const mailer = Layer.succeed(Mailer)({ sent: [] });

test("the actions are typed by the table and the field policies", async () => {
  const service = defineService("typed", { database });
  const api = crud(service, {
    name: "post",
    table: posts,
    id: posts.id,
    access: "public",
    fields: {
      id: { read: true, filter: ["eq", "in"] },
      title: { read: true, create: true, update: true, sort: true },
      body: {
        read: true,
        create: true,
        scrub: ({ value }) => Effect.succeed(String(value).length),
      },
      tags: {
        read: true,
        schema: Schema.Array(Schema.String),
        resolve: ({ rows }) => Effect.succeed(rows.map(() => ["t"])),
      },
    },
    hooks: {
      afterCommit: ({ row }) =>
        Effect.gen(function* () {
          const { sent } = yield* Mailer;
          sent.push(String(row?.title));
        }),
    },
  });
  const program = Effect.gen(function* () {
    const created = yield* api.create.run({ title: "Hi", body: "four" });
    const title: string = created.title;
    const body: number = created.body;
    const listed = yield* api.list.run({
      select: ["title"],
      include: ["tags"],
      where: { field: "id", op: "in", value: [created.id] },
      orderBy: [{ field: "title", direction: "asc" }],
    });
    const first = listed.items[0]!;
    const tags: readonly string[] = first.tags;
    // @ts-expect-error `body` was not selected
    void first.body;
    // @ts-expect-error `secret` has no policy
    void created.secret;
    // @ts-expect-error `title` has no filter
    api.count.run({ where: { field: "title", op: "eq", value: "x" } });
    // @ts-expect-error `create` takes only the fields that allow it
    api.create.run({ title: "x", id: 1 });
    // @ts-expect-error bulk operations are off unless `operations` turns them on
    void api.bulkCreate;
    const got = yield* api.get.run({ id: created.id, include: ["tags"] });
    return { title, body, tags, got: got.tags, total: listed.total };
  });
  // The afterCommit hook needs `Mailer`: running without it does not type-check.
  const unprovided = () =>
    // @ts-expect-error missing `Mailer`
    Effect.runPromise(program.pipe(Effect.provide(database.layer)));
  expect(typeof unprovided).toBe("function");
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(database.layer, migrate, mailer),
  );
  try {
    expect(await runtime.runPromise(program)).toEqual({
      title: "Hi",
      body: 4,
      tags: ["t"],
      got: ["t"],
      total: undefined,
    });
    const { sent } = await runtime.runPromise(
      Effect.gen(function* () {
        return yield* Mailer;
      }),
    );
    expect(sent).toEqual(["Hi"]);
  } finally {
    await runtime.dispose();
  }
});
