// Compile-time checks of what `crud` hooks receive: `bun run typecheck` fails when one regresses.
import { and, eq, sql } from "drizzle-orm";
import {
  integer as pgInteger,
  jsonb,
  pgTable,
  serial,
  text as pgText,
  timestamp,
} from "drizzle-orm/pg-core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Schema } from "effect";
import * as Brick from "../src";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const assert = <_T extends true>() => {};
type RunOf<T extends { run: (...args: never[]) => unknown }> = ReturnType<
  T["run"]
>;

class Actor extends Context.Service<Actor, { id: string }>()("hooks/Actor") {}
class Full extends Schema.TaggedError<Full>()(
  "Full",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

const boards = sqliteTable("hook_boards", {
  id: integer("id").primaryKey(),
  ownerId: text("owner_id").notNull(),
  posts: integer("posts").notNull().default(0),
});
const posts = sqliteTable("hook_posts", {
  id: integer("id").primaryKey(),
  boardId: integer("board_id").notNull(),
  title: text("title").notNull(),
  note: text("note"),
  authorId: text("author_id").notNull(),
  at: integer("at", { mode: "timestamp" }).notNull(),
  editedAt: integer("edited_at", { mode: "timestamp" }),
  version: integer("version").notNull().default(1),
  meta: text("meta", { mode: "json" }),
  settings: text("settings", { mode: "json" }).notNull().default({}),
});
const file = Brick.Database("hooks", {
  sqlite: ":memory:",
  tables: { boards, posts },
});
const service = Brick.Service("hooks", { database: file });

const post = Brick.crud(service, {
  name: "post",
  table: posts,
  access: "public",
  operations: { bulkCreate: true, bulkDelete: true },
  fields: {
    id: { read: true },
    boardId: { read: true, create: true },
    title: { read: true, create: true, update: true },
    note: { read: true, create: true },
  },
  hooks: {
    beforeCreate: function* ({ data, tx }) {
      // What the caller must send is there; what it may leave out may be undefined.
      assert<Equal<typeof data.boardId, number>>();
      assert<Equal<typeof data.note, string | null | undefined>>();
      const [board] = yield* tx
        .select({ id: boards.id })
        .from(boards)
        .where(eq(boards.id, data.boardId));
      assert<Equal<typeof board, { id: number }>>();
      if (!board) return yield* new Brick.NotFound({ message: "No board" });
      if (board.id === 3) return yield* new Full({ message: "Full" });
      // A hook also sets the columns no caller may write.
      data.authorId = (yield* Actor).id;
      data.at = new Date();
      data.editedAt = new Date().toISOString();
      // @ts-expect-error the table has no such column
      data.owner = "u1";
      // @ts-expect-error the column holds text
      data.authorId = 1;
      // @ts-expect-error the table has no such column
      yield* tx.insert(boards).values({ ownerId: "u1", name: "x" });
    },
    afterCreate: ({ row, tx }) => {
      assert<Equal<typeof row, typeof posts.$inferSelect>>();
      return tx
        .update(boards)
        .set({ posts: sql`${boards.posts} + 1` })
        .where(eq(boards.id, row.boardId));
    },
    beforeUpdate: ({ id, data, tx }) => {
      assert<Equal<typeof id, number>>();
      assert<Equal<typeof data.title, string | undefined>>();
      data.version = sql`${posts.version} + 1`;
      return tx
        .select()
        .from(posts)
        .where(and(eq(posts.id, id)));
    },
    afterDelete: ({ id, tx }) => tx.delete(boards).where(eq(boards.id, id)),
    afterCommit: ({ id, row }) => {
      assert<Equal<typeof id, number>>();
      return Effect.log(id, row?.title);
    },
  },
});

// A query on `tx` needs nothing more than the service's database.
type Db = Effect.Services<typeof file.Database>;
assert<Equal<Effect.Services<RunOf<typeof post.create>>, Actor | Db>>();
assert<Equal<Effect.Services<RunOf<typeof post.delete>>, Actor | Db>>();
// The errors of an operation's hooks are errors of the operation, its bulk form included.
type Failure<T extends { run: (...args: never[]) => unknown }> = Effect.Error<
  RunOf<T>
>;
assert<Equal<Failure<typeof post.create>, Full | Brick.StandardError>>();
assert<Equal<Failure<typeof post.bulkCreate>, Full | Brick.StandardError>>();
assert<Equal<Failure<typeof post.update>, Brick.StandardError>>();
assert<Equal<Failure<typeof post.delete>, Brick.StandardError>>();
assert<Equal<Failure<typeof post.bulkDelete>, Brick.StandardError>>();
assert<Equal<Failure<typeof post.list>, Brick.StandardError>>();

// The same on Postgres.
const orders = pgTable("hook_orders", {
  id: serial("id").primaryKey(),
  total: pgInteger("total").notNull(),
  tags: jsonb("tags").notNull(),
  ownerId: pgText("owner_id").notNull(),
  at: timestamp("at").notNull(),
});
const shop = Brick.Database("shop", {
  postgres: "postgres://x",
  tables: { orders },
});
const order = Brick.crud(Brick.Service("shop", { database: shop }), {
  name: "order",
  table: orders,
  id: orders.id,
  access: "public",
  fields: {
    total: { read: true, create: true },
    tags: { create: true, schema: Schema.Array(Schema.String) },
    at: { read: true, create: true },
  },
  hooks: {
    beforeCreate: function* ({ data, tx }) {
      assert<Equal<typeof data.tags, readonly string[]>>();
      // The caller's date arrives as JSON; a hook may set a `Date`.
      assert<Equal<typeof data.at, string | Date>>();
      data.ownerId = "u1";
      // `for("update")` is Postgres's alone.
      const rows = yield* tx
        .select({ total: orders.total })
        .from(orders)
        .for("update");
      assert<Equal<typeof rows, { total: number }[]>>();
      // @ts-expect-error the transaction has no `$client`
      void tx.$client;
    },
  },
});
assert<
  Equal<
    Effect.Services<RunOf<typeof order.create>>,
    Effect.Services<typeof shop.Database>
  >
>();

// Hooks declared apart, for any table, still fit.
const stamp = ({ data }: { data: Record<string, unknown> }) =>
  Effect.sync(() => void (data.authorId = "u1"));
const shared: Brick.CrudHooks = {
  beforeCreate: ({ data, tx }) => {
    data.anything = 1;
    return tx.anything();
  },
};
const fields = { title: { create: true } } as const;
// A `scrub` or `resolve` with a parameter hides `fields` from the hooks: every column may be undefined.
void Brick.crud(service, {
  name: "scrubbed",
  table: posts,
  access: "public",
  fields: {
    boardId: { read: true, create: true },
    title: {
      read: true,
      create: true,
      scrub: ({ value }) => Effect.succeed(String(value)),
    },
  },
  hooks: {
    beforeCreate: ({ data, tx }) => {
      data.authorId = "u1";
      // @ts-expect-error the table has no such column
      data.owner = "u1";
      return tx.select().from(boards).where(eq(boards.id, data.boardId!));
    },
  },
});
void Brick.crud(service, {
  name: "stamped",
  table: posts,
  access: "public",
  fields,
  hooks: { beforeCreate: stamp, beforeUpdate: stamp },
});
void Brick.crud(service, {
  name: "shared",
  table: posts,
  access: "public",
  fields,
  hooks: shared,
});

// A column that is nullable or has a default may be left out, also when its field has a `schema`.
const Meta = Schema.Struct({ a: Schema.Number });
void Brick.crud(service, {
  name: "schemas",
  table: posts,
  access: "public",
  fields: {
    title: { create: true, schema: Schema.Trim },
    meta: { create: true, schema: Meta },
    settings: { create: true, schema: Meta },
  },
  hooks: {
    beforeCreate: ({ data }) => {
      assert<Equal<typeof data.title, string>>();
      assert<Equal<typeof data.meta, { readonly a: number } | undefined>>();
      assert<Equal<typeof data.settings, { readonly a: number } | undefined>>();
      return Effect.void;
    },
  },
});

// Without hooks, or with hooks that say nothing of their errors, a write fails with the standard errors only.
const factory = (column: string): Brick.CrudHooks => ({
  beforeCreate: ({ data }) => Effect.sync(() => void (data[column] = "u1")),
});
const base = { table: posts, access: "public", fields } as const;
const plain = Brick.crud(service, { ...base, name: "plain" });
const typed = Brick.crud(service, { ...base, name: "typed", hooks: shared });
const spread = Brick.crud(service, {
  ...base,
  name: "spread",
  hooks: { ...shared },
});
const made = Brick.crud(service, {
  ...base,
  name: "made",
  hooks: factory("authorId"),
});
type WriteFailure<T extends typeof plain> =
  | Failure<T["create"]>
  | Failure<T["update"]>
  | Failure<T["delete"]>;
assert<Equal<WriteFailure<typeof plain>, Brick.StandardError>>();
assert<Equal<WriteFailure<typeof typed>, Brick.StandardError>>();
assert<Equal<WriteFailure<typeof spread>, Brick.StandardError>>();
assert<Equal<WriteFailure<typeof made>, Brick.StandardError>>();
// So an action may call them without declaring an error.
service.action({
  name: "addPost",
  execute: function* () {
    yield* typed.create.run({ title: "a" });
    return yield* plain.create.run({ title: "a" });
  },
});
