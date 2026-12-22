import { isAbsolute, join, resolve } from "node:path";
import { writeAppContract } from "./client-contract-file";
import { CONTRACT_FILE, PROJECT_DEFAULTS } from "./config";
import { ownModule } from "./own-module";
import {
  createServer,
  isRunnableDevEnvironment,
  normalizePath,
  type DevEnvironment,
  type EnvironmentModuleNode,
  type Plugin,
  type ResolvedConfig,
  type ViteDevServer,
} from "vite";
import { dashboardKey, GLOBAL_SYMBOL } from "./protocol";
import { exportedApp, requireBrickApp } from "./app-guard";
import { startViteDashboard, type ViteDashboard } from "./dev-vite-dashboard";
import type {
  DashboardExtensionOptions,
  DashboardTheme,
} from "./dashboard-extension";
import { ModuleRunner } from "vite/module-runner";

export type { DashboardTheme };

export interface BrickClientPluginOptions {
  /** Any module that exports an app, as its default export or as `app`; do not call listen() there. */
  entry: string;
  /** Generated browser contract, relative to the Vite root (default _brick/contract.ts). */
  output?: string;
  /**
   * Local dashboard for the app's requests, traces, errors, and reloads, served
   * during `vite dev` (default: on at port 9400). `telemetry` is on
   * by default while it runs, unless the app sets `telemetry: false`. `historyDays` is how long
   * finished requests are kept in `.brick/` (default 90, 0 for none). Set to
   * false to disable. `extension` (relative to the Vite root) and `theme`
   * customise it, as in `brick dev`.
   */
  dashboard?:
    | ({ port?: number; historyDays?: number } & DashboardExtensionOptions)
    | false;
}

/** Off in the loader: it would replace what the project's own server pre-bundled, in the same cache folder. */
const noPrebundling = { noDiscovery: true, include: [] };

/** A Vite server without the project's plugins, which only loads the entry through Vite's TypeScript and alias resolver. */
const createLoader = (config: ResolvedConfig) =>
  createServer({
    configFile: false,
    root: config.root,
    mode: config.mode,
    envDir: config.envDir,
    base: config.base,
    define: config.define,
    logLevel: "silent",
    resolve: { alias: config.resolve.alias },
    optimizeDeps: noPrebundling,
    ssr: {
      ...config.ssr,
      optimizeDeps: noPrebundling,
      // Bundling every dependency is for the place the app is deployed to. Here Node loads them.
      noExternal:
        config.ssr.noExternal === true ? undefined : config.ssr.noExternal,
    },
    // Without a socket, which would hold Vite's default port for as long as the project runs.
    server: { middlewareMode: true, watch: null, ws: false },
  });

