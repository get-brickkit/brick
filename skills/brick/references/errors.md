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

## Report failures to a tool

```ts
import * as Brick from "@brickkit/core";
declare const Sentry: {
  captureException: (error: Error, context: object) => void;
};
const orders = Brick.Service("orders");
const Reports = Brick.reportFailures(({ error, where }) =>
  Sentry.captureException(error, { tags: { ...where } }),
);
export default Brick.App({ services: [orders], layer: Reports });
```

- It gets each unexpected failure once: a 5xx of an action, a webhook, an endpoint or a plugin, and every failure of a listener (each try), a schedule, a workflow, a `background()` loop, a socket callback and a hook. A workflow of your own is reported when it ends with a defect, not with an error it declares, and a socket handler's declared error goes to the client. A raw socket with an `error` callback handles its failures there. `onError` sees HTTP requests only, so do not report with it.
- A 404, a refused input and a client that left are not reported.
- `where` has `place`, `service`, `name`, `requestId`, `traceId` and `attempt`. A plugin's middleware has `place` and the ids, and only actions, webhooks and sockets have a `service`. No request, header or body is handed over, and `Sensitive` values are replaced. An error's own message is not: write no secret in one.
- Two tools go in one call: `reportFailures(a, b)`. A second layer replaces the first.
- An error with `[ErrorReporter.ignore]: true` is logged and not reported.
- A returned Promise is not awaited. Flush the tool in a finalizer of the `layer`.
- A failure of what the tool runs, such as a storing action, is printed and not sent to it again, when the tool returns the Promise or Effect of that work. So is one of a listener of an event it emits, in the same process until it restarts; past that, skip that listener by `where.name`.
