// Compile-time checks for typed errors: `bun run typecheck` fails when the check regresses.
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import { defineAction } from "../src";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const assert = <_T extends true>() => {};

class AlreadyShipped extends Schema.TaggedError<AlreadyShipped>()(
  "AlreadyShipped",
  { message: Schema.String, orderId: Schema.String },
  { httpApiStatus: 409 },
) {}
class OutOfStock extends Schema.TaggedError<OutOfStock>()(
  "OutOfStock",
  { message: Schema.String },
  { httpApiStatus: 422, brickCode: "SOLD_OUT" },
) {}
class Unlisted extends Schema.TaggedError<Unlisted>()(
  "Unlisted",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

const orders = Brick.Service("typed_errors");

// A declared error and a standard one are accepted, in a generator and in a plain Effect.
const ship = orders.action({
  name: "ship",
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ tracking: Schema.String }),
  errors: [AlreadyShipped, OutOfStock],
  execute: function* ({ input }) {
    if (input.id === "a")
      return yield* new AlreadyShipped({ message: "sent", orderId: input.id });
    if (input.id === "b")
      return yield* new Brick.NotFound({ message: "no order" });
    return { tracking: "trk" };
  },
});
orders.action({
  name: "plain",
  errors: [OutOfStock],
  execute: () => Effect.fail(new OutOfStock({ message: "none" })),
});

// The caller's error type is the declared errors and the standard ones.
type ShipError = Effect.Error<ReturnType<typeof ship.run>>;
assert<Equal<ShipError, AlreadyShipped | OutOfStock | Brick.StandardError>>();
// An action that declares nothing fails with the standard errors only.
const bare = orders.action({
  name: "bare",
  execute: () => Effect.fail(new Brick.Forbidden({ message: "no" })),
});
assert<Equal<Effect.Error<ReturnType<typeof bare.run>>, Brick.StandardError>>();
// `catchTag` narrows to what the action declares.
void ship
  .run({ id: "x" })
  .pipe(
    Effect.catchTag("AlreadyShipped", (error) => Effect.succeed(error.orderId)),
  );

// An error that is not declared is rejected, and the message says how to fix it.
orders.action({
  name: "undeclared",
  errors: [AlreadyShipped],
  // @ts-expect-error: Unlisted is not declared: add its class to errors: [...]
  execute: () => Effect.fail(new Unlisted({ message: "x" })),
});
orders.action({
  name: "undeclaredGenerator",
  // @ts-expect-error: no errors declared, so a generator that yields OutOfStock is rejected
  execute: function* () {
    return yield* new OutOfStock({ message: "none" });
  },
});

// An error channel of `unknown` or `any` is rejected: handle it or use Effect.orDie.
declare const untyped: Effect.Effect<number, unknown>;
orders.action({
  name: "unknownError",
  // @ts-expect-error: this handler can fail with an untyped error (E is unknown or any): handle it, or use Effect.orDie
  execute: () => untyped,
});
orders.action({
  name: "unknownErrorGenerator",
  // @ts-expect-error: this handler can fail with an untyped error (E is unknown or any): handle it, or use Effect.orDie
  execute: function* () {
    return yield* untyped;
  },
});
orders.action({
  name: "orDie",
  execute: () => untyped.pipe(Effect.orDie),
});
orders.action({
  name: "orDieGenerator",
  output: Schema.Number,
  execute: function* () {
    return yield* untyped.pipe(Effect.orDie);
  },
});

// A value that is not a tagged error class is rejected too.
orders.action({
  name: "plainError",
  // @ts-expect-error: this handler can fail with a value that is not a Schema.TaggedError instance
  execute: () => Effect.fail(new Error("boom")),
});

// `errors` takes classes: the old map of codes does not.
orders.action({
  name: "oldMap",
  // @ts-expect-error: errors is a list of classes
  errors: { TAKEN: { status: 409, message: "taken" } },
  execute: () => Effect.void,
});

// defineAction and a webhook check the same way.
declare const both: Effect.Effect<never, Brick.Conflict | Unlisted>;
defineAction({
  name: "standaloneUndeclared",
  // @ts-expect-error: Conflict is standard, but Unlisted is not declared
  execute: () => both,
});
defineAction({
  name: "standaloneDeclared",
  errors: [Unlisted],
  execute: () => Effect.fail(new Unlisted({ message: "u" })),
});
orders.webhook({
  name: "hook",
  verify: () => Effect.succeed(true),
  input: Schema.Struct({ id: Schema.String }),
  // @ts-expect-error: Unlisted is not declared: add its class to errors: [...]
  execute: () => Effect.fail(new Unlisted({ message: "u" })),
});

// Brick's own infrastructure errors need no declaring: a query, a transaction, a storage.
const items = sqliteTable("items", { id: integer("id").primaryKey() });
const stored = Brick.Service("typed_errors_db", {
  database: Brick.Database("typed_errors_db", {
    tables: { items },
    sqlite: ":memory:",
  }),
});
const query = stored.action({
  name: "query",
  execute: function* ({ ctx }) {
    return yield* ctx.db.select().from(items);
  },
});
stored.action({
  name: "transaction",
  execute: ({ ctx }) =>
    Brick.runInTransaction(ctx.db, () =>
      ctx.db.insert(items).values({ id: 1 }),
    ),
});
declare const storage: Effect.Effect<
  void,
  Brick.StorageError | Brick.StorageUnavailableError
>;
stored.action({ name: "storage", execute: () => storage });
// A caller does not see them: they answer as InternalServerError.
assert<
  Equal<Effect.Error<ReturnType<typeof query.run>>, Brick.StandardError>
>();
// A third-party error is still rejected, tagged or not.
declare const foreign: Effect.Effect<void, { readonly _tag: "PgError" }>;
stored.action({
  name: "foreign",
  // @ts-expect-error: PgError is not declared: add its class to errors: [...]
  execute: () => foreign,
});
