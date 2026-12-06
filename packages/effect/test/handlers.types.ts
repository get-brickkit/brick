// Compile-time checks for generator handlers: `bun run typecheck` fails when an inference regresses.
import { Context, Effect, Schema } from "effect";
import { defineAction, defineService, defineTool } from "../src";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const assert = <_T extends true>() => {};

class Mailer extends Context.Service<
  Mailer,
  { send: (to: string) => Effect.Effect<void> }
>()("test/Mailer") {}
class Clock2 extends Context.Service<Clock2, { now: Effect.Effect<number> }>()(
  "test/Clock2",
) {}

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

// input, ctx and the result are inferred with no type arguments.
const create = service.action({
  name: "create",
  input: Schema.Struct({ title: Schema.String, amount: Schema.Number }),
  output: Schema.Struct({ id: Schema.String }),
  errors: [Taken],
  // oxlint-disable-next-line require-yield
  authorize: function* ({ ctx }) {
    return ctx.user !== null;
  },
  execute: function* ({ input, ctx }) {
    assert<
      Equal<typeof input, { readonly title: string; readonly amount: number }>
    >();
    assert<Equal<typeof ctx.user, { id: string }>>();
    assert<Equal<typeof ctx.origin, string>>();
    if (input.amount < 0)
      return yield* new Taken({ message: "x", details: { any: 1 } });
    const mailer = yield* Mailer;
    yield* mailer.send(input.title);
    return { id: input.title };
  },
});
declare const created: Effect.Success<ReturnType<typeof create.run>>;
assert<Equal<typeof created, { readonly id: string }>>();
// What a generator yields becomes what the action requires.
declare const createRequires: Effect.Services<ReturnType<typeof create.run>>;
assert<Equal<typeof createRequires, Mailer>>();

// A generator that yields an undeclared error is rejected.
service.action({
  name: "undeclared",
  // @ts-expect-error only the standard and declared errors may fail an action
  execute: function* () {
    return yield* new Missing({ message: "x" });
  },
});

// Every service a generator yields is required, authorize's included.
const both = service.action({
  name: "both",
  authorize: function* () {
    const clock = yield* Clock2;
    return (yield* clock.now) > 0;
  },
  execute: function* () {
    const mailer = yield* Mailer;
    yield* mailer.send("a");
    return "sent";
  },
});
declare const bothRequires: Effect.Services<ReturnType<typeof both.run>>;
assert<Equal<typeof bothRequires, Mailer | Clock2>>();

// A generator that yields nothing needs nothing and keeps its result type.
const plain = service.action({
  name: "plain",
  input: Schema.Struct({ n: Schema.Number }),
  // oxlint-disable-next-line require-yield
  execute: function* ({ input }) {
    return input.n + 1;
  },
});
declare const plainResult: Effect.Success<ReturnType<typeof plain.run>>;
assert<Equal<typeof plainResult, number>>();
declare const plainRequires: Effect.Services<ReturnType<typeof plain.run>>;
assert<Equal<typeof plainRequires, never>>();

// The Effect form still infers as before.
const effect = service.action({
  name: "effect",
  input: Schema.Struct({ n: Schema.Number }),
  execute: ({ input }) =>
    Effect.flatMap(Mailer, (mailer) => mailer.send("a")).pipe(
      Effect.as(input.n),
    ),
});
declare const effectRequires: Effect.Services<ReturnType<typeof effect.run>>;
assert<Equal<typeof effectRequires, Mailer>>();

// The result is still checked against the output schema.
service.action({
  name: "wrong",
  output: Schema.Struct({ id: Schema.String }),
  // @ts-expect-error id is a string
  execute: function* () {
    yield* Effect.void;
    return { id: 1 };
  },
});

// Known limit, the Effect form's too: a literal in a result widens, so it needs `as const` or `satisfies`.
const Kind = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("a") }),
  Schema.Struct({ kind: Schema.Literal("b") }),
]);
service.action({
  name: "widened",
  output: Kind,
  // @ts-expect-error `kind` widens to string in a generator
  execute: function* () {
    yield* Effect.void;
    return { kind: "a" };
  },
});
service.action({
  name: "asConst",
  output: Kind,
  execute: function* () {
    yield* Effect.void;
    return { kind: "a" } as const;
  },
});
service.action({
  name: "satisfies",
  output: Kind,
  execute: function* () {
    yield* Effect.void;
    return { kind: "a" } satisfies typeof Kind.Type;
  },
});

// A standalone action, a tool and a webhook take generators too.
const standalone = defineAction({
  name: "standalone",
  input: Schema.Struct({ n: Schema.Number }),
  execute: function* ({ input }) {
    const mailer = yield* Mailer;
    yield* mailer.send(String(input.n));
    return input.n;
  },
});
declare const standaloneResult: Effect.Success<
  ReturnType<typeof standalone.run>
>;
assert<Equal<typeof standaloneResult, number>>();
const tool = defineTool({
  name: "tool",
  input: Schema.Struct({ message: Schema.String }),
  output: Schema.String,
  execute: function* ({ input }) {
    yield* Effect.log(input.message);
    return `Echo: ${input.message}`;
  },
});
declare const toolRequires: Effect.Services<ReturnType<typeof tool.run>>;
assert<Equal<typeof toolRequires, never>>();

// A callback that is neither an Effect nor a generator is rejected.
service.action({
  name: "neither",
  // @ts-expect-error a plain value is not an Effect
  execute: () => 1,
});
