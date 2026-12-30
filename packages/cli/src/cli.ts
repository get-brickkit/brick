import { resolve } from "node:path";
import {
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Scope,
  Stdio,
  Terminal,
} from "effect";
import {
  Argument,
  CliConfig,
  CliError,
  CliOutput,
  Command,
  Flag,
  GlobalFlag,
} from "effect/cli";
import { ChildProcessSpawner } from "effect/process";
import { attempt, attemptSync } from "./lifecycle";
import { devServer, prodServer, worker as workerProgram } from "./runner";
import { buildApplication } from "./build";
import { writeClientContract } from "./client-contract-file";
import { loadBrickApp } from "./app-entry";
import {
  HOST_NAMES,
  ConfigError,
  DEFAULT_DASHBOARD_PORT,
  DEFAULT_HISTORY_DAYS,
  DEFAULT_PORT,
  resolvePort,
  resolveDevDashboard,
  resolveProject,
  type LoadedConfig,
} from "./config";
import { writeServiceManifest } from "./manifest";
import { hostOf } from "./host-check";
import { runLint } from "./lint";
import { ADD_KINDS, applyAdd, planAdd, type AddKind } from "./add";
import { runDbCommand } from "./db";
import { runEventsCommand } from "./events";
import {
  createApp,
  DATABASES,
  nextSteps,
  resolveOptions,
  TEMPLATES,
  type Database,
  type Template,
} from "./new";
import { runSchedulesCommand } from "./schedules";
import { commanderOutput, Layout, type CommandLayout } from "./cli-output";
import cliPkg from "../package.json";

// Single source of truth for the CLI version (inlined at build time).
export const CLI_VERSION: string = cliPkg.version;

const PORT_HELP = `Port to listen on (CLI --port overrides PORT env, default ${DEFAULT_PORT})`;

const EXTENSION_HELP =
  "Dashboard extension module (default export defineDashboard(...)), or the dashboard folder brick build wrote";

const PORT_RESOLUTION_HELP = `
Port Resolution (dev/start commands):
  - CLI --port flag takes precedence
  - Falls back to PORT environment variable
  - Then dev.port in brick.config.ts (brick dev only)
  - Defaults to ${DEFAULT_PORT} if none is set
  - Valid range: 1-65535

Examples:
  brick dev app.ts                        # port 4000 (default)
  brick dev app.ts --port 5000            # port 5000 (explicit)
  PORT=3000 brick dev app.ts              # port 3000 (from env)
  brick dev app.ts --port 6000            # port 6000 (CLI overrides PORT=3000)
`;

const CONFIG_HELP =
  "Path to brick.config.ts (default: the nearest one in this folder or its parents)";

const OUT_HELP =
  "Migrations folder (default drizzle, beside brick.config.ts); each database gets a subfolder named after it";

const ENTRY_HELP = "Application entry file";
const APP_ENTRY_HELP =
  "Application entry file (exports the app, as default or as app)";

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const value = (name: string, metavar: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withMetavar(metavar),
    Flag.withDescription(description),
  );

const toggle = (name: string, description: string) =>
  Flag.Boolean(name).pipe(
    Flag.withoutNegation,
    Flag.withDescription(description),
    Flag.withDefault(false),
  );

const port = (name: string, description: string) =>
  value(name, "number", description).pipe(
    Flag.mapTryCatch(resolvePort, message),
    Flag.optional,
  );

const historyDays = value(
  "history-days",
  "number",
  `Days of requests the dashboard keeps on disk, 0 for none (default ${DEFAULT_HISTORY_DAYS})`,
).pipe(
  Flag.mapTryCatch((text) => {
    const days = Number(text);
    if (!/^\d+$/.test(text.trim()) || !Number.isSafeInteger(days))
      throw new Error(
        `--history-days must be a whole number of days, or 0 for none (got '${text}')`,
      );
    return days;
  }, message),
  Flag.optional,
);

