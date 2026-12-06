import type { DashboardPeer } from "@brickkit/effect";
import { Cause, Effect, Exit, Scope } from "effect";
import {
  ConfigError,
  DEFAULT_DASHBOARD_PORT,
  DEFAULT_HISTORY_DAYS,
} from "./config";
import { DocsHost } from "./dev-docs";
import {
  startDevDashboard,
  type DevDashboard,
  type DevDashboardOptions,
} from "./dev-dashboard";
import { openHistory } from "./dev-history";
import { startPeerSync } from "./peer-sync";
import { DevTelemetryStore } from "./dev-telemetry-store";
import { attempt, detach } from "./lifecycle";

export interface DashboardHost extends DevDashboard {
  /** Where the host records what the app reports. */
  readonly store: DevTelemetryStore;
  /** The app's developer documentation, when `docs` was asked for. */
  readonly docs?: DocsHost;
}

export type DashboardHostOptions = Omit<
  DevDashboardOptions,
  "store" | "history" | "docs" | "port" | "peers"
> & {
  /** How this instance's rows are tagged once it copies peers. Default `"local"`. */
  instance?: string;
  /** Other instances whose history is copied into this one's (`dashboard.peers`). */
  peers?: readonly DashboardPeer[];
  /** Minutes between copies. Default 5. */
  peerSyncMinutes?: number;
  /** Default 9400. */
  port?: number;
  /** The project folder; history is kept in `.brick/` inside it. */
  directory: string;
  /** Days of requests to keep on disk; zero for none. Default 90. */
  historyDays?: number;
  warn: (message: string) => void;
  /** Serve the app's developer documentation (the Docs tab). */
  docs?: boolean;
};

/**
 * Open the dashboard with its history, store and docs, for `brick dev`, the
 * Vite plugin and the production dashboard alike, until the scope closes or
 * `stop` is called. When it cannot start, what it opened is closed, `warn`
 * says why, and the host runs on without it. A configuration mistake (a bad
 * theme, a public host without auth) fails.
 */
export const dashboardHost = (options: DashboardHostOptions) =>
  Effect.gen(function* () {
    const {
      port = DEFAULT_DASHBOARD_PORT,
      directory,
      historyDays = DEFAULT_HISTORY_DAYS,
      warn,
      docs: withDocs,
      instance,
      peers = [],
      peerSyncMinutes = 5,
      ...rest
    } = options;
    const own = yield* Scope.fork(yield* Scope.Scope);
    const close = () => void Effect.runFork(Scope.close(own, Exit.void));
    const history = yield* Effect.acquireRelease(
      attempt(() =>
        openHistory({
          directory,
          days: historyDays,
          warn,
          ...(instance !== undefined ? { instance } : {}),
          copiesPeers: peers.length > 0,
        }),
      ),
      (history) => Effect.sync(() => history?.close()),
    ).pipe(Scope.provide(own));
    const store = new DevTelemetryStore({ history });
    if (peers.length > 0 && !history)
      warn(
        "[Brick-TS] dashboard.peers needs request history on disk, which is unavailable here, so no peer is copied.",
      );
    // It stops with the scope, before the history it writes to closes.
    if (peers.length > 0 && history)
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          startPeerSync({
            peers,
            history,
            everyMs: peerSyncMinutes * 60_000,
            onChange: (status) => store.setPeers(status),
          }),
        ),
        (sync) => Effect.sync(() => sync.stop()),
      ).pipe(Scope.provide(own));
    const docs = withDocs
      ? yield* Effect.acquireRelease(
          Effect.sync(() => new DocsHost((docs) => store.setDocs(docs), warn)),
          (docs) => Effect.sync(() => docs.close()),
        ).pipe(Scope.provide(own))
      : undefined;
    const started = yield* Effect.acquireRelease(
      attempt(() =>
        startDevDashboard({
          ...rest,
          port,
          store,
          history,
          docs: docs && (() => docs.current),
        }),
      ),
      (server) => Effect.sync(() => server.stop()),
    ).pipe(Scope.provide(own), Effect.exit);
    if (Exit.isFailure(started)) {
      yield* Scope.close(own, Exit.void);
      const error = Cause.squash(started.cause);
      if (error instanceof ConfigError) return yield* Effect.fail(error);
      const reason = error instanceof Error ? error.message : String(error);
      warn(`[Brick-TS] ${reason} Continuing without the dashboard.`);
      return undefined;
    }
    const server = started.value;
    const host: DashboardHost = {
      port: server.port,
      store,
      docs,
      setPluginExtensions: (plugins) => server.setPluginExtensions(plugins),
      stop: close,
    };
    return host;
  });

/** `dashboardHost` for a caller that stops it by hand: the Vite plugin. */
export async function openDashboard(
  options: DashboardHostOptions,
): Promise<DashboardHost | undefined> {
  return (await detach(dashboardHost(options))).value;
}
