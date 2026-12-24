import { pathToFileURL } from "node:url";
import { mkdtemp, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type * as Brick from "@brickkit/core";
import type { BunPlugin } from "bun";
import { loadBrickApp } from "./app-entry";
import {
  missingDriversThrow,
  optionalDriversAtRunTime,
} from "./optional-drivers";
import { ownModule } from "./own-module";
import {
  ConfigError,
  DEFAULT_OUTDIR,
  resolvePort,
  type CompileTrim,
} from "./config";
import {
  assetsDirectory,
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
  /**
   * Compile the app to machine code: one executable, `<outdir>/server`, that
   * holds Bun, in place of `server.js`. `trim` says which Bun APIs it keeps.
   * Needs Bun 1.5, and runs on the platform that built it.
   */
  compile?: boolean;
  trim?: CompileTrim;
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

/** The first Bun whose `compile.aot` is out of canary. */
const COMPILE_BUN = "1.5.0";

/**
 * What a server has no use for, and what costs the most: 10 MB of the
 * executable. `build.trim.allow` keeps any of them.
 */
const TRIMMED = ["bundler", "interpreter", "inspector"];

/**
 * A compiled executable loads no code from disk, so the production dashboard
 * is compiled in when the app has one, without the packages that only the
 * docs view of `brick dev` reads.
 */
const dashboardInside = (wanted: boolean): BunPlugin => ({
  name: "brick:dashboard-inside",
  setup(build) {
    const absent = (filter: RegExp, namespace: string, code: string) => {
      build.onResolve({ filter }, ({ path }) => ({ path, namespace }));
      build.onLoad({ filter: /.*/, namespace }, () => ({
        contents: `${code}\nexport {};`,
        loader: "js",
      }));
    };
    if (wanted)
      absent(
        /^(fumadocs-core|@mdx-js\/mdx)(\/|$)/,
        "brick-docs",
        `throw Object.assign(new Error("Cannot find package: brick build --compile leaves it out"), { code: "ERR_MODULE_NOT_FOUND" });`,
      );
    else
      absent(
        /^\.\/production-dashboard(\.[jt]s)?$/,
        "brick-dashboard",
        `throw new Error("Brick: the app had no dashboard when brick build --compile ran, so this executable has none. Build it with the same configuration it runs with.");`,
      );
  },
});

/** Bun's `compile` options for the smallest and fastest server. */
function compileOptions(outfile: string, assets: string[], trim: CompileTrim) {
  const allow = trim.allow ?? [];
  return {
    outfile,
    assets,
    aot: true,
    trim: {
      ...trim,
      remove: [
        ...TRIMMED.filter((feature) => !allow.includes(feature)),
        ...(trim.remove ?? []),
      ],
    },
    // Without the interpreter there is nothing to run a string with.
    disallowCodeGenerationFromStrings: !allow.includes("interpreter"),
    functionSource: false,
    // As `bun server.js` does.
    autoloadDotenv: true,
  } as Bun.CompileBuildOptions;
}

/** `Bun.build`, failing with what the bundler said and where. */
async function bundle(config: Bun.BuildConfig) {
  const result = await Bun.build({ ...config, throw: false }).catch((error) => {
    // Bun refuses an option before it bundles, such as an unknown name in `trim`.
    throw new ConfigError(`Brick build: ${(error as Error).message}`);
  });
  if (result.success) return result;
  const messages = result.logs
    .filter((log) => log.level === "error")
    .map(({ message, position }) =>
      position
        ? `${message}\n    at ${position.file}:${position.line}:${position.column}`
        : message,
    );
  throw new ConfigError(
    ["Brick build: bundling failed", ...messages].join("\n  "),
  );
}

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
  if (options.compile && !Bun.semver.satisfies(Bun.version, `>=${COMPILE_BUN}`))
    throw new ConfigError(
      `Brick build: --compile needs Bun ${COMPILE_BUN} or newer, and this is Bun ${Bun.version}. Run \`bun upgrade\`, or build without --compile.`,
    );
  const outdir = resolve(options.outdir ?? DEFAULT_OUTDIR);
  const server = options.compile
    ? process.platform === "win32"
      ? "server.exe"
      : "server"
    : "server.js";
  // The server last, so a build that stops halfway leaves the old one in place.
  const outputs = [
    "brick-ir.json",
    ...(options.compile ? [] : ["server.js.map"]),
    server,
  ];
  if (outputs.some((name) => entry === join(outdir, name)))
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
    // JavaScript, as the compiler type checks a TypeScript entry and refuses its `.ts` import.
    const main = join(staging, "entry.js");
    await Bun.write(main, source);
    if (options.compile) {
      const inside = app.definition.dashboard !== undefined;
      const pages = inside ? assetsDirectory() : undefined;
      await bundle({
        entrypoints: [main],
        target: "bun",
        compile: compileOptions(
          join(staging, server),
          [
            ...(pages ? [pages] : []),
            ...(dashboard ? [join(staging, "dashboard")] : []),
          ],
          options.trim ?? {},
        ),
        // Read when the server runs, as the bundle does; Bun would write "production" here.
        define: { "process.env.NODE_ENV": "process.env.NODE_ENV" },
        plugins: [missingDriversThrow, dashboardInside(inside)],
      });
    } else
      await bundle({
        entrypoints: [main],
        target: "bun",
        format: "esm",
        outdir: staging,
        naming: server,
        sourcemap: "external",
        plugins: [optionalDriversAtRunTime, productionDashboardAtRunTime],
      });
    await Bun.write(
      join(staging, "brick-ir.json"),
      JSON.stringify(ir, null, 2) + "\n",
    );
    await mkdir(outdir, { recursive: true });
    for (const name of outputs)
      await rename(join(staging, name), join(outdir, name));
    if (dashboard) {
      await rm(dashboard, { recursive: true, force: true });
      await rename(join(staging, "dashboard"), dashboard);
    }
    return { outdir, entry: join(outdir, server), ir, dashboard };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