const file = (
  name: string,
  metavar: string,
  description: string,
  usage: string,
) =>
  value(name, metavar, description).pipe(
    Flag.mapTryCatch((text) => {
      if (text.startsWith("-"))
        throw new Error(`${usage} (got flag-like value '${text}')`);
      return text;
    }, message),
    Flag.optional,
  );

const optionalValue = (name: string, metavar: string, description: string) =>
  value(name, metavar, description).pipe(Flag.optional);

const choice = <A extends string>(name: string, values: readonly A[]) =>
  Flag.String(name).pipe(
    Flag.withMetavar(values.join("|")),
    Flag.mapTryCatch((text) => {
      if (!values.includes(text as A))
        throw new Error(
          `--${name} must be one of ${values.join(", ")} (got '${text}')`,
        );
      return text as A;
    }, message),
    Flag.optional,
  );

const role = choice("role", ["api", "worker", "all"]).pipe(
  Flag.withDescription(
    "What this process does: api (HTTP, records events), worker (background work, no HTTP) or all (default). Sets BRICK_ROLE",
  ),
);

/** Options that take the next word as their value, even one that starts with a dash. */
const VALUE_OPTIONS = new Set([
  "--config",
  "--client",
  "--frontend",
  "--dashboard-port",
  "--history-days",
  "--dashboard-extension",
  "--port",
  "--role",
  "--outdir",
  "--output",
  "--out",
  "--name",
  "--run",
  "--retry",
]);

/** `commander` took the word after `--output` as its value, whatever it looked like. */
export function normalizeArgv(args: readonly string[]): string[] {
  if (args.length === 0) return ["dev"];
  // A program-level option with no value is the program's error, not a subcommand's.
  if (args.at(-1) === "--config") return ["--config"];
  const joined: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const next = args[index + 1];
    if (VALUE_OPTIONS.has(arg) && next?.startsWith("-") && next !== "--") {
      joined.push(`${arg}=${next}`);
      index++;
    } else joined.push(arg);
  }
  return joined;
}

const layout = (options: CommandLayout) => Command.annotate(Layout, options);

const tooMany = (path: ReadonlyArray<string>, values: ReadonlyArray<string>) =>
  new CliError.ShowHelp({
    commandPath: path,
    errors: [
      new CliError.ValidationError({
        message: `too many arguments for '${path[path.length - 1]}'. Expected 1 argument but got ${values.length}: ${values.join(", ")}.`,
      }),
    ],
  });

const missingEntry = (path: ReadonlyArray<string>) =>
  new CliError.ShowHelp({
    commandPath: path,
    errors: [new CliError.MissingArgument({ argument: "entry" })],
  });

/** The one positional argument of a command, or `commander`'s error for more. */
const positional = (path: string[], values: ReadonlyArray<string>) =>
  values.length > 1
    ? Effect.fail(tooMany(path, values))
    : Effect.succeed(values[0]);

const entryArgument = (name: string, description: string) =>
  Argument.String(name).pipe(
    Argument.withDescription(description),
    Argument.variadic(),
  );

const brickCommand = Command.make("brick").pipe(
  Command.withDescription("🧱 Brick-TS CLI"),
  Command.withSharedFlags({
    config: optionalValue("config", "path", CONFIG_HELP),
  }),
  layout({
    args: "",
    options: true,
    helpCommand: true,
    after: `\nWith a brick.config.ts, the entry and most flags come from the config file.\n${PORT_RESOLUTION_HELP}`,
  }),
);

/** The project of the program-level `--config`, else the nearest config file. */
const projectOf = Effect.gen(function* () {
  const { config } = yield* brickCommand;
  return yield* attempt(() => resolveProject(Option.getOrUndefined(config)));
});

const entryOf = (entry: string | undefined, project: LoadedConfig) =>
  entry ?? (project.file ? project.entry : undefined);

