# Services and actions

Docs: `https://www.brickkit.dev/docs/services-and-actions.md`, `/docs/input-and-output.md`, `/docs/sensitive-fields.md`

```ts title="src/library.ts"
import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";

const Loan = Schema.Struct({
  bookId: Schema.String,
  days: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  from: Schema.Date,
  note: Schema.optional(Schema.String),
});

export const library = Brick.Service("library");

// POST /api/library/lend-book
export const lendBook = library.action({
  name: "lendBook",
  public: true, // no middleware on this service: see auth.md
  status: 201,
  input: Loan,
  output: Schema.Struct({
    bookId: Schema.String,
    kind: Schema.Literal("loan"),
  }),
  execute: function* ({ input }) {
    yield* Effect.log(`lent for ${input.days} days`);
    return { bookId: input.bookId, kind: "loan" } as const;
  },
});
```

## Callbacks

- Every callback is a generator function or returns an Effect. This covers `execute`, `guard`, `resolve`, CRUD `scope` and hooks, listeners, schedules, webhooks, socket handlers, tools and patches.
- Brick runs a generator under `Effect.fn`, with one span per call.
- `yield*` every Effect. One you drop never runs, and `brick lint` reports it.
- Never `await` or `throw` inside a callback.
- With nothing to `yield*`, write `() => Effect.succeed(x)`. A generator without `yield` fails the `require-yield` lint rule.
- TypeScript widens a literal that a generator returns. Write `as const` or `satisfies typeof Output.Type`.
- `ctx.db` is the service's database. `ctx.request`, `ctx.traceId` and `ctx.requestId` describe the call. There is no `ctx.user` and no `ctx.logger`.

## Input and output

- Schemas come from `effect/Schema` (`Schema` of `effect`), not from `t`: `Schema.Struct`, `Schema.optional`, `Schema.Literals(["a", "b"])`, `Schema.Int.check(...)`, `Schema.Json`, `Schema.Date`.
- `typeof X.Type` is the decoded type.
- Declare `input` and `output` on every action. The `action-schemas` lint rule wants both, also `input: Schema.Struct({})` on a record action. An action whose every result is a `Response` has no `output`.
- Input is decoded and output is encoded, so a `Date` travels as an ISO string.
- Output fields that the schema does not name are dropped.
- An unknown input key answers 400. `strict: false` drops unknown keys. `strict: "deep"` rejects them in nested objects too.
- `method` is `POST` unless set. `GET` and `DELETE` read the input from the query string.
- Path parameters join the input by name, as strings. Use `Schema.NumberFromString` for a number.
- A successful call answers 200. `status: 201`, or any other 2xx, changes it, and OpenAPI documents it. `204` and `205` answer without a body.
- An action without an `output` may return a `Response`, which is answered as it is, whatever `status` says. With an `output`, a `Response` fails the check and answers 500. When the lint rule does not see that every result is a `Response`, make `execute` a generator that ends with `const response: Response = yield* ...; return response;`.
- The generated client reads only JSON and plain text. For an event stream, it waits for the whole body and then throws `BrickTransportError: Unparsable response body`. Call such an action with `fetch`, or with `EventSource` when it is a `GET`.
- `Sensitive(schema)` marks a secret in the output. Brick removes the field unless `reveal` allows it, so make the field `Schema.optionalKey`. A mark inside a `Map`, `Set` or `Option`, or on a record's keys, removes the whole container: return an array of rows to remove only the field.
- A `Sensitive` value of the input or output is `[REDACTED]` in the call's logs, errors and traces, also when it sits in a `Map` (keys too), `Set`, `Option`, `Redacted`, `URL`, `Date`, bytes or a record's keys. Register a secret that `execute` loads with `yield* Brick.redact(value)`. Socket events and event payloads refuse a mark at startup, and a workflow stores its payload and result in clear. The audit log's `recordId` and `meta`, a `console.log`, and a part or a reformatted copy of a secret are not redacted.
- `UploadedFile` fields make the input a form. See `files.md`.

## Call or read another service

```ts title="src/reminders.ts"
import * as Brick from "@brickkit/core";
import { Schema } from "effect";
import { lendBook } from "./library";

const reminders = Brick.Service("reminders");

export const lendAgain = reminders.action({
  name: "lendAgain",
  public: true,
  input: Schema.Struct({ bookId: Schema.String }),
  output: Schema.Struct({ kind: Schema.String }),
  execute: function* ({ input, ctx }) {
    return yield* lendBook.run(
      { bookId: input.bookId, days: 7, from: new Date() },
      ctx,
    );
  },
});
```

- Import the other service's action and `yield*` its `run(input, ctx)`. The compiler checks the reference.
- A service never imports another service's table, even in one database. `brick lint` (`no-cross-service-tables`) always reports it as an error.
- When no action returns the data you need, add one to the service that owns the table. Or listen to its events and keep your own copy.
- `useService(service, { from })` gives each action as a method, without importing the action modules.
- The caller's actor crosses when the target's middleware provides the same service. Without a request, provide an actor: see `auth.md`.
- `run` takes the decoded input, a `Date` and not a string, and skips the schema's transforms. A schema that lowercases an email does so over HTTP and not in `run`. Normalize in `execute` when both paths need it.
- `action.run` is an Effect. Outside an app, provide the layer with `Effect.provide`.

## Logs

- Log with `yield* Effect.log(...)`, `Effect.logWarning` or `Effect.logError` from any callback.
- Brick's `brickLogger` prints `[LEVEL] message` and adds the call's `requestId` and `traceId`. It also sends the line to the dashboard while one runs.

## A file registers its definitions when it is imported

- Import every module that defines actions, listeners or schedules before `Brick.App(...)`, `brick gen client` or `brick info`. The generated manifest does it: see `cli.md`.
- A module that nothing imports registers nothing, and its route answers 404.
- `Brick.App` without `services` serves every service in the global registry. Tests clear it with `resetGlobalRegistry()`.
