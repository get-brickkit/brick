import { existsSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Cause, Effect, Exit, FiberSet, Scope } from "effect";
import { loadCore } from "./core";
import { dashboardKey, DASHBOARD_KEY_ENV } from "./protocol";
import { importEntry } from "./app-entry";
import { isBrickApp } from "./app-guard";
import { TEMPORARY_FILE_PREFIX } from "./client-contract-file";
import {
  ConfigError,
  CONTRACT_FILE,
  DEFAULT_DASHBOARD_PORT,
  PROJECT_DEFAULTS,
  resolvePort,
} from "./config";
import { dashboardHost } from "./dashboard-host";
import { ROUTES } from "./dashboard-protocol";
import { ownModule } from "./own-module";
import type { DashboardExtensionOptions } from "./dashboard-extension";
import { devApplication } from "./dev-application";
import type { WorkerMessage, WorkerOptions } from "./dev-protocol";
import {
  attempt,
  interruptOnSignal,
  launch,
  onProcess,
  watchPath,
} from "./lifecycle";
import { writeServiceManifest } from "./manifest";
import { printBanner, serve, shutdownOnRelease } from "./serve";
import { buildAppWorkflows } from "./workflows";

export interface DevServerOptions {
  port?: number;
  entry?: string;
  /**
   * @deprecated Only used without an `entry`; an exported app sets its own
   * prefix in `brick({ prefix })`.
   */
  prefix?: string;
  /** Generate a browser contract before starting the backend and frontend. */
  clientOutput?: string;
  /** Frontend command, launched once after the first successful generation. */
  frontend?: string;
  /**
   * Local dashboard with live requests, traces, errors, and reloads. Needs an
   * entry. `port` is where it listens and `historyDays` how long finished
   * requests are kept on disk; zero keeps live data only. `extension` and
   * `theme` customise it (see `DashboardExtensionOptions`).
   */
  dashboard?:
    | ({ port?: number; historyDays?: number } & DashboardExtensionOptions)
    | false;
  /**
   * Keep `<generated>/services.gen.ts` importing every definition file under
   * `services`: written before the app starts and again when files change.
   */
  manifest?: { services: string; generated: string };
}

/**
 * What `brick start` runs: serve the entry's default-exported app as it built
 * it (else one with the registered services), with the monitoring dashboard
 * it asks for, until SIGINT or SIGTERM or until the scope closes.
 */
export const prodServer = (options: {
  entry?: string;
  port?: number;
  /** The production dashboard's extension and theme. */
  dashboard?: DashboardExtensionOptions;
}) =>
  Effect.gen(function* () {
    yield* interruptOnSignal();
    let exported: unknown;
    if (options.entry) {
      console.log(
        `[Brick-TS] Loading application entry: ${resolve(options.entry)}`,
      );
      exported = yield* attempt(() =>
        importEntry(options.entry!, { run: true }),
      );
    }
    const port = yield* Effect.try({
      try: () => resolvePort(options.port),
      catch: (error) => error,
    });
    const app = isBrickApp(exported) ? exported : loadCore().brick();
    yield* attempt(() => buildAppWorkflows(app));
    const dashboard = yield* serve(app, { port, dashboard: options.dashboard });
    yield* shutdownOnRelease(app);
    printBanner(app, { label: "Production", port, dashboard });
    return app;
  });

/** `prodServer`, run until a signal stops it. Resolves with the app once it serves. */
export function startProdServer(options: Parameters<typeof prodServer>[0]) {
  return launch(prodServer(options)).ready;
}

/**
 * What `brick worker` runs: load the app, deliver its events and run its
 * schedules from this process, without serving HTTP. Run it beside API processes that only record
 * events (`events: { dispatch: false }`), or alone for an app with no routes.
 * Workflow listeners run here too: the world starts and the steps of every run
 * in it execute in this process.
 *
 * Fails when the entry is missing, has no `events`, or only records events.
 */