/** The entry a command needs, from its argument or the config, and the project. */
const entryAndProject = Effect.fn(function* (
  path: string[],
  values: ReadonlyArray<string>,
) {
  const entryArg = yield* positional(path, values);
  const project = yield* projectOf;
  const entry = entryOf(entryArg, project);
  if (!entry) return yield* Effect.fail(missingEntry(path));
  return { entry, project };
});

/** Load the app after refreshing the services manifest it imports. */
async function loadProjectApp(entry: string, project: LoadedConfig) {
  if (project.file) await writeServiceManifest(project);
  return loadBrickApp(entry);
}

function fromRoot(
  project: LoadedConfig,
  path: string | undefined,
): string | undefined {
  return path && resolve(project.root, path);
}

/** The config's dashboard settings; a `--dashboard-extension` flag replaces its extension. */
function configDashboard(project: LoadedConfig, extensionFlag?: string) {
  const dashboard = project.config.dashboard;
  if (!dashboard && !extensionFlag) return undefined;
  return {
    extension: extensionFlag ?? fromRoot(project, dashboard?.extension),
    theme: dashboard?.theme,
  };
}

async function writeOpenApi(
  entry: string,
  output: string | undefined,
  project: LoadedConfig,
) {
  const app = await loadProjectApp(entry, project);
  const json = JSON.stringify(app.openApiDocument(), null, 2);
  if (output) await Bun.write(output, json);
  return json;
}

const dev = Command.make(
  "dev",
  {
    client: optionalValue(
      "client",
      "file",
      "Generate and watch a browser contract before startup",
    ),
    frontend: optionalValue(
      "frontend",
      "command",
      "Start frontend after contract generation; requires --client",
    ),
    dashboardPort: port(
      "dashboard-port",
      `Port for the local dashboard (default ${DEFAULT_DASHBOARD_PORT})`,
    ),
    historyDays,
    noDashboard: toggle("no-dashboard", "Do not start the local dashboard"),
    dashboardExtension: optionalValue(
      "dashboard-extension",
      "file",
      EXTENSION_HELP,
    ),
    port: port("port", PORT_HELP),
    entry: entryArgument("entry", ENTRY_HELP),
  },
  Effect.fn(function* (opts) {
    const entryArg = yield* positional(["brick", "dev"], opts.entry);
    const project = yield* projectOf;
    const { config } = project;
    const entry = entryOf(entryArg, project);
    const flags = {
      dashboard: !opts.noDashboard,
      dashboardPort: Option.getOrUndefined(opts.dashboardPort),
      historyDays: Option.getOrUndefined(opts.historyDays),
      dashboardExtension: Option.getOrUndefined(opts.dashboardExtension),
    };
    const dashboard = yield* attemptSync(() =>
      resolveDevDashboard(config.dev?.dashboard, flags),
    );
    const port = yield* attemptSync(() =>
      resolvePort(Option.getOrUndefined(opts.port), config.dev?.port),
    );
    yield* devServer({
      entry,
      port,
      clientOutput:
        Option.getOrUndefined(opts.client) ??
        fromRoot(project, config.client?.output),
      frontend: Option.getOrUndefined(opts.frontend) ?? config.dev?.frontend,
      // The dashboard reads the app's requests, so it needs an entry.
      dashboard:
        entry && dashboard
          ? {
              ...dashboard,
              ...configDashboard(project, flags.dashboardExtension),
            }
          : false,
      manifest: project.file ? project : undefined,
    });
    yield* Effect.never;
  }),
).pipe(
  Command.withDescription("Start development server with live reload"),
  layout({ args: "[entry]", options: true, after: PORT_RESOLUTION_HELP }),
);

