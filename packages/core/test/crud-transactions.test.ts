import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Logger } from "effect";
import {
  BadRequest,
  Unauthorized,
  type AnyMiddleware,
  crud,
  generateOpenApiSpec,
  defineMiddleware,
} from "../src";
import { json, sqliteFixture } from "./crud-helpers";

const records = sqliteTable("records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  owner: text("owner"),
});
const audit = sqliteTable("audit", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  note: text("note").notNull(),
});
const ddl = [
  "create table records (id integer primary key autoincrement, name text not null unique, owner text)",
  "create table audit (id integer primary key autoincrement, note text not null)",
];

class Actor extends Context.Service<Actor, { id: string }>()("test/Actor") {}
/** Resolves the caller from the `x-user` header. */
const Signed = defineMiddleware({
  provides: Actor,
  error: Unauthorized,
  resolve: ({ request }) => {
    const id = request.headers.get("x-user");
    return id
      ? Effect.succeed({ id })
      : Effect.fail(new Unauthorized({ message: "Sign in" }));
  },
});
const as = (id: string) => ({
  request: new Request("http://x", { headers: { "x-user": id } }),
});

function fixture(options: Record<string, unknown> = {}) {
  const { middleware, ...crudOptions } = options as {
    middleware?: readonly AnyMiddleware[];
  };
  const base = sqliteFixture(
    { records, audit },
    ddl,
    middleware && { middleware },
  );
  const notes: any = crud(base.service, {
    name: "note",
    table: audit,
    access: "public",
    fields: { id: { read: true }, note: { read: true, create: true } },
    // A hook makes the nested create open its own (joined) transaction.
    hooks: { beforeCreate: () => Effect.void },
  });
  const resource: any = crud(base.service, {
    name: "record",
    table: records,
    access: "public",
    fields: {
      id: { read: true },
      name: { read: true, create: true, update: true },
    },
    operations: { bulkCreate: true, bulkUpdate: true, bulkDelete: true },
    ...crudOptions,
  } as any);
  const names = async () =>
    (await base.db((db) => db.select().from(records))).map(
      (row: any) => row.name,
    );
  const notesWritten = async () =>
    (await base.db((db) => db.select().from(audit))).map(
      (row: any) => row.note,
    );
  return { ...base, notes, resource, names, notesWritten };
}

test("hooks write other tables in the operation's transaction", async () => {
  const committed: unknown[] = [];
  const f: ReturnType<typeof fixture> = fixture({
    hooks: {
      afterCreate: ({ row, ctx }: any) =>
        Effect.gen(function* () {
          // A crud call inside the hook joins the open transaction.
          yield* f.notes.create.run({ note: `created ${row.name}` }, ctx);
          if (row.name === "bad") return yield* Effect.die("hook failed");
        }),
      afterUpdate: ({ tx }: any) =>
        tx.insert(audit).values({ note: "updated" }),
      beforeDelete: ({ tx }: any) =>
        tx.insert(audit).values({ note: "deleting" }),
      afterCommit: ({ operation, id, row }: any) =>
        Effect.gen(function* () {
          // Runs once the write is visible outside the transaction.
          committed.push([
            operation,
            id,
            row?.name,
            (yield* Effect.promise(f.names)).length,
          ]);
        }),
    },
  });
  expect(await f.run(f.resource.create.run({ name: "a" }))).toEqual({
    id: 1,
    name: "a",
  });
  expect(await f.notesWritten()).toEqual(["created a"]);
  // An unexpected hook error is a 500, and nothing it touched is kept.
  expect(await f.fails(f.resource.create.run({ name: "bad" }))).toMatchObject({
    status: 500,
  });
  expect(await f.names()).toEqual(["a"]);
  expect(await f.notesWritten()).toEqual(["created a"]);

  await f.run(f.resource.update.run({ id: 1, data: { name: "b" } }));
  await f.run(f.resource.delete.run({ id: 1 }));
  expect(await f.notesWritten()).toEqual(["created a", "updated", "deleting"]);
  expect(committed).toEqual([
    ["create", 1, "a", 1],
    ["update", 1, "b", 1],
    ["delete", 1, undefined, 0],
  ]);
});

