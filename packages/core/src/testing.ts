import { Context, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import type { AnyAction } from "./action";
import type { LayerCheck, LayerOut } from "./app-requirements";
import type { BackgroundScope } from "./background";
import type { DatabaseService } from "./db";
import type { AppEvents, ScheduleControl } from "./events/hub";
import type { ProcessRole } from "./role";
import { createApp, type App, type AppOptions } from "./server";

/** `app.events` of an app that has them, with its schedules. */
export interface TestEvents extends Omit<AppEvents, "schedules"> {
  /** The app's schedules. Reading it throws when the app has none. */
  readonly schedules: ScheduleControl;
}

/** The events of `app`, or an error that says what the app lacks. */
const eventsOf = (app: App): TestEvents => {
  const { events } = app;
  if (!events)
    throw new Error(
      "The app under test has no events: give a service in `services` a listener or a schedule, or set the `events` option",
    );
  return {
    ...events,
    get schedules() {
      if (!events.schedules)
        throw new Error(
          "The app under test has no schedules: give a service in `services` one with `service.schedule`",
        );
      return events.schedules;
    },
  };
};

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
    /**
     * `app.events`, without the check for an app that has none: `await events.drain()`,
     * `await events.schedules.trigger("nightly")`. Reading it throws when the app
     * has no listeners, no schedules and no `events` option.
     */
    readonly events: TestEvents;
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
   * fails to build fails the layer with its own error. Config is not
   * checked at start, so a test needs only what it reaches: a missing one fails
   * there, and is named. Set values with a `ConfigProvider` in `layer`, such as
   * `ConfigProvider.layer(ConfigProvider.fromEnvRecord({ STRIPE_KEY: "sk_test" }))`.
   *
   * Everything runs on a `TestClock`, the app's own fibers and the test's:
   * `background` loops, schedules, the outbox's retries, and any sleep, such as
   * a handler's `Effect.sleep("50 millis")`, which waits until the test calls
   * `TestClock.adjust`. It starts at the real time. Only the workflow engine's
   * own loops, which renew leases and look for lost runs, keep real time. Events are not started
   * (unless `BRICK_ROLE` is `worker`, whose `start()` starts them): deliver them
   * with `events.drain()` of `TestApp`, and run what is due with
   * `events.schedules.drain()`, after `TestClock.adjust` or
   * `events.schedules.trigger(name)`. On Postgres a schedule's claim is
   * timed by the database's `now()`, which `TestClock` does not move.
   *
   * It takes the options of `Brick.App`, `actions` included. It provides the
   * services Brick always provides (the databases, `ProcessRole`,
   * `BackgroundScope`); `Events`, `AppStorage` and `Telemetry` are in the
   * context when their option is set, but not in the type: read the events as
   * `events` of `TestApp`.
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
        const { app } = createApp(
          {
            requestLogging: false,
            ...options,
            layer: Layer.provideMerge(
              options.layer ?? Layer.empty,
              clockAtNow(),
            ),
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
        const test: Omit<TestApp["Service"], "events"> = {
          app,
          fetch: (path, init) =>
            app.handle(
              path instanceof Request
                ? new Request(path, init)
                : new Request(new URL(path, "http://localhost"), init),
            ),
        };
        // Not enumerable, so spreading the service of an app without events does not throw.
        return Context.add(
          context,
          TestApp,
          Object.defineProperty(test, "events", {
            get: () => eventsOf(app),
          }) as TestApp["Service"],
        );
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
      Effect.suspend(() => TestClock.setTime(Date.now())),
    ).pipe(Layer.provide(clock)),
  );
};