const start = Command.make(
  "start",
  {
    port: port("port", PORT_HELP),
    role,
    dashboardExtension: optionalValue(
      "dashboard-extension",
      "file",
      EXTENSION_HELP,
    ),
    entry: entryArgument("entry", ENTRY_HELP),
  },
  Effect.fn(function* (opts) {
    const entry = yield* positional(["brick", "start"], opts.entry);
    // Before the entry loads: `Brick.App()` reads it.
    if (Option.isSome(opts.role)) process.env.BRICK_ROLE = opts.role.value;
    const project = yield* projectOf;
    const port = yield* attemptSync(() =>
      resolvePort(Option.getOrUndefined(opts.port)),
    );
    yield* prodServer({
      entry: entryOf(entry, project),
      port,
      dashboard: configDashboard(
        project,
        Option.getOrUndefined(opts.dashboardExtension),
      ),
    });
    yield* Effect.never;
  }),
).pipe(
  Command.withDescription("Start production server"),
  layout({ args: "[entry]", options: true, after: PORT_RESOLUTION_HELP }),
);

const worker = Command.make(
  "worker",
  { entry: entryArgument("entry", APP_ENTRY_HELP) },
  Effect.fn(function* (opts) {
    // Before the entry loads, as `brick start --role worker` does: `Brick.App()` reads it.
    process.env.BRICK_ROLE = "worker";
    const { entry } = yield* entryAndProject(["brick", "worker"], opts.entry);
    yield* workerProgram({ entry });
    yield* Effect.never;
  }),
).pipe(
  Command.withDescription(
    "Deliver the app's events and run its schedules without serving HTTP",
  ),
  layout({ args: "[entry]", options: false }),
);

const schedules = Command.make(
  "schedules",
  {
    run: optionalValue("run", "name", "Make this schedule due now"),
    entry: entryArgument("entry", APP_ENTRY_HELP),
  },
  Effect.fn(function* (opts) {
    const { entry } = yield* entryAndProject(
      ["brick", "schedules"],
      opts.entry,
    );
    const output = yield* attempt(() =>
      runSchedulesCommand(entry, { run: Option.getOrUndefined(opts.run) }),
    );
    console.log(output);
  }),
).pipe(
  Command.withDescription(
    "List the app's schedules with their next run, or run one now with --run",
  ),
  layout({ args: "[entry]", options: true }),
);

const events = Command.make(
  "events",
  {
    retry: optionalValue(
      "retry",
      "id|all",
      "Put this dead delivery, or all of them, back in line",
    ),
    entry: entryArgument("entry", APP_ENTRY_HELP),
  },
  Effect.fn(function* (opts) {
    const { entry } = yield* entryAndProject(["brick", "events"], opts.entry);
    const output = yield* attempt(() =>
      runEventsCommand(entry, { retry: Option.getOrUndefined(opts.retry) }),
    );
    console.log(output);
  }),
).pipe(
  Command.withDescription(
    "List the app's dead event deliveries, or retry them with --retry",
  ),
  layout({ args: "[entry]", options: true }),
);

