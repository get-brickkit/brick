import { pathToFileURL } from "node:url";
import { mkdtemp, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type * as Brick from "@brickkit/core";
import type { BunPlugin } from "bun";
import { loadBrickApp } from "./app-entry";
import { optionalDriversAtRunTime } from "./optional-drivers";
import { ownModule } from "./own-module";
import { DEFAULT_OUTDIR, resolvePort } from "./config";
import {
  themeCss,
  writeDashboardExtension,
  type DashboardExtensionOptions,
} from "./dashboard-extension";

export interface BuildApplicationOptions {
  /** A module that exports an app, as its default export or as `app`, without starting a server. */
  entry: string;
  outdir?: string;
  port?: number;
  /**
   * The dashboard's extension, built into `<outdir>/dashboard` with those of
   * the app's plugins for the production dashboard to serve; its theme is
   * checked here too.
   */
  dashboard?: DashboardExtensionOptions;
}

/**
 * The production dashboard stays out of the bundle: it serves files that ship
 * with @brickkit/cli, so a built server whose app asks for it imports it from
 * there at run time. Without a dashboard the bundle needs nothing installed.
 */
const productionDashboardAtRunTime: BunPlugin = {
  name: "brick:production-dashboard",
  setup(build) {
    build.onResolve({ filter: /^\.\/production-dashboard(\.[jt]s)?$/ }, () => ({
      path: "@brickkit/cli/production-dashboard",
      external: true,
    }));
  },
};

/** The files `brick build` writes to the output folder, `server.js` last. */
const OUTPUTS = ["brick-ir.json", "server.js.map", "server.js"];

/** What a build records of the app: its routes, as `definition` lists them. There is nothing to precompile. */
interface BuildIR {
  readonly version: 1;
  readonly target: "bun-effect";
  readonly prefix: string;
  readonly services: readonly string[];
  readonly routes: readonly Brick.RouteIR[];
  readonly preparations: readonly never[];
  readonly diagnostics: readonly string[];
}

/** Bundle an exported app with the IR of its routes and its original configuration. */
export async function buildApplication(options: BuildApplicationOptions) {
  const entry = resolve(options.entry);
  if (!(await Bun.file(entry).exists()))
    throw new Error(`Brick build: entry not found: ${entry}`);
  const outdir = resolve(options.outdir ?? DEFAULT_OUTDIR);
  if (OUTPUTS.some((name) => entry === join(outdir, name)))
    throw new Error(
      "Brick build: output would overwrite the application entry",
    );
  const port = resolvePort(options.port, undefined, "");
  themeCss(options.dashboard?.theme);
  const extension = options.dashboard?.extension
    ? resolve(options.dashboard.extension)
    : undefined;
  if (extension && !(await Bun.file(extension).exists()))
    throw new Error(`Brick build: dashboard extension not found: ${extension}`);
  const app = await loadBrickApp(entry);
  const exported =
    (await import(pathToFileURL(entry).href)).default === app
      ? "default"
      : "app";
  const ir: BuildIR = {
    version: 1,
    target: "bun-effect",
    prefix: app.definition.prefix,
    services: app.definition.services.map((service) => service.name),
    routes: app.definition.routes,
    preparations: [],
    diagnostics: [],
  };
  await mkdir(dirname(outdir), { recursive: true });
  const staging = await mkdtemp(join(dirname(outdir), ".brick-build-"));
  try {
    const dashboard = (await writeDashboardExtension(
      extension,
      app.definition.plugins ?? [],
      join(staging, "dashboard"),
    ))
      ? join(outdir, "dashboard")
      : undefined;
    const theme = JSON.stringify(options.dashboard?.theme);
    const source = `import { fileURLToPath } from "node:url";
import { ${exported} as app } from ${JSON.stringify(entry)};
import { resolvePort } from ${JSON.stringify(ownModule("config"))};
import { serveApp, shutdownOnSignal } from ${JSON.stringify(ownModule("serve"))};
export { app };
export default app;
if (import.meta.main) {
  await serveApp(app, {
    port: resolvePort(undefined, ${port}),
    dashboard: { extension: ${dashboard ? 'fileURLToPath(new URL("./dashboard", import.meta.url))' : "undefined"}, theme: ${theme} },
  });
  // A worker has no server to hold the process open, and Brick's timers do not.
  if (!app.server) setInterval(() => {}, 2 ** 30);
  console.log(app.server ? "Brick compiled server listening on http://localhost:" + app.server.port : "Brick compiled worker running, serving no HTTP");
  shutdownOnSignal(app);
}
`;
    await Bun.write(join(staging, "entry.ts"), source);
    const result = await Bun.build({
      entrypoints: [join(staging, "entry.ts")],
      target: "bun",
      format: "esm",
      outdir: staging,
      naming: "server.js",
      sourcemap: "external",
      plugins: [optionalDriversAtRunTime, productionDashboardAtRunTime],
    });
    if (!result.success)
      throw new AggregateError(result.logs, "Brick build: bundling failed");
    await Bun.write(
      join(staging, "brick-ir.json"),
      JSON.stringify(ir, null, 2) + "\n",
    );
    await mkdir(outdir, { recursive: true });
    for (const name of OUTPUTS)
      await rename(join(staging, name), join(outdir, name));
    if (dashboard) {
      await rm(dashboard, { recursive: true, force: true });
      await rename(join(staging, "dashboard"), dashboard);
    }
    return { outdir, entry: join(outdir, "server.js"), ir, dashboard };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