test("a failing before hook or write fires no afterCommit and keeps nothing", async () => {
  const committed: string[] = [];
  const f = fixture({
    hooks: {
      beforeUpdate: ({ tx, data }: any) =>
        Effect.gen(function* () {
          yield* tx.insert(audit).values({ note: "before" });
          if (data.name === "refused")
            yield* new BadRequest({ message: "refused" });
        }),
      afterCommit: ({ operation }: any) =>
        Effect.sync(() => void committed.push(operation)),
    },
  });
  await f.db((db) => db.insert(records).values({ name: "a" }));
  await f.db((db) => db.insert(records).values({ name: "taken" }));
  expect(
    await f.fails(f.resource.update.run({ id: 1, data: { name: "refused" } })),
  ).toMatchObject({ code: "BAD_REQUEST" });
  expect(
    await f.fails(f.resource.update.run({ id: 1, data: { name: "taken" } })),
  ).toMatchObject({ code: "CONFLICT" });
  expect(await f.names()).toEqual(["a", "taken"]);
  expect(await f.notesWritten()).toEqual([]);
  expect(committed).toEqual([]);
});

test("an afterCommit failure is logged and does not fail the committed write", async () => {
  const logged: unknown[] = [];
  const f = fixture({
    hooks: {
      afterCommit: () => Effect.fail(new Error("cache down")),
    },
  });
  const logs = Logger.layer([
    Logger.make(({ message }) => void logged.push(message)),
  ]);
  expect(
    await f.run(
      f.resource.create.run({ name: "a" }).pipe(Effect.provide(logs)),
    ),
  ).toEqual({ id: 1, name: "a" });
  expect(await f.names()).toEqual(["a"]);
  expect(logged).toHaveLength(1);
});

test("inside the caller's transaction, afterCommit waits for its commit", async () => {
  const committed: unknown[] = [];
  const f = fixture({
    hooks: {
      afterCommit: ({ id }: any) => Effect.sync(() => void committed.push(id)),
    },
  });
  const save = (name: string, children: string[]) =>
    f.run(
      Effect.flatMap(f.database.Database, (db: any) =>
        db.transaction(() =>
          Effect.gen(function* () {
            const parent = yield* f.resource.create.run({ name });
            for (const note of children)
              yield* f.notes.create.run({ note: `${parent.id}:${note}` });
            expect(committed).toEqual([]);
            return parent;
          }),
        ),
      ),
    );
  await save("a", ["x", "y"]);
  expect(committed).toEqual([1]);
  // A failing parent keeps no children, and fires no afterCommit.
  await expect(save("a", ["z"])).rejects.toMatchObject({ _tag: "Conflict" });
  expect(await f.names()).toEqual(["a"]);
  expect(await f.notesWritten()).toEqual(["1:x", "1:y"]);
  expect(committed).toEqual([1]);
});

test("bulk create writes every item in one transaction, hooks per row", async () => {
  const calls: string[] = [];
  const f: ReturnType<typeof fixture> = fixture({
    hooks: {
      beforeCreate: ({ data }: any) =>
        Effect.sync(() => {
          data.name = String(data.name).trim();
          calls.push(`before ${data.name}`);
        }),
      afterCreate: ({ row }: any) =>
        Effect.sync(() => void calls.push(`after ${row.name}`)),
      afterCommit: ({ row }: any) =>
        Effect.gen(function* () {
          calls.push(
            `commit ${row?.name} seen=${(yield* Effect.promise(f.names)).length}`,
          );
        }),
    },
  });
  expect(
    await f.run(
      f.resource.bulkCreate.run({ items: [{ name: " a " }, { name: "b" }] }),
    ),
  ).toEqual({
    items: [
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ],
  });
  expect(calls).toEqual([
    "before a",
    "after a",
    "before b",
    "after b",
    "commit a seen=2",
    "commit b seen=2",
  ]);
});

test("a bulk failure rolls the whole batch back and names the item", async () => {
  const committed: unknown[] = [];
  const f = fixture({
    hooks: {
      afterCreate: ({ tx, row }: any) =>
        tx.insert(audit).values({ note: `child of ${row.name}` }),
      afterCommit: ({ id }: any) => Effect.sync(() => void committed.push(id)),
    },
  });
  await f.db((db) => db.insert(records).values({ name: "taken" }));
  const failure = await f.fails(
    f.resource.bulkCreate.run({
      items: [{ name: "a" }, { name: "taken" }, { name: "c" }],
    }),
  );
  expect(failure).toMatchObject({
    code: "CONFLICT",
    status: 409,
    message: "Item 1: Resource already exists",
    details: { index: 1, code: "CONFLICT" },
  });
  expect(await f.names()).toEqual(["taken"]);
  expect(await f.notesWritten()).toEqual([]);
  expect(committed).toEqual([]);

  await f.db((db) => db.insert(records).values({ name: "b" }));
  expect(
    await f.fails(
      f.resource.bulkUpdate.run({
        items: [
          { id: 2, data: { name: "b2" } },
          { id: 99, data: { name: "gone" } },
        ],
      }),
    ),
  ).toMatchObject({ code: "NOT_FOUND", details: { index: 1 } });
  expect(
    await f.fails(f.resource.bulkDelete.run({ ids: [1, 99] })),
  ).toMatchObject({ code: "NOT_FOUND", details: { index: 1 } });
  expect(await f.names()).toEqual(["taken", "b"]);
});