const build = Command.make(
  "build",
  {
    outdir: file(
      "outdir",
      "dir",
      "Output directory",
      "Usage: brick build <app.ts> [--outdir <directory>]",
    ),
    port: port("port", "Default listening port"),
    compile: Flag.Boolean("compile").pipe(
      Flag.withDescription(
        "Compile to machine code: one executable that needs no Bun (Bun 1.5+). --no-compile writes server.js when the config compiles",
      ),
      Flag.optional,
    ),
    dashboardExtension: optionalValue(
      "dashboard-extension",
      "file",
      "Dashboard extension module to build into <outdir>/dashboard",
    ),
    host: choice("host", HOST_NAMES).pipe(
      Flag.withDescription(
        "Where the app will run (default: host in the config)",
      ),
    ),
    entry: entryArgument("entry", APP_ENTRY_HELP),
  },
  Effect.fn(function* (opts) {
    const { entry, project } = yield* entryAndProject(
      ["brick", "build"],
      opts.entry,
    );
    const build = project.config.build;
    // shortcut: Brick.App() sets up request logging when the app is created, so
    // a build cannot switch it off; only the default (true) is accepted.
    if (build?.requestLogging === false)
      return yield* Effect.fail(
        new ConfigError(
          "Brick: configure requestLogging in Brick.App() instead of build.requestLogging.",
        ),
      );
    const named = Option.getOrUndefined(opts.host);
    const configured = project.config.host;
    // The flag keeps the config's options when it names the same host.
    const host =
      named && (!configured || hostOf(configured).name !== named)
        ? named
        : configured;
    if (project.file) yield* attempt(() => writeServiceManifest(project));
    const result = yield* attempt(() =>
      buildApplication({
        host,
        entry,
        outdir: Option.getOrUndefined(opts.outdir) ?? project.outdir,
        port: Option.getOrUndefined(opts.port),
        compile: Option.getOrUndefined(opts.compile) ?? build?.compile,
        trim: build?.trim,
        bundle: build?.bundle,
        plugins: build?.plugins,
        order: fromRoot(project, build?.order),
        recordOrder: build?.recordOrder,
        dashboard: configDashboard(
          project,
          Option.getOrUndefined(opts.dashboardExtension),
        ),
      }),
    );
    console.log(
      `Compiled ${result.ir.services.length} services / ${result.ir.routes.length} routes`,
    );
    console.log(`IR: ${result.outdir}/brick-ir.json`);
    if (result.dashboard)
      console.log(`Dashboard extension: ${result.dashboard}`);
    console.log(
      result.entry.endsWith(".js")
        ? `Run: bun ${result.entry}`
        : `Run: ${result.entry}`,
    );
    for (const warning of result.warnings) console.warn(`Warning: ${warning}`);
    for (const note of result.notes) console.warn(note);
    if (result.unused.length)
      console.log(
        `Not used while the app loaded: ${result.unused.join(", ")}. The executable holds them. If the app never uses one, also not later or with other environment variables, name it in build.trim.remove for a smaller file.`,
      );
    if (result.unnamed.length)
      console.log(
        `No file of the build names these features of Bun: ${result.unnamed.join(", ")}. Name them in build.trim.remove for a smaller file. If a dependency uses a removed feature in a way that this check cannot see, the call throws ERR_FEATURE_REMOVED, so test the executable.`,
      );
  }),
).pipe(
  Command.withDescription("Compile the app an entry exports into a Bun server"),
  layout({ args: "[entry]", options: true }),
);

const genOpenapi = Command.make(
  "openapi",
  {
    output: file(
      "output",
      "file",
      "Write specification to file instead of stdout",
      "Usage: brick gen openapi <entry> [--output <file>]",
    ),
    entry: entryArgument("entry", ENTRY_HELP),
  },
  Effect.fn(function* (opts) {
    const { entry, project } = yield* entryAndProject(
      ["brick", "gen", "openapi"],
      opts.entry,
    );
    const output =
      Option.getOrUndefined(opts.output) ??
      fromRoot(project, project.config.openapi?.output);
    const json = yield* attempt(() => writeOpenApi(entry, output, project));
    if (output)
      console.log(`✅ OpenAPI 3.1 specification written to ${output}`);
    else console.log(json);
  }),
).pipe(
  Command.withDescription("Generate OpenAPI 3.1 JSON specification"),
  layout({ args: "[entry]", options: true }),
);

const genClient = Command.make(
  "client",
  {
    output: file(
      "output",
      "file",
      "Write contract to file (default _brick/contract.ts)",
      "Usage: brick gen client <entry> [--output <file>]",
    ),
    entry: entryArgument("entry", ENTRY_HELP),
  },
  Effect.fn(function* (opts) {
    const { entry, project } = yield* entryAndProject(
      ["brick", "gen", "client"],
      opts.entry,
    );
    if (project.file) yield* attempt(() => writeServiceManifest(project));
    const output = yield* attempt(() =>
      writeClientContract(
        entry,
        Option.getOrUndefined(opts.output) ?? project.contract,
      ),
    );
    console.log(`Client contract written to ${output}`);
  }),
).pipe(
  Command.withDescription("Generate a typed browser client contract"),
  layout({ args: "[entry]", options: true }),
);

