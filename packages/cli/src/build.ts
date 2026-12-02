import { mkdtemp, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { BrickIR } from "@brickkit/core";
import type { BunPlugin } from "bun";
import { emitCompiledApplication } from "./compiler";
import { brickAot } from "./compiler/aot";
import { loadBrickApp } from "./app-entry";
import { isEffectApp } from "./app-guard";
import { loadCore } from "./core";
import { WORKFLOW_BUNDLE } from "./protocol";
import { optionalDriversAtRunTime } from "./optional-drivers";
import { ownModule } from "./own-module";
import { DEFAULT_OUTDIR, resolvePort } from "./config";
import { shipWorkflows, workflowTransformPlugin } from "./workflows";
import {
  themeCss,
  writeDashboardExtension,
  type DashboardExtensionOptions,
} from "./dashboard-extension";

export interface BuildApplicationOptions {
  /** A module whose default export is a BrickApp, without starting a server. */
  entry: string;
  outdir?: string;
  port?: number;
  /** Precompile Elysia's HTTP handlers at build time (default true). */
  aot?: boolean;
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
const OUTPUTS = ["routes.js", "brick-ir.json", "server.js.map", "server.js"];

/** What an Effect build records of the app: its routes, as `definition` lists them. There is nothing to precompile. */
type EffectIR = Omit<BrickIR, "target"> & { readonly target: "bun-effect" };

/** Bundle an exported BrickApp with its compiled IR and its original configuration. */
export async function buildApplication(options: BuildApplicationOptions) {
  const entry = resolve(options.entry);
  if (!(await Bun.file(entry).exists()))
    throw new Error(`Brick compiler: entry not found: ${entry}`);
  const outdir = resolve(options.outdir ?? DEFAULT_OUTDIR);
  if (OUTPUTS.some((name) => entry === join(outdir, name)))
    throw new Error(
      "Brick compiler: output would overwrite the application entry",
    );
  const port = resolvePort(options.port, undefined, "");
  themeCss(options.dashboard?.theme);
  const extension = options.dashboard?.extension
    ? resolve(options.dashboard.extension)
    : undefined;
  if (extension && !(await Bun.file(extension).exists()))
    throw new Error(
      `Brick compiler: dashboard extension not found: ${extension}`,
    );
  const app = await loadBrickApp(entry);
  const effect = isEffectApp(app);
  const root = app.events?.workflows?.root ?? process.cwd();
  const compilation: { ir: BrickIR | EffectIR } = effect
    ? {
        ir: {
          version: 1,
          target: "bun-effect",
          prefix: app.definition.prefix,
          services: app.definition.services.map((service) => service.name),
          routes: app.definition.routes,
          preparations: [],
          diagnostics: [],
        },
      }
    : loadCore().compileBrickApplication({
        services: [...app.definition.services],
        prefix: app.definition.prefix,
      });
  await mkdir(dirname(outdir), { recursive: true });
  const staging = await mkdtemp(join(dirname(outdir), ".brick-build-"));
  try {
    // Only a core server checks its app against the compiled routes.
    if (!effect)
      await Bun.write(
        join(staging, "routes.js"),
        emitCompiledApplication(compilation.ir as BrickIR),
      );
    const dashboard = (await writeDashboardExtension(
      extension,
      app.definition.plugins ?? [],
      join(staging, "dashboard"),
    ))
      ? join(outdir, "dashboard")
      : undefined;
    const theme = JSON.stringify(options.dashboard?.theme);
    const load = effect
      ? `import { fileURLToPath } from "node:url";
import app from ${JSON.stringify(entry)};
export { app };`
      : `import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadCompiledBrickApp } from "@brickkit/core";
const workflows = fileURLToPath(new URL(${JSON.stringify(`./${WORKFLOW_BUNDLE.dir}`)}, import.meta.url));
export const app = await loadCompiledBrickApp(() => import(${JSON.stringify(entry)}), undefined, {
  workflows: existsSync(workflows) ? workflows : undefined,
});`;
    const source = `${load}
import { resolvePort } from ${JSON.stringify(ownModule("config"))};
import { serveApp, shutdownOnSignal } from ${JSON.stringify(ownModule("serve"))};
export default app;
if (import.meta.main) {
  await serveApp(app, {
    port: resolvePort(undefined, ${port}),
    dashboard: { extension: ${dashboard ? 'fileURLToPath(new URL("./dashboard", import.meta.url))' : "undefined"}, theme: ${theme} },
  });
  console.log("Brick compiled server listening on http://localhost:" + app.server.port);
  shutdownOnSignal(app);
}
`;
    await Bun.write(join(staging, "entry.ts"), source);
    // Whether to ship workflows depends on the files the bundle holds, not on
    // the env: an app may declare its workflow listeners only at run time.
    let directives = false;
    // An Effect app has no workflow files to transform.
    const transform = effect
      ? undefined
      : await workflowTransformPlugin(root, () => {
          directives = true;
        });
    const result = await Bun.build({
      entrypoints: [join(staging, "entry.ts")],
      target: "bun",
      format: "esm",
      outdir: staging,
      naming: "server.js",
      sourcemap: "external",
      // AOT first: the workflow plugin loads every project file it sees, so after
      // it the AOT plugin would never get to transform the entry.
      plugins: [
        ...(effect || options.aot === false
          ? []
          : [
              brickAot(
                join(staging, "entry.ts"),
                app.definition.sockets.length > 0 || transform !== undefined,
              ),
            ]),
        ...(transform ? [transform] : []),
        ...(effect ? [optionalDriversAtRunTime] : []),
        productionDashboardAtRunTime,
      ],
    });
    if (!result.success)
      throw new AggregateError(result.logs, "Brick compiler: bundling failed");
    const workflows =
      (directives || Boolean(app.events?.workflows)) &&
      (await shipWorkflows(root, staging, Boolean(app.events?.workflows)));
    await Bun.write(
      join(staging, "brick-ir.json"),
      JSON.stringify(compilation.ir, null, 2) + "\n",
    );
    await mkdir(outdir, { recursive: true });
    for (const name of OUTPUTS)
      if (effect && name === "routes.js")
        // An earlier classic build may have left one.
        await rm(join(outdir, name), { force: true });
      else await rename(join(staging, name), join(outdir, name));
    // Only the bundle is ours: other files under .well-known stay.
    const bundle = join(outdir, WORKFLOW_BUNDLE.dir);
    await rm(bundle, { recursive: true, force: true });
    if (workflows) {
      await mkdir(dirname(bundle), { recursive: true });
      await rename(join(staging, WORKFLOW_BUNDLE.dir), bundle);
    }
    if (dashboard) {
      await rm(dashboard, { recursive: true, force: true });
      await rename(join(staging, "dashboard"), dashboard);
    }
    return {
      outdir,
      entry: join(outdir, "server.js"),
      ir: compilation.ir,
      dashboard,
      workflows: workflows ? join(outdir, WORKFLOW_BUNDLE.dir) : undefined,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
