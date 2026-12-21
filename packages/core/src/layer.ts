import { Cause, Context, Effect, Layer, Scope, Tracer } from "effect";
import { HttpRouter } from "effect/http";
import type { AnyAction } from "./action";
import type { Infrastructure, NeededFromHost } from "./app-requirements";
import { Events } from "./events/hub";
import { Execution } from "./events/execution";
import type { EventsOptions } from "./events/types";
import {
  createApp,
  type BrickApp,
  type BrickOptions,
  type HostedApp,
} from "./server";
import type { AnyService } from "./service";

/** What `layer` takes: the options of `brick()`, less those the host stands for. */
export interface LayerOptions<
  TActions extends readonly AnyAction[] = readonly AnyAction[],
  TServices extends readonly AnyService[] = readonly AnyService[],
> extends Omit<
  BrickOptions<TActions, Layer.Layer<never>, TServices>,
  "layer" | "events" | "dashboard" | "drainTimeoutMs"
> {
  /** How the app delivers the events its services record: see `dispatch` of `brick()`. */
  readonly events?: Pick<EventsOptions, "dispatch">;
}

/** The Brick app that `layer` runs, for the code of the host beside it. */
export class RunningApp extends Context.Service<
  RunningApp,
  {
    /** The app, as `brick()` returns it: `openApiDocument()`, `definition`, `events`. It starts and stops with the layer. */
    readonly app: BrickApp<never>;
    /**
     * Runs `effect` with the services Brick provides (the databases and the
     * app's events), in the current fiber: `brick.run(emitEvent(shop.events.ordered, { id }))`.
     * It joins a transaction that is open in the fiber. What else it needs stays
     * a requirement of the caller.
     */
    readonly run: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, Exclude<R, Infrastructure>>;
    /**
     * Delivers the events that are due now and waits for them, as
     * `app.events.drain()` does. The listeners see the services of the fiber
     * that drains, its `Scope` included. Succeeds with how many deliveries ran.
     */
    readonly drain: Effect.Effect<number>;
  }
>()("@brickkit/core/RunningApp") {}

/** What an app lives on that belongs to the moment its layer is built: a call and a delivery have their own. */
const withoutBuild = Context.omit(Scope.Scope, Tracer.ParentSpan);

/**
 * Brick as a layer of your own Effect app. Its routes join your `HttpRouter`: the
 * `prefix`, `/_brick/*`, `/_health` and the docs pages, while every other path
 * stays yours. Its callbacks see your services, and a layer that both sides use
 * is built once. The app starts when the layer is built and stops when its scope
 * closes. A start that fails fails the layer.
 *
 * The layer requires what the app needs of you, read from the services: the
 * `uses` of each, what their middleware needs, and the client of a database
 * without a URL. A service that lists no `uses` is not checked. A request runs in
 * the fiber your server gives it, with that fiber's services.
 *
 * It takes the options of `brick()`, except those your app stands for: `layer`
 * (provide your services with `Layer.provide`), `dashboard` and `drainTimeoutMs`.
 * The sockets of the services are not on your router: `RunningApp.app.listen` serves them.
 *
 * @example
 * import * as Brick from "@brickkit/core";
 *
 * const BrickLive = Brick.layer({ services: [orders] });
 * const AppLive = Layer.mergeAll(HostApiLive, BrickLive).pipe(Layer.provide(Mailer.layer));
 * Layer.launch(HttpRouter.serve(AppLive).pipe(Layer.provide(BunHttpServer.layer({ port: 3000 }))));
 */
export const layer = <
  const TActions extends readonly AnyAction[] = readonly AnyAction[],
  const TServices extends readonly AnyService[] = readonly AnyService[],
>(
  options: LayerOptions<TActions, TServices> = {},
): Layer.Layer<
  RunningApp,
  Cause.UnknownError,
  HttpRouter.HttpRouter | NeededFromHost<TServices, TActions>
> =>
  Layer.effect(RunningApp)(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const context = withoutBuild(
        yield* Effect.context<NeededFromHost<TServices, TActions>>(),
      ) as Context.Context<never>;
      const mount = (routes: HostedApp["mounts"]) =>
        router.addAll(
          routes.map(({ method, path }) =>
            HttpRouter.route(method, path, answer),
          ),
        );
      const { app, mounts, answer, services } = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createApp(options as BrickOptions, {
            context,
            memoMap: Context.getOrUndefined(context, Layer.CurrentMemoMap),
            mount: (routes) => Effect.runSyncWith(context)(mount(routes)),
          }),
        ),
        ({ app }) => Effect.promise(() => app.stop()),
      );
      yield* Effect.tryPromise({
        try: async () => {
          await app.start();
          await app.events?.start();
        },
        catch: (cause) =>
          new Cause.UnknownError(
            cause,
            `Brick: the app failed to start: ${cause instanceof Error ? cause.message : String(cause)}`,
          ),
      });
      yield* mount(mounts);
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.flatMap(services, (given) =>
          Effect.provideContext(
            effect,
            Context.add(given, Execution, given) as Context.Context<
              Extract<R, Infrastructure>
            >,
          ),
        ) as Effect.Effect<A, E, Exclude<R, Infrastructure>>;
      return {
        app,
        run,
        drain: app.events
          ? run(Events.use((hub) => hub.drain))
          : Effect.succeed(0),
      };
    }),
  );