const genManifest = Command.make(
  "manifest",
  {},
  Effect.fn(function* () {
    const project = yield* projectOf;
    const output = yield* attempt(() => writeServiceManifest(project));
    console.log(`Services manifest written to ${output}`);
  }),
).pipe(
  Command.withDescription(
    "Write <generated>/services.gen.ts, which imports every definition file",
  ),
  layout({ args: "", options: false }),
);

const gen = Command.make(
  "gen",
  {
    subcommand: entryArgument(
      "subcommand",
      "Generator to run (openapi, client, manifest)",
    ),
  },
  Effect.fn(function* (opts) {
    const subcommand = yield* positional(["brick", "gen"], opts.subcommand);
    const project = yield* projectOf;
    if (subcommand !== undefined || !project.file) {
      console.error(
        `Unknown generator: ${subcommand ?? "(none)"}. Available: openapi, client, manifest`,
      );
      return yield* Effect.fail(new Printed());
    }
    // With a config, bare `brick gen` writes everything the config names.
    const manifest = yield* attempt(() => writeServiceManifest(project));
    console.log(`Services manifest written to ${manifest}`);
    if (project.config.client?.output) {
      yield* attempt(() =>
        writeClientContract(project.entry, project.contract),
      );
      console.log(`Client contract written to ${project.contract}`);
    }
    const openapi = fromRoot(project, project.config.openapi?.output);
    if (openapi) {
      yield* attempt(() => writeOpenApi(project.entry, openapi, project));
      console.log(`✅ OpenAPI 3.1 specification written to ${openapi}`);
    }
  }),
).pipe(
  Command.withDescription("Generate artifacts from an app entry"),
  layout({ args: "[subcommand]", options: false }),
);

interface DbFlags {
  readonly out?: Option.Option<string>;
  readonly name?: Option.Option<string>;
  readonly force?: boolean;
  readonly merge?: boolean;
}

const runDb = Effect.fn(function* (
  name: "generate" | "migrate" | "push",
  values: ReadonlyArray<string>,
  flags: DbFlags,
) {
  const { entry, project } = yield* entryAndProject(
    ["brick", "db", name],
    values,
  );
  const app = yield* attempt(() => loadProjectApp(entry, project));
  yield* attempt(() =>
    runDbCommand(name, app, {
      entry,
      out:
        Option.getOrUndefined(flags.out ?? Option.none()) ??
        fromRoot(project, "drizzle")!,
      name: Option.getOrUndefined(flags.name ?? Option.none()),
      force: flags.force,
      merge: flags.merge,
    }),
  );
});

const dbEntry = entryArgument("entry", ENTRY_HELP);

const dbGenerate = Command.make(
  "generate",
  {
    out: optionalValue("out", "dir", OUT_HELP),
    name: optionalValue("name", "name", "Migration name (default migration)"),
    merge: toggle(
      "merge",
      "Follow every merged git branch, also when they changed the same table",
    ),
    entry: dbEntry,
  },
  (opts) => runDb("generate", opts.entry, opts),
).pipe(
  Command.withDescription(
    "Write a SQL migration for the schema changes since the last one",
  ),
  layout({ args: "[entry]", options: true }),
);

const dbMigrate = Command.make(
  "migrate",
  { out: optionalValue("out", "dir", OUT_HELP), entry: dbEntry },
  (opts) => runDb("migrate", opts.entry, opts),
).pipe(
  Command.withDescription("Apply the migrations that have not run yet"),
  layout({ args: "[entry]", options: true }),
);

const dbPush = Command.make(
  "push",
  { force: toggle("force", "Apply changes that drop data"), entry: dbEntry },
  (opts) => runDb("push", opts.entry, opts),
).pipe(
  Command.withDescription(
    "Change the database to match the schema directly, without migration files (development)",
  ),
  layout({ args: "[entry]", options: true }),
);

