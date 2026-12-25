# CRUD, resources and commands

Docs: `https://www.brickkit.dev/docs/resources-and-crud.md`, `/docs/guards.md`, `/docs/relations.md`, `/docs/guides/paginate-results.md`

```ts title="src/notes.ts"
import * as Brick from "@brickkit/core";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Schema } from "effect";

const notes = sqliteTable("notes", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  title: text("title").notNull(),
  status: text("status").notNull().default("draft"),
  ownerId: text("owner_id").notNull(),
});

class Actor extends Context.Service<Actor, { id: string }>()("app/Actor") {}
const Authenticated = Brick.Middleware({
  provides: Actor,
  // A demo check. Look up a session here.
  resolve: ({ request }) =>
    request.headers.get("authorization") === "Bearer demo"
      ? Effect.succeed({ id: "u1" })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
});
const service = Brick.Service("notes", {
  database: Brick.Database("notes", { sqlite: "./app.db", tables: { notes } }),
  middleware: [Authenticated],
});

/** The caller's own notes. */
const own = function* () {
  return eq(notes.ownerId, (yield* Actor).id);
};

// Before the crud of the same name.
const resource = service.resource({ name: "note", table: notes });

export const note = Brick.crud(service, {
  name: "note",
  table: notes,
  access: {
    guard: () => Effect.void, // any signed-in caller
    scope: function* ({ operation }) {
      return operation === "create" ? undefined : yield* own();
    },
  },
  fields: {
    id: { read: true, filter: ["eq"] },
    title: { read: true, create: true, update: true, sort: true },
    status: { read: true },
  },
  hooks: {
    beforeCreate: function* ({ data }) {
      data.ownerId = (yield* Actor).id;
    },
  },
});

class AlreadyPublished extends Schema.TaggedError<AlreadyPublished>()(
  "AlreadyPublished",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

// POST /api/notes/note/:id/publish
export const publish = resource.command("publish", {
  input: Schema.Struct({}),
  output: Schema.Struct({ id: Schema.String, status: Schema.String }),
  errors: [AlreadyPublished],
  access: { scope: own },
  decide: (row) =>
    row.status === "published"
      ? new AlreadyPublished({ message: "Already published" })
      : { set: { status: "published" } },
});
```

## `access` denies by default

- `access` is required on `crud`: `"public"`, or `{ guard, scope }`.
- `guard` fails to refuse. Without a `guard`, every call answers 403.
- `scope` returns a SQL condition that every statement of the call carries. A caller gets 404 for a row outside it. Both may `yield* Actor`.
- **A scope cannot limit a create.** A condition returned for `operation === "create"` answers 403 "Row-scoped creation requires an explicit create policy". Return `undefined` for it, and set the owner in `beforeCreate`, as above.
- `access: "public"` opens every operation and skips the middleware.

## Fields and operations

- `crud` registers `list`, `get`, `create`, `update`, `delete`, `findOne`, `count` and `exists`. The bulk writes exist only when `operations` turns them on: `operations: { bulkCreate: true, delete: false }`.
- Each `fields` entry opts in to `read`, `create`, `update`, `filter` and `sort`. A column without an entry is invisible. Keep these permissions when you change a resource.
- A `Sensitive` field cannot be `read`, `filter` or `sort`.
- `rateLimit` takes one limit or a list for every operation, or a map by operation name: `{ create: { per: "ip", max: 10, windowMs: 60_000 } }`. An empty `{}` throws.

## Call it

```ts title="src/calls.ts"
import { Effect } from "effect";
import { note } from "./notes";

export const rename = Effect.gen(function* () {
  const { items } = yield* note.list.run({
    where: { field: "id", op: "eq", value: "n1" }, // or { and: [...] }, { or: [...] }
    orderBy: [{ field: "title", direction: "asc" }],
    limit: 20,
  });
  for (const { id } of items)
    yield* note.update.run({ id, data: { title: "Renamed" } });
});
```

- A field's option is `filter`, and a call takes `where`. `where` accepts only the operators that the field's `filter` lists.
- `list` returns `{ items, limit, offset }`, with `total` when you pass `includeTotal: true`. `create` takes the fields at the top level, and `update` takes `{ id, data }`.
- The typed client takes the same shapes: `api.notes.note.update({ id, data })`.

## Hooks

- Hooks run in the write's transaction. One that fails rolls the write back.
- `data` holds the fields that a caller may send, plus the columns that only a hook sets, such as `data.ownerId`.
- `tx` is the service's database in the transaction, so `yield* tx.select()` needs no cast.
- `afterCommit` runs after the commit, for work outside the database.

## Record actions

- `service.resource({ name, table, children? })` declares a resource. To add actions beside a `crud`, declare it first, with the same `name` and `table`. After the `crud`, it throws a duplicate name.
- `resource.action({ name, record: true, access, input, execute })` works on one row, at `POST /api/<service>/<resource>/:id/<action>`. `id` joins the input and `row` reaches `execute`.
- A row that is missing, or that the caller cannot see, answers 404 before `execute` runs.

## Commands

- `resource.command(name, { access, input, errors, load, decide })` is a state change with rules.
- `decide(row, input)` is pure and synchronous. To reject, it returns an instance of a class from `errors`. To accept, it returns `{ set, children, emit }`.
- Brick writes the changes and the events in one transaction.
- `publish.decide(row, input)` runs the rules in a unit test without a database.

## `access` has two shapes

- `crud` takes `access: { guard, scope }`, with the guard inside.
- A record action and a command take `access: "public"` or `access: { scope }`, and `guard` and `public` beside it, as an action does. A `guard` inside `access` is for `crud()` only: here it throws. `access` is required on them too.
