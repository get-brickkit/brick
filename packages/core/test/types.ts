// Compile-time checks: `bun run typecheck` fails when an inference regresses.
import { Context, Effect, Schema } from "effect";
import * as Brick from "../src";
import { assert, type Equal } from "./type-assert";

class Actor extends Context.Service<Actor, { id: string }>()("types/Actor") {}
class Origin extends Context.Service<Origin, { url: string }>()(
  "types/Origin",
) {}
const Authenticated = Brick.Middleware({
  provides: Actor,
  error: Brick.Unauthorized,
  resolve: ({ request }) =>
    request.url
      ? Effect.succeed({ id: "u" })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
});
const FromRequest = Brick.Middleware({
  provides: Origin,
  resolve: ({ request }) => Effect.succeed({ url: request.url }),
});
const service = Brick.Service("typed", {
  middleware: [Authenticated, FromRequest],
});

class Taken extends Schema.TaggedError<Taken>()(
  "Taken",
  { message: Schema.String, details: Schema.optional(Schema.Unknown) },
  { httpApiStatus: 409 },
) {}
class Missing extends Schema.TaggedError<Missing>()(
  "Missing",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

const action = service.action({
  name: "create",
  input: Schema.Struct({ title: Schema.String, amount: Schema.Number }),
  output: Schema.Struct({ id: Schema.String }),
  errors: [Taken],
  guard: () => Effect.void,
  execute: ({ input }) => {
    assert<
      Equal<typeof input, { readonly title: string; readonly amount: number }>
    >();
    return Effect.gen(function* () {
      const actor = yield* Actor;
      const origin = yield* Origin;
      assert<Equal<typeof actor, { id: string }>>();
      assert<Equal<typeof origin, { url: string }>>();
      if (input.amount < 0)
        return yield* new Taken({ message: "x", details: { any: 1 } });
      if (input.amount === 0) return yield* new Brick.NotFound();
      return { id: input.title };
    });
  },
});

service.action({
  name: "undeclared",
  // @ts-expect-error only the standard and declared errors may fail an action
  execute: () => Effect.fail(new Missing({ message: "x" })),
});
service.action({
  name: "guarded",
  // @ts-expect-error nor a guard
  guard: () => Effect.fail(new Missing({ message: "x" })),
  execute: () => Effect.void,
});

// run takes the schema's type and returns the output's, and needs what the middleware provides.
declare const createRequires: Effect.Services<ReturnType<typeof action.run>>;
assert<Equal<typeof createRequires, Actor | Origin>>();
void action.run({ title: "a", amount: 1 });
// @ts-expect-error the input is required
void action.run();
// @ts-expect-error amount is a number
void action.run({ title: "a", amount: "1" });
declare const result: Effect.Success<ReturnType<typeof action.run>>;
assert<Equal<typeof result, { readonly id: string }>>();

// A public action skips the middleware: it cannot read the actor, and running it needs none.
const open = service.action({
  name: "open",
  public: true,
  execute: ({ ctx, input }) => {
    assert<Equal<typeof input, undefined>>();
    return Effect.succeed(ctx.request.url);
  },
});
declare const openResult: Effect.Success<ReturnType<typeof open.run>>;
assert<Equal<typeof openResult, string>>();
declare const openRequires: Effect.Services<ReturnType<typeof open.run>>;
assert<Equal<typeof openRequires, never>>();
// @ts-expect-error a public action has no Actor
service.action({
  name: "peek",
  public: true,
  execute: () => Actor.use((actor) => Effect.succeed(actor.id)),
});

// The result type comes from execute when there is no output schema.
const inferred = service.action({
  name: "inferred",
  execute: () => Effect.succeed({ n: 1 }),
});
declare const inferredResult: Effect.Success<ReturnType<typeof inferred.run>>;
assert<Equal<typeof inferredResult, { n: number }>>();

// With a database, ctx.db is the drizzle database, and running needs its service.
const database = Brick.Database("db", { tables: {}, sqlite: ":memory:" });
const withDb = Brick.Service("db", { database });
const readDb = withDb.action({
  name: "read",
  execute: ({ ctx }) => Effect.succeed(typeof ctx.db.select),
});
declare const needs: Effect.Services<ReturnType<typeof readDb.run>>;
assert<Equal<[needs: typeof needs] extends [never] ? true : false, false>>();
const bare = Brick.Service("bare").action({
  name: "bare",
  execute: () => Effect.succeed(1),
});
declare const needsNothing: Effect.Services<ReturnType<typeof bare.run>>;
assert<Equal<typeof needsNothing, never>>();