const newApp = Command.make(
  "new",
  {
    database: choice<Database>("db", DATABASES).pipe(
      Flag.withDescription(
        "Database: sqlite (default) or postgres, which adds a docker-compose.yml",
      ),
    ),
    template: choice<Template>("template", TEMPLATES).pipe(
      Flag.withDescription(
        "Template: api (default), or fullstack (coming soon)",
      ),
    ),
    yes: toggle(
      "yes",
      "Ask nothing: take the default for each option the flags leave out",
    ),
    noAgent: toggle(
      "no-agent",
      "Skip the Brick skill, AGENTS.md, CLAUDE.md and .mcp.json",
    ),
    noInstall: toggle("no-install", "Do not run bun install"),
    noGit: toggle("no-git", "Do not run git init"),
    name: Argument.String("name").pipe(
      Argument.withDescription("Folder and package name of the new app"),
      Argument.variadic(),
    ),
  },
  Effect.fn(function* (opts) {
    const name = yield* positional(["brick", "new"], opts.name);
    const options = yield* resolveOptions(
      {
        name,
        database: Option.getOrUndefined(opts.database),
        template: Option.getOrUndefined(opts.template),
        agent: opts.noAgent ? false : undefined,
        install: opts.noInstall ? false : undefined,
        git: opts.noGit ? false : undefined,
      },
      opts.yes,
    ).pipe(
      // Ctrl+C at a question.
      Effect.catchTag("QuitError", () =>
        Effect.sync(() => console.log("Cancelled.")).pipe(
          Effect.andThen(Effect.fail(new Printed())),
        ),
      ),
    );
    const dir = yield* attempt(() =>
      createApp(options, process.cwd(), {
        core: `^${CLI_VERSION}`,
        cli: `^${CLI_VERSION}`,
      }),
    );
    console.log(nextSteps(options, dir));
  }),
).pipe(
  Command.withDescription("Create a Brick app in a new folder"),
  layout({
    args: "[name]",
    options: true,
    after: `
Examples:
  brick new my-app                          # asks for each option
  brick new my-app --yes                    # SQLite, api template, no questions
  brick new my-app --yes --db postgres --no-git
`,
  }),
);

const lint = Command.make(
  "lint",
  { entry: entryArgument("entry", ENTRY_HELP) },
  Effect.fn(function* (opts) {
    const entry = yield* positional(["brick", "lint"], opts.entry);
    const project = yield* projectOf;
    const code = yield* attempt(() => runLint({ entry, project }));
    if (code !== 0) yield* Effect.fail(new Printed());
  }),
).pipe(
  Command.withDescription("Check the project against the Brick lint rules"),
  layout({ args: "[entry]", options: false }),
);

const info = Command.make(
  "info",
  { entry: entryArgument("entry", ENTRY_HELP) },
  Effect.fn(function* (opts) {
    const { entry, project } = yield* entryAndProject(
      ["brick", "info"],
      opts.entry,
    );
    const app = yield* attempt(() => loadProjectApp(entry, project));
    console.log(JSON.stringify(app.architecture(), null, 2));
  }),
).pipe(
  Command.withDescription("Export architecture JSON schema"),
  Command.withAlias("services"),
  layout({ args: "[entry]", options: false }),
);

