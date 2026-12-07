import { Context, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import type { AnyAction } from "./action";
import type { Infrastructure, LayerCheck, LayerOut } from "./app-requirements";
import { brick, type BrickApp, type BrickOptions } from "./server";
import type { AnyService } from "./service";

/**
 * An app under test, as a service: `yield* TestApp` gives the app and a `fetch`
 * that needs no port. Build it with `TestApp.layer`.
 */
export class TestApp extends Context.Service<
  TestApp,
  {
    readonly app: BrickApp;
    /** `fetch` against the app, without a port: `await fetch("/api/orders/ship", { method: "POST" })`, or a `Request` as the first argument. */
    readonly fetch: (
      path: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response>;
  }
>()("@brickkit/effect/TestApp") {
  /**
   * The app's runtime as a layer, for tests that run in Effect. It provides
   * what `brick` gives its callbacks: the services of `layer`, the databases
   * and `TestApp`. A test then runs actions directly, as `yield* ship.run(input)`,
   * with a `Layer.succeed(Actor, ...)` double for whatever the service's
   * middleware would provide. The app starts when the layer is built (so its
   * `background` work runs) and stops when the layer's scope closes, which
   * releases the layer and the databases. Request logging is off.
   *
   * The layer runs on a `TestClock`, which it provides: `TestClock.adjust` moves
   * the time of `background` loops and of every sleep in the test. Events are
   * not started: deliver them with `app.events.drain()`, and run a schedule with
   * `app.events.schedules.trigger(name)`. (A schedule's due time is the wall
   * clock's, which `TestClock` does not move.)
   *
   * It takes the options of `brick`, `actions` included.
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
    TServices extends readonly AnyService[] = readonly AnyService[],
    TActions extends readonly AnyAction[] = readonly AnyAction[],
    TLayer extends Layer.Layer<never, any, never> = Layer.Layer<
      never,
      any,
      never
    >,
  >(
    options: BrickOptions<TServices, TActions, TLayer> &
      LayerCheck<TServices, TActions, TLayer> = {},
  ): Layer.Layer<TestApp | LayerOut<TLayer> | Infrastructure, unknown> {
    return Layer.effectContext(
      Effect.gen(function* () {
        const given = options as BrickOptions;
        const app = brick({
          requestLogging: false,
          ...given,
          layer: Layer.provideMerge(
            given.layer ?? Layer.empty,
            TestClock.layer(),
          ),
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => app.stop()));
        yield* Effect.tryPromise(() => app.start());
        const context = yield* Effect.tryPromise(() =>
          app.runPromise(Effect.context<never>()),
        );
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
