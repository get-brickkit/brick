import { Cause, Context, Effect, Layer, Scope, Tracer } from "effect";
import { HttpRouter } from "effect/http";
import type { Infrastructure } from "./app-requirements";
import { Events } from "./events/hub";
import { Execution } from "./events/execution";
import { createApp, definedBy, type App, type HostedApp } from "./server";

/** The Brick app that `layer` runs, for the code of the host beside it. */
export class RunningApp extends Context.Service<
  RunningApp,
  {
    /** The app that runs here, as `Brick.App()` returns one: `openApiDocument()`, `definition`, `events`. It starts and stops with the layer. */
    readonly app: App<never>;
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
 * Runs an app inside your own Effect app, as a layer of it. Its routes join your `HttpRouter`: the
 * `prefix`, `/_brick/*`, `/_health`, the docs pages, and the paths of its
 * endpoints and webhooks. Every other path stays yours, unless the app has
 * `static` or an endpoint on `/*`: those take each path that has no route of
 * yours. Its callbacks see your services, and a layer that both sides use
 * is built once. The app starts when the layer is built and stops when its scope
 * closes. A start that fails fails the layer.
 *
 * The layer requires what the app still needs, read from its services: the
 * `uses` of each, what their middleware needs, and the client of a database
 * without a URL. A service that lists no `uses` is not checked. An app with a
 * `layer` of its own needs only such a client. A request runs in
 * the fiber your server gives it, with that fiber's services.
 *
 * `app` itself stays as it was, so one exported app serves the CLI and your
 * host. `RunningApp` is the one that runs here. The sockets of the services are
 * not on your router: `RunningApp.app.listen` serves them. Nor is the app's `dashboard`,
 * which `brick start` serves on a port of its own.
 *
 * @param app - From `Brick.App()`, most often without a `layer`.
 * @example
 * import * as Brick from "@brickkit/core";
 *
 * export const app = Brick.App({ services: [orders] });
 *
 * const AppLive = Layer.mergeAll(HostApiLive, Brick.layer(app)).pipe(Layer.provide(Mailer.layer));
 * Layer.launch(HttpRouter.serve(AppLive).pipe(Layer.provide(BunHttpServer.layer({ port: 3000 }))));
 */
export const layer = <TNeeds>(
  app: App<any, TNeeds>,
): Layer.Layer<
  RunningApp,
  Cause.UnknownError,
  HttpRouter.HttpRouter | TNeeds
> =>
  Layer.effect(RunningApp)(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const context = withoutBuild(
        yield* Effect.context<TNeeds>(),
      ) as Context.Context<never>;
      const mount = (routes: HostedApp["mounts"]) =>
        router.addAll(
          routes.map(({ method, path }) =>
            HttpRouter.route(method, path, answer),
          ),
        );
      const {
        app: running,
        mounts,
        answer,
        services,
      } = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createApp(definedBy(app), {
            host: {
              context,
              memoMap: Context.getOrUndefined(context, Layer.CurrentMemoMap),
              mount: (routes) => Effect.runSyncWith(context)(mount(routes)),
            },
          }),
        ),
        ({ app }) => Effect.promise(() => app.stop()),
      );
      yield* Effect.tryPromise({
        try: async () => {
          await running.start();
          await running.events?.start();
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
        app: running,
        run,
        drain: running.events
          ? run(Events.use((hub) => hub.drain))
          : Effect.succeed(0),
      };
    }),
  );
