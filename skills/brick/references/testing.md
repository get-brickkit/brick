# Testing

Docs: `https://www.brickkit.dev/docs/testing.md`, `/docs/guides/test-an-action.md`, `/docs/guides/test-with-a-fake-clock.md`, `/docs/guides/test-against-postgres.md`

`SKILL.md` has a test of an action with a database and an actor, and `schedules.md` a test of a schedule. This one replaces a service, reads a failure and sends a request:

```ts title="src/greet.test.ts"
import * as Brick from "@brickkit/core";
import { TestApp } from "@brickkit/core/testing";
import { expect, it } from "bun:test";
import { Context, Effect, Layer, Schema } from "effect";

class Names extends Context.Service<
  Names,
  { readonly find: (id: string) => Effect.Effect<string | undefined> }
>()("app/Names") {}
const people = Brick.Service("people", { uses: [Names] });
const greet = people.action({
  name: "greet",
  public: true,
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ text: Schema.String }),
  execute: function* ({ input }) {
    const name = yield* (yield* Names).find(input.id);
    if (!name) return yield* new Brick.NotFound({ message: "Nobody" });
    return { text: `Hello ${name}` };
  },
});

const NamesTest = Layer.succeed(Names)({
  find: (id) => Effect.succeed(id === "1" ? "Ada" : undefined),
});
const app = TestApp.layer({ services: [people], layer: NamesTest });

it("greets, and answers 404 for nobody", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* greet.run({ id: "1" })).toEqual({ text: "Hello Ada" });

      const error = yield* Effect.flip(greet.run({ id: "2" }));
      expect(Brick.toWireError(error)).toMatchObject({
        status: 404,
        code: "NOT_FOUND",
      });

      const { fetch } = yield* TestApp;
      const response = yield* Effect.promise(() =>
        fetch("/api/people/greet", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "2" }),
        }),
      );
      expect(response.status).toBe(404);
    }).pipe(Effect.provide(app)),
  ));
```

## Build the app

- `TestApp.layer({ services, layer })` from `@brickkit/core/testing` runs the app as a layer. It provides your layer's services, the databases and `TestApp`.
- `yield* TestApp` gives `{ app, fetch, events }`. `fetch` needs no port.
- Merge `Layer.succeed(Actor)({ id: "u1" })` in for what the service's middleware provides. `run` needs it.
- Use `Brick.Database(name, { tables, sqlite: ":memory:" })`, with `syncSchema(database)` in the test's layer.
- `fetch` has no client address, so a `per: "ip"` limit never counts. Pass `clientIp: () => "203.0.113.1"` to `TestApp.layer` to test one.
- `run` takes decoded input and skips the schema's transforms, such as a trim or a `NumberFromString`. Test those with `fetch`: see `actions.md`.
- Import the generated manifest (`import "../_brick/services.gen"`) or the action files. Without them, no route is registered and every one answers 404.
- `TestApp.layer` does not check `uses` or the config. `actions: [ship, cancel]`, a literal array, makes the compiler check the layer.
- There is no `createTestApp`.

## Read a failure

- `action.run` fails with the error itself, not with the wire JSON. `Effect.flip` turns it into a value.
- Read `status`, `code` and `details` with `toWireError(error)` from `@brickkit/core`. `NotFound` and the other standard classes keep their status in an annotation, so `error.status` is `undefined`.
- A thrown value that is not a failure arrives as `InternalServerError`.

## The clock and the events

- The app and the test share one `TestClock`, which starts at the real time. `TestClock.adjust` from `effect/testing` moves `background` loops, schedules, outbox retries and every sleep, also a handler's own `Effect.sleep` and a run's `DurableClock`. The workflow engine renews leases and looks for lost runs in real time.
- Events are not started in a test, unless `BRICK_ROLE` is `worker`. Set `events: { dispatch: { timer: false } }`, so that only your `drain()` delivers.
- `events.drain()` delivers the events that are due.
- `events.schedules.drain()` runs the schedules that are due, and `events.schedules.trigger(name)` makes one due.
- On Postgres, a schedule's claim is timed by the database's `now()`, which `TestClock` does not move.
- `fetch` cannot open a socket. Use `app.listen(0)`.