test("bulk update and delete apply scope and guard to every row", async () => {
  const authorized: unknown[] = [];
  const f = fixture({
    middleware: [Signed],
    fields: {
      id: { read: true },
      name: { read: true, create: true, update: true },
    },
    access: {
      guard: ({ operation, input }: any) =>
        Effect.sync(() => void authorized.push([operation, input])),
      scope: function* () {
        const actor = yield* Actor;
        return eq(records.owner, actor.id);
      },
    },
  });
  await f.db((db) =>
    db.insert(records).values([
      { name: "mine", owner: "me" },
      { name: "theirs", owner: "them" },
      { name: "mine too", owner: "me" },
    ]),
  );
  const ctx = as("me");
  // A row outside the scope fails like a missing one; nothing is changed.
  expect(
    await f.fails(
      f.resource.bulkUpdate.run(
        {
          items: [
            { id: 1, data: { name: "edited" } },
            { id: 2, data: { name: "stolen" } },
          ],
        },
        ctx,
      ),
    ),
  ).toMatchObject({
    code: "NOT_FOUND",
    message: "Item 1: Resource not found",
  });
  expect(
    await f.fails(f.resource.bulkDelete.run({ ids: [3, 2] }, ctx)),
  ).toMatchObject({ code: "NOT_FOUND", details: { index: 1 } });
  expect(await f.names()).toEqual(["mine", "theirs", "mine too"]);

  expect(await f.run(f.resource.bulkDelete.run({ ids: [1, 3] }, ctx))).toEqual({
    count: 2,
  });
  expect(await f.names()).toEqual(["theirs"]);
  // guard sees the single-row operation and input for each item.
  expect(authorized.slice(-2)).toEqual([
    ["delete", { id: 1 }],
    ["delete", { id: 3 }],
  ]);
  expect(authorized[0]).toEqual([
    "update",
    { id: 1, data: { name: "edited" } },
  ]);
  // Bulk create is refused under a row scope, as create is.
  expect(
    await f.fails(f.resource.bulkCreate.run({ items: [{ name: "x" }] }, ctx)),
  ).toMatchObject({ code: "FORBIDDEN", details: { index: 0 } });
});

test("bulk input reuses the single-row schemas and the batch limit", async () => {
  const f = fixture({ maxBatchSize: 2 });
  for (const input of [
    { items: [] },
    { items: [{ name: "a" }, { name: "b" }, { name: "c" }] },
    { items: [{ name: "a", owner: "hidden" }] },
  ])
    expect(await f.fails(f.resource.bulkCreate.run(input))).toMatchObject({
      status: 400,
    });
  expect(
    await f.fails(
      f.resource.bulkUpdate.run({ items: [{ id: 1, data: { id: 5 } }] }),
    ),
  ).toMatchObject({ status: 400 });
  expect(
    await f.fails(f.resource.bulkDelete.run({ ids: [1, 1] })),
  ).toMatchObject({ status: 400 });
  expect(await f.names()).toEqual([]);
  expect(() => fixture({ maxBatchSize: 0 })).toThrow(
    "Invalid CRUD maxBatchSize",
  );
});

test("bulk operations are off unless enabled", () => {
  const f = fixture({ operations: {} });
  expect("bulkCreate" in f.resource).toBe(false);
  expect(typeof f.resource.create.run).toBe("function");
  const spec = generateOpenApiSpec({ services: [f.service] });
  expect(Object.keys(spec.paths)).not.toContain(
    `/api/${f.service.name}/record/bulk-create`,
  );
});

test("bulk operations run over HTTP", async () => {
  const f = fixture();
  const app = f.app();
  const base = `/api/${f.service.name}/record`;
  const call = async (method: string, path: string, body: unknown) =>
    (await json(app, method, `${base}${path}`, body)).json();
  expect(
    await call("POST", "/bulk-create", {
      items: [{ name: "a" }, { name: "b" }],
    }),
  ).toEqual({
    items: [
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ],
  });
  expect(
    await call("POST", "/bulk-update", {
      items: [{ id: 2, data: { name: "c" } }],
    }),
  ).toEqual({ items: [{ id: 2, name: "c" }] });
  expect(await call("POST", "/bulk-delete", { ids: [1, 2] })).toEqual({
    count: 2,
  });
  const failed = await json(app, "POST", `${base}/bulk-delete`, { ids: [7] });
  expect(failed.status).toBe(404);
  expect(await failed.json()).toMatchObject({
    code: "NOT_FOUND",
    message: "Item 0: Resource not found",
    details: { index: 0 },
  });
});
