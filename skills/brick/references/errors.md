# Errors

Docs: `https://www.brickkit.dev/docs/errors.md`, `/docs/reference/errors.md` (the error JSON), `/docs/reference/wire-format.md`

```ts title="src/shop.ts"
import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";

class CardDeclined extends Schema.TaggedError<CardDeclined>()(
  "CardDeclined",
  { message: Schema.String, reason: Schema.String },
  { httpApiStatus: 402 },
) {}

declare const provider: {
  readonly charge: (cents: number) => Effect.Effect<string, unknown>;
};

const shop = Brick.Service("shop");

export const pay = shop.action({
  name: "pay",
  public: true,
  input: Schema.Struct({ cents: Schema.Int }),
  output: Schema.Struct({ chargeId: Schema.String }),
  errors: [CardDeclined],
  execute: function* ({ input }) {
    if (input.cents <= 0)
      return yield* new Brick.BadRequest({ message: "Nothing to pay" });
    const chargeId = yield* provider
      .charge(input.cents)
      .pipe(
        Effect.mapError(
          (error) =>
            new CardDeclined({ message: "Declined", reason: String(error) }),
        ),
      );
    return { chargeId };
  },
});

// A caller handles one case by its tag.
export const payOrSkip = (cents: number) =>
  pay
    .run({ cents })
    .pipe(Effect.catchTag("CardDeclined", () => Effect.succeed(null)));
```

- An error is a class: a `Schema.TaggedError` with an `httpApiStatus` annotation from 400 to 599.
- List the class in `errors: [CardDeclined]`. Fail with `return yield* new CardDeclined({ ... })`.
- The standard errors need no declaring: `BadRequest`, `ValidationError`, `Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `RateLimited` and `InternalServerError`. Import them from `@brickkit/core`. All but `ValidationError`, which Brick raises for input, take `{ message?, details? }`.
- Any other failure of `execute` is a type error.
- Brick's own infrastructure errors need no declaring and answer 500. They are those of a database query, `runInTransaction`, file storage, the rate-limit store and the outbox.
- A library that fails with `unknown` needs `Effect.mapError` to a declared error, or `Effect.orDie`. A defect answers 500 and is logged.
- The wire `code` is the tag in SCREAMING_SNAKE_CASE: `CARD_DECLINED`. A `brickCode` annotation overrides it.
- The wire `details` are the error's other fields.
- `run` fails with the union of the declared and the standard errors, so `Effect.catchTag` is checked.
- Never throw. A thrown value is not typed.
- A thrown value keeps its status only when it is a `Schema.TaggedError` with an `httpApiStatus`, which the standard errors are, or extends `BrickError` (`super({ code, status, message })`). Anything else answers 500 `INTERNAL_SERVER_ERROR`, even when it carries `status` and `code`.
- There is no `error` helper, `error.CODE()`, `defineError` or `errors: { CODE: ... }` map.
- In a test, read `status`, `code` and `details` with `toWireError(error)`: see `testing.md`.
