import { Cause, Effect, Exit, Scope } from "effect";
import { architectureOf } from "./app-guard";
import type * as Brick from "@brickkit/core";
import type { DashboardExtensionOptions } from "./dashboard-extension";
import { dashboardHost } from "./dashboard-host";
import { inspector as startInspector } from "./dev-inspector";
import { tracing } from "./dev-telemetry";
import { detach } from "./lifecycle";

export interface ProductionDashboard {
  readonly host: string;
  readonly port: number;
  stop(): void;
}

export interface ProductionDashboardOptions {
  /** The port the app listens on, for the health probe. */
  appPort: number;
  /** Where `.brick/` history is kept; the working folder by default. */
  directory?: string;
  warn?: (message: string) => void;
  /**
   * The project's extension (source, or the folder `brick build` wrote) and
   * theme. The app's plugins' extensions join it, from source or as the
   * folder holds them. Only pages marked `production: true` are shown.
   */
  dashboard?: DashboardExtensionOptions;
}

/**
 * Serve the monitoring dashboard an app asks for with `Brick.App({ dashboard })`,
 * in the process that serves the app, until the scope closes. It listens on a
 * port of its own, so it stays up when the app's routes do not answer, and its
 * `/_health` tells an uptime monitor whether the app does. From here on
 * `Effect.log` and `console` lines written during a request go to the
 * dashboard, not the console.
 *
 * With `dashboard.inspector`, which defaults to whether this process
 * dispatches events, it also serves the workflow runs and the schedules,
 * on a loopback port only the dashboard knows, for the Workflows and
 * Schedules views. An app with neither, or an inspector that cannot start,
 * costs those views and a warning, nothing else.
 *
 * Run it before the app starts listening. Yields undefined when the app asks
 * for no dashboard, or when it cannot start (the app runs on without it, and
 * says so). A configuration that would leave the dashboard open to others
 * fails instead: the app must not start unprotected.
 */
export const productionDashboard = (
  app: Brick.App,
  options: ProductionDashboardOptions,
) =>
  Effect.gen(function* () {
    const config = app.definition.dashboard;
    if (!config) return undefined;
    const warn = options.warn ?? ((message) => console.warn(message));
    const host = config.host ?? "127.0.0.1";
    const own = yield* Scope.fork(yield* Scope.Scope);
    const inspectorScope = yield* Scope.fork(own);
    const stopInspector = Scope.close(inspectorScope, Exit.void);
    // A process that only records events runs no schedules or workflows; it
    // shows them only when asked to, and then only to look (see dev-inspector).
    const inspectorOn =
      config.inspector ?? app.events?.describe().dispatch !== false;
    const inspector = inspectorOn
      ? yield* startInspector(app).pipe(
          Scope.provide(inspectorScope),
          Effect.tap((started) =>
            started || !config.inspector
              ? Effect.void
              : Effect.sync(() =>
                  warn(
                    "[Brick-TS] dashboard.inspector is on, but the app has no workflows and no schedules, so there is nothing for it to show.",
                  ),
                ),
          ),
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause);
            warn(
              `[Brick-TS] Could not start the workflow runs and schedules, so the dashboard has no Schedules and Workflows views: ${error instanceof Error ? error.message : String(error)}`,
            );
            return Effect.succeed(undefined);
          }),
        )
      : undefined;
    const started = yield* dashboardHost({
      directory: options.directory ?? process.cwd(),
      historyDays: config.historyDays ?? 0,
      warn,
      port: config.port,
      host,
      mode: "production",
      portHint: "Set dashboard.port in Brick.App() to another.",
      auth: config.auth,
      inspector: inspectorOn,
      mcp: config.mcp,
      instance: config.name,
      peers: config.peers,
      peerSyncMinutes: config.peerSyncMinutes,
      dashboard: options.dashboard,
      plugins: app.definition.plugins,
      appUrl: `http://127.0.0.1:${options.appPort}`,
      probe: async () => {
        // A worker listens on nothing: ask the app in this process.
        if (app.role === "worker")
          return (await app.fetch("http://localhost/_health")).ok;
        const response = await fetch(
          `http://127.0.0.1:${options.appPort}/_health`,
          { signal: AbortSignal.timeout(2000) },
        );
        return response.ok;
      },
    }).pipe(
      Scope.provide(own),
      Effect.onError(() => stopInspector),
    );
    if (!started) {
      yield* stopInspector;
      return undefined;
    }
    const { store } = started;
    if (inspector) store.setInspector(inspector);

    const registered = yield* tracing((records) =>
      store.ingest(records, store.latestGeneration),
    ).pipe(Scope.provide(own));
    if (!registered) {
      warn(
        "[Brick-TS] Another tracer provider is already registered, so the dashboard will show no requests or logs.",
      );
    }
    const generation = store.startGeneration("application started");
    store.setArchitecture(architectureOf(app), generation);
    const dashboard: ProductionDashboard = {
      host,
      port: started.port,
      stop: () => void Effect.runFork(Scope.close(own, Exit.void)),
    };
    return dashboard;
  });

/** `productionDashboard` for a caller that stops it by hand. */
export async function startProductionDashboard(
  app: Brick.App,
  options: ProductionDashboardOptions,
): Promise<ProductionDashboard | undefined> {
  return (await detach(productionDashboard(app, options))).value;
}