const add = Command.make(
  "add",
  {
    kind: Argument.String("kind").pipe(
      Argument.withDescription(`What to add: ${ADD_KINDS.join(", ")}`),
    ),
    name: Argument.String("name").pipe(
      Argument.withDescription("Name of the new definition"),
    ),
    service: optionalValue(
      "service",
      "name",
      "Service that owns it (default: the only service)",
    ),
    resource: optionalValue(
      "resource",
      "name",
      "Resource that owns an action or command",
    ),
    on: optionalValue(
      "on",
      "event",
      "Event a listener hears: <service>.<event>, or <resource>.create for a CRUD (default <service>.changed)",
    ),
    db: optionalValue("db", "sqlite", "Give a new service a SQLite database"),
    dryRun: toggle("dry-run", "Print what would be written and change nothing"),
  },
  Effect.fn(function* (opts) {
    const project = yield* projectOf;
    const kind = opts.kind as AddKind;
    if (!ADD_KINDS.includes(kind))
      return yield* Effect.fail(
        new ConfigError(
          `Brick: unknown kind "${opts.kind}"; add one of: ${ADD_KINDS.join(", ")}.`,
        ),
      );
    const plan = yield* attempt(async () =>
      planAdd(project, kind, opts.name, {
        service: Option.getOrUndefined(opts.service),
        resource: Option.getOrUndefined(opts.resource),
        on: Option.getOrUndefined(opts.on),
        db: Option.getOrUndefined(opts.db),
      }),
    );
    yield* attempt(() => applyAdd(project, plan, opts.dryRun));
  }),
).pipe(
  Command.withDescription(
    "Add a service, action, resource, listener, schedule, workflow, socket, tool, webhook or command in its folder",
  ),
  layout({ args: "<kind> <name>", options: true }),
);

let execute: (
  args: readonly string[],
) => Effect.Effect<void, unknown, Scope.Scope>;

/** The command line has printed its own failure already. */
export class Printed {
  readonly _tag = "Printed";
}

/** `help [command]`: the help of a command, or the parent's when there is none. */
const helpCommand = (
  parent: ReadonlyArray<string>,
  commands: ReadonlyArray<Command.Command.Any>,
) =>
  Command.make(
    "help",
    {
      command: Argument.String("command").pipe(
        Argument.withDescription("display help for command"),
        Argument.variadic(),
      ),
    },
    ({ command: [name] }) =>
      execute(
        name === undefined
          ? [...parent, "--help"]
          : commands.some((c) => c.name === name || c.alias === name)
            ? [...parent, name, "--help"]
            : [...parent],
      ).pipe(Effect.mapError(() => new Printed())),
  ).pipe(Command.unlisted);

const dbCommands = [dbGenerate, dbMigrate, dbPush] as const;

const db = Command.make("db").pipe(
  Command.withDescription(
    "Manage the app's database schema with drizzle-kit: generate, migrate, push",
  ),
  layout({ args: "", options: false, helpCommand: true }),
  Command.withSubcommands([...dbCommands, helpCommand(["db"], dbCommands)]),
);

const commands = [
  newApp,
  dev,
  start,
  worker,
  schedules,
  events,
  build,
  gen.pipe(Command.withSubcommands([genOpenapi, genClient, genManifest])),
  db,
  lint,
  info,
  add,
] as const;

const program = brickCommand.pipe(
  Command.withSubcommands([...commands, helpCommand([], commands)]),
);

const versionFlag = GlobalFlag.Action({
  flag: Flag.Boolean("version").pipe(
    Flag.withAlias("V"),
    Flag.withDescription(""),
    Flag.withDefault(false),
  ),
  run: (_, { command, version }) =>
    CliOutput.Presenter.use((presenter) =>
      presenter.present({ _tag: "Version", name: command.name, version }),
    ),
});

const platform = Layer.mergeAll(
  FileSystem.layerNoop({}),
  Path.layer,
  Stdio.layerTest({}),
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.die("unused"),
      readInput: Effect.die("unused"),
      readLine: Effect.die("unused"),
      display: () => Effect.void,
    }),
  ),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("unused")),
  ),
);

const environment = Layer.mergeAll(
  platform,
  commanderOutput(program, CLI_VERSION),
  CliConfig.layer({ builtIns: [GlobalFlag.Help, versionFlag] }),
);

execute = (args) =>
  Command.runWith(program, { version: CLI_VERSION })(args).pipe(
    Effect.provide(environment),
  );

/** Run the `brick` command line; fails with a `CliError` once it has printed it. */
export const runCli = (args: readonly string[]) => execute(normalizeArgv(args));
