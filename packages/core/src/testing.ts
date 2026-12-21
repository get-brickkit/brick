import { Context, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import type { AnyAction } from "./action";
import type { LayerCheck, LayerOut } from "./app-requirements";
import type { BackgroundScope } from "./background";
import type { DatabaseService } from "./db";
import type { ProcessRole } from "./role";
import { createApp, type App, type AppOptions } from "./server";

/**
 * An app under test, as a service: `yield* TestApp` gives the app and a `fetch`
 * that needs no port. Build it with `TestApp.layer`.
 */
export class TestApp extends Context.Service<
  TestApp,
  {
    readonly app: App;
    /** `fetch` against the app, without a port: `await fetch("/api/orders/ship", { method: "POST" })`, or a `Request` as the first argument. */
    readonly fetch: (
      path: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response>;
  }
>()("@brickkit/core/TestApp") {
  /**
   * The app's runtime as a layer, for tests that run in Effect. It provides
   * what `Brick.App` gives its callbacks: the services of `layer`, the databases
   * and `TestApp`. A test then runs actions directly, as `yield* ship.run(input)`,
   * with a `Layer.succeed(Actor, ...)` double for whatever the service's
   * middleware would provide. The app starts when the layer is built (so its
   * `background` work runs) and stops when the layer's scope closes, which
   * releases the layer and the databases. Request logging is off. A layer that
   * fails to build fails the layer with its own error. Secrets are not checked
   * at start (`secrets: { validate: true }` turns the check on), so a test
   * needs no production keys; a `require()` it reaches still names a missing one.
   *
   * Everything runs on a `TestClock`, the app's own fibers and the test's:
   * `background` loops, schedules, the outbox's retries, and any sleep, such as
   * a handler's `Effect.sleep("50 millis")`, which waits until the test calls
   * `TestClock.adjust`. It starts at the real time. Events are not started
   * (unless `BRICK_ROLE` is `worker`, whose `start()` starts them): deliver them
   * with `app.events.drain()`, and run what is due with
   * `app.events.schedules.drain()`, after `TestClock.adjust` or
   * `app.events.schedules.trigger(name)`. On Postgres a schedule's claim is
   * timed by the database's `now()`, which `TestClock` does not move.
   *
   * It takes the options of `Brick.App`, `actions` included. It provides the
   * services Brick always provides (the databases, `ProcessRole`,
   * `BackgroundScope`); `Events`, `AppStorage` and `Telemetry` are in the
   * context when their option is set, but not in the type: read the events as
   * `app.events`.
   *
   * @example
   * const test = Effect.gen(function* () {
   *   const shipped = yield* ship.run({ id: "o1" });
   *   expect(shipped.tracking).toBe("trk_o1");
   * }).pipe(
   *   Effect.provide(
   *     Layer.mergeAll(
   *       TestApp.layer({ services: [orders], layer: MailerTest }),
   *       Layer.succeed(Actor)({ id: "u1" }),
   *     ),
   *   ),
   * );
   * await Effect.runPromise(test);
   */
  static layer<
    const TActions extends readonly AnyAction[] = readonly AnyAction[],
    TLayer extends Layer.Layer<never, any, never> = Layer.Layer<
      never,
      any,
      never
    >,
  >(
    options: AppOptions<TActions, TLayer> & LayerCheck<TActions, TLayer> = {},
  ): Layer.Layer<
    | TestApp
    | LayerOut<TLayer>
    | DatabaseService<any>
    | ProcessRole
    | BackgroundScope,
    unknown
  > {
    return Layer.effectContext(
      Effect.gen(function* () {
        const given = options as AppOptions;
        const { app } = createApp(
          {
            requestLogging: false,
            ...given,
            // A test replaces what reads the secrets with doubles; one it reaches still fails on `require()`.
            secrets: { validate: false, ...given.secrets },
            layer: Layer.provideMerge(given.layer ?? Layer.empty, clockAtNow()),
          },
          { test: true },
        );
        yield* Effect.addFinalizer(() => Effect.promise(() => app.stop()));
        // The app's own error, not "An error occurred in Effect.tryPromise".
        yield* Effect.tryPromise({ try: () => app.start(), catch: (e) => e });
        const context = yield* Effect.tryPromise({
          try: () => app.runPromise(Effect.context<never>()),
          catch: (e) => e,
        });
        return Context.add(context, TestApp, {
          app,
          fetch: (path, init) =>
            app.handle(
              path instanceof Request
                ? new Request(path, init)
                : new Request(new URL(path, "http://localhost"), init),
            ),
        });
      }),
    ) as never;
  }
}

/** A `TestClock` that starts at the real time, so rows and `new Date()` agree until the test moves it. One per call: a layer object is built once per memo map. */
const clockAtNow = () => {
  const clock = TestClock.layer();
  return Layer.merge(
    clock,
    Layer.effectDiscard(
      Effect.flatMap(
        Effect.sync(() => Date.now()),
        TestClock.setTime,
      ),
    ).pipe(Layer.provide(clock)),
  );
};
