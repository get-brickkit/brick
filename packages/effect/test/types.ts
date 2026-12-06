// Compile-time checks: `bun run typecheck` fails when an inference regresses.
import { Effect, Schema } from "effect";
import { NotFound, defineDatabase, defineService } from "../src";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const assert = <_T extends true>() => {};

const service = defineService("typed", {
  context: ({ request }) => Effect.succeed({ origin: request.url }),
  identity: ({ origin }) => Effect.succeed(origin ? { id: "u" } : null),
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
  authorize: ({ ctx }) => Effect.succeed(ctx.user !== null),
  execute: ({ input, ctx }) => {
    assert<
      Equal<typeof input, { readonly title: string; readonly amount: number }>
    >();
    assert<Equal<typeof ctx.user, { id: string }>>();
    assert<Equal<typeof ctx.origin, string>>();
    return Effect.gen(function* () {
      if (input.amount < 0)
        return yield* new Taken({ message: "x", details: { any: 1 } });
      if (input.amount === 0) return yield* new NotFound();
      return { id: input.title };
    });
  },
});

service.action({
  name: "undeclared",
  // @ts-expect-error only the standard and declared errors may fail an action
  execute: () => Effect.fail(new Missing({ message: "x" })),
});

// run takes the schema's type and returns the output's.
void action.run({ title: "a", amount: 1 });
// @ts-expect-error the input is required
void action.run();
// @ts-expect-error amount is a number
void action.run({ title: "a", amount: "1" });
declare const result: Effect.Success<ReturnType<typeof action.run>>;
assert<Equal<typeof result, { readonly id: string }>>();

// Without authorize, ctx.user keeps its null.
const open = service.action({
  name: "open",
  execute: ({ ctx, input }) => {
    assert<Equal<typeof ctx.user, { id: string } | null>>();
    assert<Equal<typeof input, undefined>>();
    return Effect.succeed(ctx.origin);
  },
});
declare const openResult: Effect.Success<ReturnType<typeof open.run>>;
assert<Equal<typeof openResult, string>>();
void open.run();

// The result type comes from execute when there is no output schema.
const inferred = service.action({
  name: "inferred",
  execute: () => Effect.succeed({ n: 1 }),
});
declare const inferredResult: Effect.Success<ReturnType<typeof inferred.run>>;
assert<Equal<typeof inferredResult, { n: number }>>();

// With a database, ctx.db is the drizzle database, and running needs its service.
const database = defineDatabase({ tables: {}, sqlite: ":memory:" });
const withDb = defineService("db", { database });
const readDb = withDb.action({
  name: "read",
  execute: ({ ctx }) => Effect.succeed(typeof ctx.db.select),
});
declare const needs: Effect.Services<ReturnType<typeof readDb.run>>;
assert<Equal<[needs: typeof needs] extends [never] ? true : false, false>>();
declare const needsNothing: Effect.Services<ReturnType<typeof inferred.run>>;
assert<Equal<typeof needsNothing, never>>();