/** Load an app through Vite's server module graph, including dependency HMR. */
export function brickClient(options: BrickClientPluginOptions): Plugin {
  const virtualId = "virtual:brick-app";
  const resolvedId = "\0" + virtualId;
  const reporterId = "virtual:brick-dev-reporter";
  const resolvedReporterId = "\0" + reporterId;
  // Imported by file path: the package name may not resolve from the app's root.
  const reporterModule = ownModule("dev-reporter");
  let entry: string;
  let output: string;
  let config: ResolvedConfig;
  let buildGeneration: Promise<void> | undefined;
  let runner: ModuleRunner | undefined;
  /** Where the app is loaded from: the project's own server environment, or that of `loader`. */
  let source: DevEnvironment | undefined;
  let loader: ViteDevServer | undefined;
  /** Vite watches a file outside the root once its own server loads it, which it does not when `loader` does. */
  let watch: ((file: string) => void) | undefined;
  let dashboard: ViteDashboard | undefined;
  let reload = Promise.resolve();
  const dependencies = new Set<string>();
  let revision = 0;
  const changedFiles = new Set<string>();

  function collectDependencies(
    node: EnvironmentModuleNode | undefined,
    seen = new Set<EnvironmentModuleNode>(),
  ) {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (node.file) {
      dependencies.add(node.file);
      watch?.(node.file);
    }
    for (const imported of node.importedModules)
      collectDependencies(imported, seen);
  }

  return {
    name: "brick:client",
    enforce: "pre",
    configResolved(resolved) {
      config = resolved;
      entry = normalizePath(resolve(config.root, options.entry));
      output = normalizePath(
        resolve(
          config.root,
          options.output ?? join(PROJECT_DEFAULTS.generated, CONTRACT_FILE),
        ),
      );
    },
    async configureServer(server) {
      const environment = server.environments.ssr;
      if (!environment)
        throw new Error(
          "Brick: client generation requires a Vite SSR environment.",
        );
      // An environment that pre-bundles dependencies, as Cloudflare's plugin sets up, does so
      // once the server listens, and the server listens after this hook: the app would never load.
      if (environment.depsOptimizer) {
        loader = await createLoader(config);
        watch = (file) => {
          if (isAbsolute(file) && !file.startsWith(`${config.root}/`))
            server.watcher.add(file);
        };
      }
      const from = (source = loader?.environments.ssr ?? environment);
      // Frameworks such as Start own their SSR runner. Use an independent runner
      // on the same transform graph to read app metadata without changing theirs.
      runner = new ModuleRunner({
        hmr: false,
        transport: { invoke: (payload) => from.hot.handleInvoke(payload) },
      });
      // The dashboard starts before the app is evaluated, so its tracer is
      // registered before the app's first request can be made.
      if (options.dashboard !== false) {
        const started = await startViteDashboard({
          port: options.dashboard?.port,
          historyDays: options.dashboard?.historyDays,
          dashboard: {
            extension: options.dashboard?.extension
              ? resolve(server.config.root, options.dashboard.extension)
              : undefined,
            theme: options.dashboard?.theme,
          },
          directory: server.config.root,
          entry,
          logger: server.config.logger,
        });
        dashboard = started;
        server.httpServer?.once("close", () => started?.stop());
        server.httpServer?.once("listening", () => {
          const address = server.httpServer?.address();
          if (address && typeof address === "object") {
            const scheme = server.config.server.https ? "https" : "http";
            started?.origin(`${scheme}://localhost:${address.port}`);
          }
        });
      }
      const app = exportedApp(await runner.import(entry));
      await writeAppContract(app, entry, output);
      dashboard?.architecture(requireBrickApp(app));
      dependencies.clear();
      collectDependencies(from.moduleGraph.getModuleById(entry));
      dependencies.add(entry);
    },
    async hotUpdate(context) {
      if (
        this.environment.name !== "ssr" ||
        !dependencies.has(context.file) ||
        context.file === output
      )
        return;
      if (!runner || !source) return;
      const currentRunner = runner;
      const { moduleGraph } = source;
      const currentRevision = ++revision;
      changedFiles.add(context.file);
      reload = reload
        .catch(() => {})
        .then(async () => {
          await new Promise((done) => setTimeout(done, 30));
          if (currentRevision !== revision) return;
          for (const file of changedFiles)
            for (const module of moduleGraph.getModulesByFile(file) ?? [])
              moduleGraph.invalidateModule(module);
          const graph = currentRunner.evaluatedModules;
          const seen = new Set<string>();
          const invalidate = (id: string) => {
            if (seen.has(id)) return;
            seen.add(id);
            const node = graph.getModuleById(id);
            if (!node) return;
            for (const importer of node.importers) invalidate(importer);
            // Registration modules mutate imported services. Reevaluate their
            // dependencies too so removed actions cannot survive in a singleton.
            for (const imported of node.imports) invalidate(imported);
            graph.invalidateModule(node);
          };
          for (const file of changedFiles) {
            for (const node of graph.getModulesByFile(file) ?? [])
              invalidate(node.id);
          }
          changedFiles.clear();
          invalidate(entry);
          try {
            const app = exportedApp(await currentRunner.import(entry));
            await writeAppContract(app, entry, output);
            dashboard?.architecture(requireBrickApp(app));
          } finally {
            collectDependencies(moduleGraph.getModuleById(entry));
          }
          dependencies.clear();
          collectDependencies(moduleGraph.getModuleById(entry));
          dependencies.add(entry);
        });
      await reload;
    },
    async closeBundle() {
      await runner?.close();
      await loader?.close();
      dashboard?.stop();
    },
    async buildStart() {
      if (config.command !== "build") return;
      buildGeneration ??= (async () => {
        // The contract comes before client compilation. The loader has no app plugins, so it cannot recursively trigger generation.
        const loader = await createLoader(config);
        try {
          const environment = loader.environments.ssr;
          if (!environment || !isRunnableDevEnvironment(environment))
            throw new Error("Brick: missing build-time SSR loader.");
          await writeAppContract(
            exportedApp(await environment.runner.import(entry)),
            entry,
            output,
          );
        } finally {
          await loader.close();
        }
      })();
      await buildGeneration;
    },
    resolveId(id) {
      if (id !== virtualId && id !== reporterId) return;
      if (this.environment.config.consumer === "client") {
        throw new Error(
          "Brick: virtual:brick-app is server-only; never import the backend app in the browser.",
        );
      }
      return id === virtualId ? resolvedId : resolvedReporterId;
    },
    load(id) {
      if (id === resolvedReporterId) {
        if (!dashboard) return "";
        return `import { installDevReporter } from ${JSON.stringify(reporterModule)};
installDevReporter({ url: ${JSON.stringify(dashboard.ingestUrl)} });
globalThis[Symbol.for(${JSON.stringify(GLOBAL_SYMBOL.dashboardKey)})] = ${JSON.stringify(dashboardKey())};
`;
      }
      if (id !== resolvedId) return;
      // The reporter is imported first so tracing is installed before the app is built.
      const reporter = dashboard
        ? `import ${JSON.stringify(reporterId)};\n`
        : "";
      return `${reporter}import { exportedApp, requireBrickApp } from ${JSON.stringify(ownModule("app-guard"))};
import * as entry from ${JSON.stringify(entry)};
export default requireBrickApp(exportedApp(entry));
`;
    },
  };
}
