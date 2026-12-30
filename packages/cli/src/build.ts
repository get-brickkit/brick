import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import type * as Brick from "@brickkit/core";
import type { BunPlugin } from "bun";
import { loadBrickApp } from "./app-entry";
import { bunFeatures } from "./bun-features";
import { missingDriversThrow } from "./optional-drivers";
import { ownModule } from "./own-module";
import { GLOBAL_SYMBOL } from "./protocol";
import {
  ConfigError,
  DEFAULT_OUTDIR,
  resolvePort,
  type CompileTrim,
  type HostSetting,
} from "./config";
import {
  canFind,
  check,
  hostOf,
  needsFrom,
  roleFor,
  type Need,
} from "./host-check";
import {
  assetsDirectory,
  themeCss,
  writeDashboardExtension,
  type DashboardExtensionOptions,
} from "./dashboard-extension";
import { effectLiterals } from "./effect-literals";

export interface BuildApplicationOptions {
  /** A module that exports an app, as its default export or as `app`, without starting a server. */
  entry: string;
  outdir?: string;
  port?: number;
  /**
   * Where the app runs: an error of the check stops the build. With
   * `background: "elsewhere"`, the output of an app with a listener or a
   * schedule has the role `api` by default.
   */
  host?: HostSetting;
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
  /** Compile one bundle of the app: smaller, but every module is then in one file. */
  bundle?: boolean;
  /** Bun plugins for `compile`, before Brick's own. */
  plugins?: Bun.BunPlugin[];
  /** A profile that an executable built with `recordOrder` wrote. */
  order?: string;
  recordOrder?: boolean;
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

/** The parts of Brick that `build.trim.remove` can name, each as `brick:<name>`. */
const PARTS = ["openapi", "plugins", "telemetry"];
const BRICK_NAME = "brick:";
/** What was a part once, by the name `build.trim.remove` had for it. */
const PACKAGED: Record<string, string> = {
  files: "Files",
  sockets: "Sockets",
  webhooks: "Webhooks",
  workflows: "Workflows",
};

/**
 * Defines `BRICK_WITHOUT_<PART>` for each part of Brick that `trim.remove`
 * names: that code is not compiled in, and using it throws. Only by name, as
 * an app may turn a part on in production or in a request, which a build
 * cannot see. `unused` is what the app did not use while it loaded.
 */
function brickParts({ allow = [], remove = [] }: CompileTrim) {
  const named = (names: string[]) =>
    names
      .filter((name) => name.startsWith(BRICK_NAME))
      .map((name) => name.slice(BRICK_NAME.length));
  const [kept] = named(allow);
  if (kept !== undefined)
    throw new ConfigError(
      `Brick build: build.trim.allow names "${BRICK_NAME}${kept}". Brick keeps every part that build.trim.remove does not name, so take it out.`,
    );
  const without = named(remove);
  const unknown = without.find((part) => !PARTS.includes(part));
  if (unknown !== undefined)
    throw new ConfigError(
      `Brick build: build.trim names "${BRICK_NAME}${unknown}", which is no part of Brick. The parts are ${PARTS.map((part) => BRICK_NAME + part).join(", ")}.${unknown in PACKAGED ? ` ${PACKAGED[unknown]} are a package of their own, and an app without it carries none of them: take the name out.` : ""}`,
    );
  // The set of `@brickkit/core`'s features.ts. An older core has none.
  const used = (globalThis as Record<symbol, unknown>)[
    Symbol.for("brickkit.core.features")
  ] as Set<string> | undefined;
  const needed = without.find((part) => used?.has(part));
  if (needed !== undefined)
    throw new ConfigError(
      `Brick build: the app uses ${needed}, and build.trim.remove names "${BRICK_NAME}${needed}". The executable would stop when it starts. Take the name out${needed === "openapi" ? ", or set docs: false in Brick.App()" : ""}.`,
    );
  return {
    define: Object.fromEntries(
      without.map((part) => [`BRICK_WITHOUT_${part.toUpperCase()}`, "true"]),
    ),
    unused: used
      ? PARTS.filter((part) => !used.has(part) && !without.includes(part)).map(
          (part) => BRICK_NAME + part,
        )
      : [],
  };
}

/** Bun's `compile` options for the smallest and fastest server. */
function compileOptions(
  outfile: string,
  assets: string[],
  { trim = {}, order, recordOrder }: BuildApplicationOptions,
) {
  const bunNames = (names: string[] = []) =>
    names.filter((name) => !name.startsWith(BRICK_NAME));
  const allow = bunNames(trim.allow);
  return {
    outfile,
    assets,
    aot: true,
    trim: {
      ...trim,
      allow,
      remove: [
        ...TRIMMED.filter((feature) => !allow.includes(feature)),
        ...bunNames(trim.remove),
      ],
    },
    // Without the interpreter there is nothing to run a string with.
    disallowCodeGenerationFromStrings: !allow.includes("interpreter"),
    functionSource: false,
    ...(recordOrder
      ? { aotRecordOrder: true }
      : order
        ? { aotOrder: resolve(order) }
        : {}),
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

/** An `import()` of more than one text, once every text is `""`. */
const COMPUTED_IMPORT = /(?<![.\w$])import\((?!""\s*[,)])/;
const TEXTS = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;

function importsByComputedName(source: string, loader: Bun.Loader) {
  if (!source.includes("import(")) return false;
  let code: string;
  try {
    code = new Bun.Transpiler({
      loader: loader as Bun.JavaScriptLoader,
    }).transformSync(source);
  } catch {
    // It refuses some files that the bundler takes. This only warns, so the bundler decides.
    return false;
  }
  // The transpiler took the comments out, and what stands inside a text is no import.
  return COMPUTED_IMPORT.test(
    code.replace(TEXTS, (text) => (text[0] === "`" ? "``" : '""')),
  );
}

/**
 * The app as one JavaScript file, for the compiler to read. The compiler works
 * on whole modules and compiles functions that nothing calls; the bundler drops
 * them first. A worker is bundled into a file beside it, where the compiler
 * finds it.
 */
async function bundleForCompiler(
  main: string,
  staging: string,
  options: { plugins: BunPlugin[] } & Partial<Bun.BuildConfig>,
) {
  const workers = new Map<string, string>();
  const computed = new Set<string>();
  let page: string | undefined;
  const besideTheBundle: BunPlugin = {
    name: "brick:workers",
    setup(build) {
      build.onResolve({ filter: /\.(css|html?)$/ }, ({ path }) => {
        page ??= path;
        return undefined;
      });
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async ({ path, loader }) => {
        const source = await Bun.file(path).text();
        if (
          !/[\\/]node_modules[\\/]/.test(path) &&
          !path.startsWith(dirname(ownModule("config"))) &&
          importsByComputedName(source, loader)
        )
          computed.add(path);
        if (!source.includes("new Worker(")) return undefined;
        const contents = source.replace(
          /(new Worker\(\s*new URL\(\s*)(["'])(\.{1,2}\/[^"']+)\2(\s*,\s*import\.meta\.url)/g,
          (match, before, _quote, file, after) => {
            const worker = resolve(dirname(path), file);
            // Such as one in a comment.
            if (!existsSync(worker)) return match;
            if (!workers.has(worker))
              workers.set(worker, `worker-${workers.size}.js`);
            return `${before}"./${workers.get(worker)}"${after}`;
          },
        );
        return { contents, loader };
      });
    },
  };
  const cannotHold = (file: string) =>
    new ConfigError(
      `Brick build: build.bundle cannot put a file that the app imports into the executable (${basename(file)}). Build without build.bundle, or read the file from disk.`,
    );
  const toFile = async (entry: string, naming: string) => {
    const { outputs } = await bundle({
      ...options,
      entrypoints: [entry],
      outdir: staging,
      naming,
      format: "esm",
      // The compiler does not follow it: it is written beside the executable, to read a stack trace with.
      sourcemap: "external",
      // Bun takes the first answer for a file, and the app's own plugins come first.
      plugins: [...options.plugins, besideTheBundle],
    }).catch((error: Error) => {
      // A page or a style sheet gets the name of the bundle, and Bun then names neither.
      throw page && error.message.includes("share the same output path")
        ? cannotHold(page)
        : error;
    });
    // It would be left behind with the staging folder, and the executable would open a file that is not there.
    const asset = outputs.find(({ kind }) => kind === "asset");
    if (asset) throw cannotHold(asset.path);
  };
  await toFile(main, "server.js");
  // A worker may start another, which adds it to the map this walks.
  for (const [worker, name] of workers) await toFile(worker, name);
  return {
    main: join(staging, "server.js"),
    maps: [...workers.values()].map((name) => `${name}.map`),
    warnings: [...computed].map(
      (path) =>
        `${relative(process.cwd(), path)} has an import() of a name that is computed. build.bundle leaves no modules to find by name, so that import throws when it runs. Import by a fixed name, or build without build.bundle.`,
    ),
  };
}

/**
 * The type check of Bun's compiler, on the app's own source: the bundle that is
 * compiled is JavaScript, with no types left to check. It runs beside the
 * compiler, as it takes about as long.
 */
async function checkTypes(entry: string) {
  const check = Bun.spawn(
    [process.execPath, "check", "--aot", "--no-pretty", entry],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(check.stdout).text(),
    new Response(check.stderr).text(),
    check.exited,
  ]);
  if (code === 0) return;
  const lines = `${stdout}\n${stderr}`.trim().split("\n");
  const errors = lines.filter((line) => /\berror\b/.test(line));
  throw new ConfigError(
    errors.length
      ? ["Brick build: the types have errors", ...errors].join("\n  ")
      : [`Brick build: the type check failed (exit ${code})`, ...lines].join(
          "\n  ",
        ),
  );
}

/** What `@brickkit/core` fills while the app loads (its compiled-schema.ts). An older core leaves it empty. */
interface WantedDecoders {
  /** The code of each decoder, a module, by its hash. */
  readonly code: Map<string, string>;
  /** The URL of a file of the `@brickkit/core` that the app runs with. */
  core?: string;
}

/** The app, and the code that checks the input and output of its actions: the executable cannot make code from text. */
async function loadWithDecoders(entry: string) {
  const shared = globalThis as Record<symbol, unknown>;
  const wanted = Symbol.for(GLOBAL_SYMBOL.decodersWanted);
  const decoders: WantedDecoders = { code: new Map() };
  shared[wanted] = decoders;
  try {
    return { app: await loadBrickApp(entry), decoders };
  } finally {
    delete shared[wanted];
  }
}

/** What the code of a decoder imports. The build writes it where `effect` may not be found. */
const DECODER_RUNTIME = "effect/schema/SchemaCompiler/runtime";

/** Writes each decoder as a module, and `decoders.js`, which hands them to the app by their hash. */
async function writeDecoders({ code, core }: WantedDecoders, staging: string) {
  const resolved = (name: string) =>
    JSON.stringify(Bun.resolveSync(name, dirname(fileURLToPath(core!))));
  const runtime = resolved(DECODER_RUNTIME);
  const hashes = [...code.keys()];
  await Promise.all(
    [...code].map(([hash, text]) =>
      Bun.write(
        join(staging, "decoders", `${hash}.js`),
        // A function, as `$` means something in a text to put in place.
        text.replace(`"${DECODER_RUNTIME}"`, () => runtime),
      ),
    ),
  );
  await Bun.write(
    join(staging, "decoders.js"),
    `import { useDecoders } from ${resolved("@brickkit/core/host")};
${hashes.map((hash, at) => `import { install as i${at} } from "./decoders/${hash}.js";`).join("\n")}
useDecoders(new Map([${hashes.map((hash, at) => `["${hash}", i${at}]`).join(", ")}]));
`,
  );
}

/** What a build records of the app: its routes, as `definition` lists them. */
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
    ...(options.compile && !options.bundle ? [] : ["server.js.map"]),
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
  const { app, decoders } = options.compile
    ? await loadWithDecoders(entry)
    : { app: await loadBrickApp(entry), decoders: undefined };
  const exported =
    (await import(pathToFileURL(entry).href)).default === app
      ? "default"
      : "app";
  // Before anything is written.
  const host = hostOf(options.host);
  const needs: Need[] = canFind(host) ? await needsFrom(app, entry) : [];
  const findings = check(needs, host);
  const notes = findings.map(({ text }) => text);
  if (findings.some(({ level }) => level === "error"))
    throw new ConfigError(notes.join("\n"));
  const { role = app.role === "api" ? app.role : undefined, warning } = roleFor(
    needs,
    host,
  );
  if (warning) notes.push(warning);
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
  let unused: string[] = [];
  let warnings: string[] = [];
  let unnamed: string[] = [];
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
    // A module of its own, as it has to run before the app's: that reads the role as it is made.
    const hosted = options.host !== undefined;
    const source = `${hosted ? 'import { named } from "./host.js";\n' : ""}${decoders?.code.size ? 'import "./decoders.js";\n' : ""}import { fileURLToPath } from "node:url";
import { ${exported} as app } from ${JSON.stringify(entry)};
import { resolvePort } from ${JSON.stringify(ownModule("config"))};
import { serveApp, shutdownOnSignal } from ${JSON.stringify(ownModule("serve"))};
export { app };
export default app;
${hosted ? "named();\n" : ""}if (import.meta.main) {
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
    if (hosted)
      await Bun.write(
        join(staging, "host.js"),
        `globalThis[Symbol.for(${JSON.stringify(GLOBAL_SYMBOL.builtHost)})] = ${JSON.stringify(host.name)};
${role ? `process.env.BRICK_ROLE ||= ${JSON.stringify(role)};\n` : ""}// Called by the entry, so that no bundler drops this module.
export function named() {}
`,
      );
    if (decoders?.code.size) await writeDecoders(decoders, staging);
    if (options.compile) {
      const inside = app.definition.dashboard !== undefined;
      if (inside && options.bundle)
        throw new ConfigError(
          "Brick build: build.bundle does not work for an app with a dashboard, which finds its files beside its own module. Take one of them out.",
        );
      const pages = inside ? assetsDirectory() : undefined;
      const parts = brickParts(options.trim ?? {});
      unused = parts.unused;
      const shared = {
        target: "bun" as const,
        // Read when the server runs, as the bundle does; Bun would write "production" here.
        define: {
          "process.env.NODE_ENV": "process.env.NODE_ENV",
          ...parts.define,
          // An executable cannot make code from text, unless it holds the interpreter.
          ...(options.trim?.allow?.includes("interpreter")
            ? {}
            : { BRICK_WITHOUT_JIT: "true" }),
        },
        plugins: [missingDriversThrow, dashboardInside(inside), effectLiterals],
      };
      const features = bunFeatures(options.trim ?? {});
      const withAppPlugins = {
        ...shared,
        plugins: [
          features.plugin,
          ...(options.plugins ?? []),
          ...shared.plugins,
        ],
      };
      const compile = async () => {
        const bundled = options.bundle
          ? await bundleForCompiler(main, staging, withAppPlugins)
          : undefined;
        if (bundled) {
          outputs.unshift(...bundled.maps);
          warnings = bundled.warnings;
        }
        return bundle({
          // The bundle already went through the app's plugins.
          ...(bundled ? shared : withAppPlugins),
          entrypoints: [bundled?.main ?? main],
          compile: compileOptions(
            join(staging, server),
            [
              ...(pages ? [pages] : []),
              ...(dashboard ? [join(staging, "dashboard")] : []),
            ],
            options,
          ),
        });
      };
      // Both to their end, as the staging folder goes when this throws. The types say more than what the compiler made of them.
      const [types, compiled] = await Promise.allSettled([
        options.bundle && checkTypes(entry),
        compile(),
      ]);
      if (types.status === "rejected") throw types.reason;
      if (compiled.status === "rejected") throw compiled.reason;
      unnamed = features.unnamed();
    } else
      await bundle({
        entrypoints: [main],
        target: "bun",
        format: "esm",
        outdir: staging,
        naming: server,
        sourcemap: "external",
        plugins: [missingDriversThrow, productionDashboardAtRunTime],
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
    return {
      outdir,
      entry: join(outdir, server),
      ir,
      dashboard,
      unused,
      unnamed,
      warnings,
      notes,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