export const worker = (options: { entry: string }) =>
  Effect.gen(function* () {
    yield* interruptOnSignal();
    console.log(
      `[Brick-TS] Loading application entry: ${resolve(options.entry)}`,
    );
    const app = yield* attempt(() => importEntry(options.entry, { run: true }));
    if (!isBrickApp(app))
      return yield* Effect.fail(
        new ConfigError(
          "Brick: a worker needs an entry that default-exports a BrickApp.",
        ),
      );
    if (!app.events)
      return yield* Effect.fail(
        new ConfigError(
          "Brick: this app has no events, so a worker has nothing to deliver.",
        ),
      );
    const { listeners, schedules = [], dispatch } = app.events.describe();
    if (!dispatch)
      return yield* Effect.fail(
        new ConfigError(
          "Brick: this app only records events (events.dispatch is false), so a worker would deliver nothing. Enable dispatch for the worker process.",
        ),
      );
    yield* attempt(() => buildAppWorkflows(app));
    yield* attempt(() => app.start());
    app.events.start();
    yield* shutdownOnRelease(app);
    console.log(`\n🧱 Brick-TS Worker`);
    console.log(
      `   Delivering events to ${listeners.length} ${listeners.length === 1 ? "listener" : "listeners"}: ${listeners.map((l) => l.name).join(", ") || "none"}`,
    );
    if (schedules.length)
      console.log(
        `   Running ${schedules.length} ${schedules.length === 1 ? "schedule" : "schedules"}: ${schedules.map((s) => s.name).join(", ")}`,
      );
    console.log("");
    return app;
  });

/** `worker`, run until a signal stops it. Resolves with the app once it runs. */
export function startWorker(options: { entry: string }) {
  return launch(worker(options)).ready;
}

type Subprocess = ReturnType<typeof Bun.spawn>;

/**
 * What `brick dev` runs: start the application, restart it when its files
 * change, and serve the dashboard beside it. With an `entry`, the app runs in
 * a worker process that restarts on every change to the entry or the files it
 * imports, and reports its requests to the dashboard; without one, a server
 * with the registered services starts in this process.
 *
 * Options: `entry`, `port` (else `PORT`, else 4000), `prefix`, `clientOutput`
 * to regenerate the typed client's contract on each start, `frontend` to
 * launch a frontend command once, and `dashboard` (`port` and `historyDays`,
 * or `false`).
 *
 * Yields the application, when started in this process. Fails when `frontend`
 * is given without `clientOutput`, or the dashboard would use the app's port.
 * Closing the scope stops the worker, the frontend, the watchers and the
 * dashboard.
 */
