import { Cause, Effect } from "effect";
import type * as Brick from "@brickkit/core";
import type { DashboardExtensionOptions } from "./dashboard-extension";
import { attempt, detach, interruptOnSignal, launch } from "./lifecycle";
import type { ProductionDashboard } from "./production-dashboard";

export interface ServeOptions {
  port: number;
  dashboard?: DashboardExtensionOptions | false;
}

/**
 * Serve an app: the monitoring dashboard it asks for with `Brick.App({ dashboard })`
 * (unless `dashboard` is false), then the app itself. What `brick dev`'s
 * worker, `brick start` and a built server run. The dashboard stops with the
 * scope.
 */
export const serve = (app: Brick.App, options: ServeOptions) =>
  Effect.gen(function* () {
    // Before listening, so the first request is already traced and its logs kept.
    // Loaded only when asked for: a built server bundles this file, and resolves
    // the dashboard from @brickkit/cli at run time (see build.ts). It crosses
    // that boundary as a promise, since the two may not share a copy of effect.
    const extension = options.dashboard || undefined;
    const dashboard =
      app.definition.dashboard && options.dashboard !== false
        ? yield* Effect.acquireRelease(
            attempt(async () =>
              (await import("./production-dashboard")).startProductionDashboard(
                app,
                { appPort: options.port, dashboard: extension },
              ),
            ),
            (started) => Effect.sync(() => started?.stop()),
          )
        : undefined;
    yield* attempt(() => app.serve({ port: options.port }));
    return dashboard;
  });

/** `serve` for a caller that stops the dashboard by hand. */
export async function serveApp(
  app: Brick.App,
  options: ServeOptions,
): Promise<ProductionDashboard | undefined> {
  return (await detach(serve(app, options))).value;
}

/** Shut the app down, finishing the deliveries in flight, when the scope closes. */
export const shutdownOnRelease = (app: Pick<Brick.App, "shutdown">) =>
  Effect.addFinalizer(() =>
    Effect.promise(() => app.shutdown()).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => console.error(Cause.squash(cause))),
      ),
    ),
  );

/**
 * Shut the app down at SIGINT or SIGTERM, finishing the deliveries in flight,
 * then exit. A second signal exits at once, for a delivery that never finishes.
 */
export function shutdownOnSignal(app: Pick<Brick.App, "shutdown">) {
  void launch(
    Effect.gen(function* () {
      yield* interruptOnSignal();
      yield* shutdownOnRelease(app);
    }),
  );
}

/** The startup lines: each service's routes as mounted, then where to reach the app. */
export function printBanner(
  app: Brick.App,
  options: {
    label: string;
    port: number;
    dashboard?: Pick<ProductionDashboard, "host" | "port">;
  },
) {
  const { services, routes, sockets } = app.definition;
  console.log(`\n🧱 Brick-TS ${options.label} Server`);
  console.log(`   Registered Services: ${services.length}`);
  for (const svc of services) {
    console.log(`   • ${svc.name} (${svc.listActions().length} actions)`);
    for (const route of routes)
      if (route.service === svc.name)
        console.log(`     -> ${route.method.padEnd(6)} ${route.path}`);
    for (const socket of sockets)
      if (socket.service === svc.name)
        console.log(`     -> ${"WS".padEnd(6)} ${socket.path}`);
  }
  const base = `http://localhost:${options.port}`;
  const serves = app.role !== "worker";
  if (serves) {
    console.log(`\n⚡ API Gateway running on: ${base}`);
    console.log(`🩺 Health check:        ${base}/_health`);
  } else console.log("\n🛠️ Worker: no HTTP, only the app's background work");
  const dashboard = options.dashboard;
  if (dashboard) {
    const shown =
      dashboard.host === "0.0.0.0" || dashboard.host === "::"
        ? "localhost"
        : dashboard.host.includes(":")
          ? `[${dashboard.host.replace(/^\[|\]$/g, "")}]`
          : dashboard.host;
    console.log(
      `📊 Dashboard:           http://${shown}:${dashboard.port} (health: /_health)`,
    );
  }
  console.log(
    serves ? `🗺️ Architecture graph:  ${base}/_brick/services\n` : "",
  );
}