export const devServer = (options: DevServerOptions = {}) =>
  Effect.gen(function* () {
    const entry = options.entry;
    if (!entry && (options.clientOutput || options.frontend))
      return yield* Effect.fail(
        new ConfigError("Brick: --client and --frontend require an app entry."),
      );
    if (options.frontend && !options.clientOutput)
      return yield* Effect.fail(
        new ConfigError("Brick: --frontend requires --client <file>."),
      );
    const port = yield* Effect.try({
      try: () => resolvePort(options.port),
      catch: (error) => error,
    });
    if (!entry) return yield* devApplication({ port, prefix: options.prefix });
    const resolvedEntry = resolve(entry);
    if (!existsSync(resolvedEntry))
      return yield* Effect.fail(
        new ConfigError(
          `[Brick-TS] Error: Entry file not found: ${resolvedEntry}`,
        ),
      );
    if (
      options.dashboard &&
      (options.dashboard.port ?? DEFAULT_DASHBOARD_PORT) === port
    )
      return yield* Effect.fail(
        new ConfigError(
          "Brick: dashboard port must differ from the API port. Use --dashboard-port <number>.",
        ),
      );
    const manifest = options.manifest;
    if (manifest) yield* attempt(() => writeServiceManifest(manifest));
    const contract = resolve(
      options.clientOutput ??
        join(manifest?.generated ?? PROJECT_DEFAULTS.generated, CONTRACT_FILE),
    );
    const workerOptions: WorkerOptions = {
      entry: resolvedEntry,
      port,
      prefix: options.prefix,
      clientOutput: options.clientOutput && contract,
      telemetry: Boolean(options.dashboard),
    };

    const scope = yield* Scope.Scope;
    let current: { child: Subprocess; scope: Scope.Closeable } | undefined;
    let frontend: Subprocess | undefined;
    let stopped = false;
    let pending: ReturnType<typeof setTimeout> | undefined;
    let restarting = false;
    let dirty = false;
    const dependencyFiles = new Set<string>();
    const dependencyWatchers = new Set<string>();
    const intentionalExits = new WeakSet<Subprocess>();

    const killFrontend = (child: Subprocess) => {
      if (process.platform === "win32") {
        Bun.spawnSync(["taskkill", "/pid", String(child.pid), "/t", "/f"]);
      } else {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              "code" in error &&
              error.code === "ESRCH"
            )
          )
            throw error;
        }
      }
    };

    // A second signal ends the supervisor at once, so the worker must not outlive it.
    yield* interruptOnSignal({ onForce: () => current?.child.kill("SIGKILL") });
    const closeWorker = Effect.suspend(() =>
      current ? Scope.close(current.scope, Exit.void) : Effect.void,
    );
    yield* Effect.addFinalizer(() => closeWorker);
    const fork = yield* FiberSet.makeRuntime<never>();

    function restart(trigger: "changes" | "dashboard" = "changes") {
      return Effect.gen(function* () {
        dirty = true;
        if (restarting || stopped) return;
        restarting = true;
        yield* Effect.gen(function* () {
          while (dirty && !stopped) {
            dirty = false;
            console.log(
              trigger === "changes"
                ? "\n📝 Changes detected. Restarting server..."
                : "\n🔄 Restart requested from the dashboard. Restarting server...",
            );
            telemetry?.recordReload({
              kind: "restarting",
              generation: telemetry.latestGeneration,
              detail:
                trigger === "changes"
                  ? "source changed"
                  : "restart from dashboard",
            });
            yield* closeWorker;
            if (!stopped) yield* launchWorker;
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restarting = false;
            }),
          ),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => console.error(Cause.squash(cause))),
        ),
      );
    }

    function scheduleRestart() {
      clearTimeout(pending);
      pending = setTimeout(() => {
        fork(restart());
      }, 100);
    }

    // Bind the dashboard before the first worker starts, so the worker's spans
    // have somewhere to go.
    const dashboard = options.dashboard
      ? yield* dashboardHost({
          port: options.dashboard.port,
          directory: process.cwd(),
          historyDays: options.dashboard.historyDays,
          warn: (message) => console.warn(message),
          docs: true,
          dashboard: {
            extension: options.dashboard.extension,
            theme: options.dashboard.theme,
          },
          restart: () => {
            fork(restart("dashboard"));
          },
          portHint: "Use --dashboard-port <number> or --no-dashboard.",
        })
      : undefined;
    const telemetry = dashboard?.store;

    const frontendProcess = Effect.acquireRelease(
      Effect.sync(() =>
        Bun.spawn([process.env.SHELL ?? "/bin/sh", "-c", options.frontend!], {
          detached: true,
          cwd: process.cwd(),
          stdout: "inherit",
          stderr: "inherit",
        }),
      ),
      (child) => Effect.sync(() => killFrontend(child)),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (frontend) killFrontend(frontend);
      }),
    );

    const receive = (message: WorkerMessage, generation: number) => {
      switch (message.type) {
        case "brick:telemetry":
          telemetry?.ingest(message.records, generation);
          return;
        case "brick:error":
          telemetry?.recordWorkerError(
            message.phase,
            message.error,
            generation,
          );
          return;
        case "brick:contract-ready":
          if (options.frontend && !frontend && !stopped)
            frontend = Effect.runSync(
              frontendProcess.pipe(Scope.provide(scope)),
            );
          telemetry?.recordReload({
            kind: "contract-ready",
            generation,
            detail: "browser contract generated",
          });
          return;
        case "brick:architecture":
          telemetry?.setArchitecture(message.architecture, generation);
          void dashboard?.setPluginExtensions(
            message.architecture.plugins ?? [],
          );
          return;
        case "brick:inspector":
          if (generation === telemetry?.latestGeneration)
            telemetry.setInspector({
              port: message.port,
              token: message.token,
              workflows: message.workflows,
            });
          return;
        case "brick:documentation":
          void dashboard?.docs?.configure(
            dirname(resolvedEntry),
            message.documentation,
          );
          return;
        case "brick:api-documents":
          telemetry?.setApiDocuments(
            message.documents,
            `http://localhost:${port}`,
          );
          return;
        case "brick:dependencies":
          for (const file of message.files) {
            if (file === contract) continue;
            dependencyFiles.add(file);
            const directory = dirname(file);
            if (stopped || dependencyWatchers.has(directory)) continue;
            dependencyWatchers.add(directory);
            Effect.runSync(
              watchPath(directory, {}, (_event, filename) => {
                if (
                  !filename ||
                  !dependencyFiles.has(resolve(directory, filename))
                )
                  return;
                scheduleRestart();
              }).pipe(Scope.provide(scope)),
            );
          }
          return;
      }
    };

    const workerProcess = (generation: number) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const application = Bun.spawn(
            [
              process.execPath,
              ownModule("dev-worker"),
              JSON.stringify(workerOptions),
            ],
            {
              cwd: process.cwd(),
              env: dashboard
                ? { ...process.env, [DASHBOARD_KEY_ENV]: dashboardKey() }
                : process.env,
              stdout: "inherit",
              stderr: "inherit",
              ipc: (message: WorkerMessage) => receive(message, generation),
            },
          );
          void application.exited.then((code) => {
            if (generation === telemetry?.latestGeneration)
              telemetry.setInspector(undefined);
            if (!stopped && !intentionalExits.has(application)) {
              console.error(
                `[Brick-TS] Application process exited with code ${code}. Waiting for changes to restart.`,
              );
              telemetry?.recordReload({
                kind: "exited",
                generation,
                detail: `exit code ${code}`,
              });
            }
            telemetry?.interruptGeneration(generation);
          });
          return application;
        }),
        (application) =>
          Effect.promise(async () => {
            intentionalExits.add(application);
            application.kill();
            await application.exited;
          }),
      );

    const launchWorker = Effect.gen(function* () {
      // The new process serves its own inspector once it is up.
      telemetry?.setInspector(undefined);
      const generation = telemetry?.startGeneration() ?? 0;
      const own = yield* Scope.make();
      const child = yield* workerProcess(generation).pipe(Scope.provide(own));
      current = { child, scope: own };
    });

    if (dashboard) {
      const dashboardUrl = `http://127.0.0.1:${dashboard.port}`;
      console.log(`📊 Dev dashboard:       ${dashboardUrl}`);
      console.log(
        `🤖 Agent MCP:           ${dashboardUrl}${ROUTES.mcp.path} (claude mcp add --transport http brick <url>)`,
      );
    }
    yield* launchWorker;

    // The worker reports the other files the entry imports (brick:dependencies).
    const watchDirs = [
      ...new Set([
        dirname(resolvedEntry),
        ...(manifest ? [manifest.services] : []),
      ]),
    ].filter(existsSync);
    const extension = options.dashboard && options.dashboard.extension;
    const extensionDir =
      extension && !watchDirs.includes(dirname(resolve(extension)))
        ? `${dirname(resolve(extension))}${sep}`
        : undefined;
    for (const dir of watchDirs)
      yield* watchPath(dir, { recursive: true }, (_event, filename) => {
        if (!filename || filename.split(/[\\/]/).includes("node_modules"))
          return;
        const file = resolve(dir, filename);
        if (
          file === contract ||
          basename(file).startsWith(TEMPORARY_FILE_PREFIX) ||
          // The dashboard rebuilds its extension itself; the app restarts only
          // for the files it imports.
          (extensionDir !== undefined &&
            file.startsWith(extensionDir) &&
            !dependencyFiles.has(file))
        )
          return;
        // A definition file was added or removed: refresh the import list first.
        if (manifest && file.startsWith(manifest.services + sep)) {
          void writeServiceManifest(manifest)
            .catch((error: unknown) =>
              console.error(
                "[Brick-TS] Could not write services.gen.ts:",
                error,
              ),
            )
            .finally(scheduleRestart);
          return;
        }
        scheduleRestart();
      });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        stopped = true;
        clearTimeout(pending);
      }),
    );
    yield* onProcess("exit", () => {
      if (frontend) killFrontend(frontend);
      current?.child.kill();
    });
    console.log(`\n👀 Watching for changes in: ${watchDirs.join(", ")}`);
    return undefined;
  });

/**
 * `devServer`, run until `stop` is called or a signal ends it. Resolves with
 * the application when it started in this process, else with `{ stop }`.
 */
export async function startDevServer(options: DevServerOptions = {}) {
  const { ready, stop } = launch(devServer(options));
  return (await ready) ?? { stop: () => void stop() };
}
