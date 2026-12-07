import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, FileSystem, Layer, Path } from "effect";
import { Prompt } from "effect/cli";
import { writeServiceManifest } from "./manifest";
import { ConfigError } from "./config";

export const DATABASES = ["sqlite", "postgres"] as const;
export type Database = (typeof DATABASES)[number];
export const TEMPLATES = ["api", "fullstack"] as const;
export type Template = (typeof TEMPLATES)[number];

/** Every answer `brick new` needs. */
export interface NewOptions {
  readonly name: string;
  readonly database: Database;
  readonly template: Template;
  readonly agent: boolean;
  readonly install: boolean;
  readonly git: boolean;
}

/** What the command line already said. A missing value is asked for, or takes its default with `--yes`. */
export type Given = { readonly [K in keyof NewOptions]?: NewOptions[K] };

export const DEFAULTS = {
  database: "sqlite",
  template: "api",
  agent: true,
  install: true,
  git: true,
} as const satisfies Partial<NewOptions>;

const TEMPLATES_DIR = fileURLToPath(new URL("../templates/", import.meta.url));

/**
 * The ranges of what a new app depends on, besides the `@brickkit` packages.
 * `effect`, `drizzle-orm` and the drivers are @brickkit/core's peers: new.test.ts
 * checks that these satisfy them.
 */
export const PEERS = {
  effect: "^4.1.7",
  "drizzle-orm": "1.0.0-rc.6",
  "@effect/sql-sqlite-bun": "^4.1.7",
  "@effect/sql-pg": "^4.1.7",
} as const;

const TOOLS = {
  "@types/bun": "^1.4.4",
  oxlint: "^1.93.0",
  skills: "^1.10.1",
  typescript: "^7.0.2",
} as const;

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** Why `name` cannot be the folder and package name of a new app, or undefined. */
export function nameProblem(name: string): string | undefined {
  if (name.startsWith("@"))
    return `'${name}' is a scoped package name. Pass the folder name, such as '${name.includes("/") ? name.split("/").pop() : "my-app"}', and rename the package in package.json afterwards`;
  const base = basename(resolve(name));
  return NAME_PATTERN.test(base) && base.length <= 214
    ? undefined
    : `'${base}' is not a package name: use lowercase letters, digits, '-', '.' and '_', starting with a letter or digit`;
}

/** Entries a folder may hold and still count as empty: a fresh clone, or a folder a file manager opened. */
const HARMLESS = new Set([".git", ".DS_Store"]);

/** Why `brick new` cannot write into `dir`, or undefined. */
export function targetProblem(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  return statSync(dir).isDirectory() &&
    readdirSync(dir).every((entry) => HARMLESS.has(entry))
    ? undefined
    : `${dir} exists and is not an empty folder`;
}

const sorted = (record: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)),
  );

/** Where an app takes the @brickkit packages from: version ranges, or file: tarballs in a test. */
export interface BrickkitPackages {
  readonly core: string;
  readonly cli: string;
}

/** The package.json of a new app. */
export function packageJson(
  options: NewOptions,
  brickkit: BrickkitPackages,
): Record<string, unknown> {
  const driver =
    options.database === "postgres"
      ? "@effect/sql-pg"
      : "@effect/sql-sqlite-bun";
  return {
    name: basename(resolve(options.name)),
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      dev: "brick dev",
      start: "brick start",
      test: "bun test",
      lint: "brick lint",
      typecheck: "tsc --noEmit",
      "db:generate": "brick db generate",
      "db:migrate": "brick db migrate",
      ...(options.agent ? { prepare: "skills sync -y" } : {}),
    },
    dependencies: sorted({
      "@brickkit/core": brickkit.core,
      [driver]: PEERS[driver],
      "drizzle-orm": PEERS["drizzle-orm"],
      effect: PEERS.effect,
    }),
    devDependencies: sorted({
      "@brickkit/cli": brickkit.cli,
      "@types/bun": TOOLS["@types/bun"],
      oxlint: TOOLS.oxlint,
      ...(options.agent ? { skills: TOOLS.skills } : {}),
      typescript: TOOLS.typescript,
    }),
  };
}

/** Every file under `dir`, as paths relative to it. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((entry) => statSync(join(dir, entry)).isFile())
    .sort();
}

/**
 * Write the app into `dir`: the shared files, the database's files over them, the
 * agent files, `package.json`, `.env` and the services manifest. Returns the paths written.
 *
 * A template file named `x.tmpl` is written as `x`, so a `.gitignore` survives
 * npm and a test file does not run in this repository. `{{name}}`, `{{database}}`,
 * `{{setup}}`, `{{testNote}}` and `{{deployDatabase}}` are replaced in every file.
 */
export function scaffold(
  dir: string,
  options: NewOptions,
  brickkit: BrickkitPackages,
): string[] {
  const problem = targetProblem(dir);
  if (problem) throw new ConfigError(problem);
  const postgres = options.database === "postgres";
  const words: Record<string, string> = {
    name: basename(dir),
    database: postgres ? "Postgres" : "SQLite",
    setup: postgres ? "docker compose up -d\n" : "",
    testNote: postgres ? ", against the app_test database" : "",
    deployDatabase: postgres
      ? "Set `DATABASE_URL` in the environment of the host. `.env` holds the local one and stays out of git."
      : "Put the database file on a disk that survives a restart, and set `DATABASE_PATH` to it. Use Postgres (`brick new --db postgres`) to run more than one instance.",
  };
  const layers = [
    "base",
    options.database,
    ...(options.agent ? ["agent"] : []),
  ];
  const written = new Map<string, string>();
  for (const layer of layers) {
    const root = join(TEMPLATES_DIR, layer);
    for (const file of filesUnder(root)) {
      const text = readFileSync(join(root, file), "utf8").replace(
        /\{\{(\w+)\}\}/g,
        (_, key: string) => words[key] ?? `{{${key}}}`,
      );
      written.set(file.replace(/\.tmpl$/, ""), text);
    }
  }
  written.set(
    "package.json",
    `${JSON.stringify(packageJson(options, brickkit), null, 2)}\n`,
  );
  // `bun dev` reads .env, so the app starts without a step in between.
  written.set(".env", written.get(".env.example")!);
  for (const [file, text] of written) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return [...written.keys()].sort();
}

/** Write `_brick/services.gen.ts`, which imports every definition file. */
export const writeManifest = (dir: string) =>
  writeServiceManifest({
    services: join(dir, "src/services"),
    generated: join(dir, "_brick"),
  });

// ---- questions ----

// Loaded when a question is asked: the module pulls in `ws` and Node's HTTP, which no other command needs.
const terminal = Layer.unwrap(
  Effect.promise(async () =>
    Layer.mergeAll(
      (await import("@effect/platform-node-shared/NodeTerminal")).layer,
      Path.layer,
      FileSystem.layerNoop({}),
    ),
  ),
);

const ask = <A>(prompt: Prompt.Prompt<A>) =>
  process.stdin.isTTY
    ? Prompt.run(prompt).pipe(Effect.provide(terminal))
    : Effect.fail(
        new ConfigError(
          "There is no terminal to ask in. Pass --yes to take the defaults, with flags such as --db postgres.",
        ),
      );

/**
 * The options, with each one the command line did not give asked for. With `yes`
 * nothing is asked and a missing option takes its default.
 */
export function resolveOptions(given: Given, yes: boolean) {
  const value = <A>(
    given: A | undefined,
    fallback: A,
    prompt: () => Prompt.Prompt<A>,
  ) =>
    given !== undefined
      ? Effect.succeed(given)
      : yes
        ? Effect.succeed(fallback)
        : ask(prompt());
  const confirm = (key: "agent" | "install" | "git", message: string) =>
    value(given[key], DEFAULTS[key], () =>
      Prompt.Confirm({ message, initial: DEFAULTS[key] }),
    );
  return Effect.gen(function* () {
    if (given.template === "fullstack")
      return yield* Effect.fail(
        new ConfigError(
          "The fullstack template is coming soon. Use --template api.",
        ),
      );
    if (yes && given.name === undefined)
      return yield* Effect.fail(
        new ConfigError("Pass a project name: brick new my-app --yes"),
      );
    const name =
      given.name ??
      (yield* ask(
        Prompt.String({
          message: "Project name",
          validate: (text) => {
            const problem = text
              ? (nameProblem(text) ?? targetProblem(resolve(text)))
              : "Enter a name, such as my-app";
            return problem ? Effect.fail(problem) : Effect.succeed(text);
          },
        }),
      ));
    // Before the other questions, so a folder that cannot be used costs no answers.
    const problem = nameProblem(name) ?? targetProblem(resolve(name));
    if (problem) return yield* Effect.fail(new ConfigError(problem));
    const database = yield* value(given.database, DEFAULTS.database, () =>
      Prompt.Select<Database>({
        message: "Database",
        choices: [
          {
            title: "SQLite",
            value: "sqlite",
            description: "A file, nothing to install",
          },
          {
            title: "Postgres",
            value: "postgres",
            description: "Adds a docker-compose.yml",
          },
        ],
      }),
    );
    const template = yield* value(given.template, DEFAULTS.template, () =>
      Prompt.Select<Template>({
        message: "Template",
        choices: [
          {
            title: "api",
            value: "api",
            description:
              "A service, a resource, an event, a listener and tests",
          },
          {
            title: "fullstack (coming soon)",
            value: "fullstack",
            description: "The api plus a TanStack Start frontend",
            disabled: true,
          },
        ],
      }),
    );
    const agent = yield* confirm(
      "agent",
      "Set up a coding agent? (Brick skill, AGENTS.md, MCP)",
    );
    const install = yield* confirm("install", "Install the packages?");
    const git = yield* confirm("git", "Create a git repository?");
    return {
      name,
      database,
      template,
      agent,
      install,
      git,
    } satisfies NewOptions;
  });
}

// ---- the command ----

/** Run `command` in `cwd` with the terminal shared; fails with `what` when it exits non-zero. */
async function run(what: string, command: string[], cwd: string) {
  const code = await Bun.spawn(command, {
    cwd,
    // The current environment, so a GIT_* identity set at run time reaches git.
    env: { ...process.env },
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  }).exited;
  if (code !== 0)
    throw new ConfigError(
      `${what} failed (exit ${code}). The app is written; run it again in ${cwd}.`,
    );
}

/** What `brick new` prints once the app exists. */
export function nextSteps(options: NewOptions, dir: string): string {
  const folder =
    dir === process.cwd() ? undefined : relative(process.cwd(), dir) || ".";
  const steps = [
    ...(folder ? [`cd ${folder}`] : []),
    ...(options.install ? [] : ["bun install", "bun run db:generate"]),
    ...(options.database === "postgres" ? ["docker compose up -d"] : []),
    "bun dev",
  ];
  return `
Created ${basename(dir)} (${options.database === "postgres" ? "Postgres" : "SQLite"}, ${options.template} template).

Next:
${steps.map((step) => `  ${step}`).join("\n")}

API         http://localhost:4000
Dashboard   http://127.0.0.1:9400
Agent MCP   claude mcp add --transport http brick http://127.0.0.1:9400/mcp
`;
}

/** Write the app, install its packages, write its first migration and start its repository. */
export async function createApp(
  options: NewOptions,
  cwd: string,
  brickkit: BrickkitPackages,
): Promise<string> {
  const dir = resolve(cwd, options.name);
  scaffold(dir, options, brickkit);
  await writeManifest(dir);
  // Before the install, so an install that fails still leaves a repository.
  // A folder that already has .git (a clone) keeps it, and gets no commit.
  const initGit =
    options.git &&
    !existsSync(join(dir, ".git")) &&
    (await run("git init", ["git", "init", "--quiet"], dir).then(
      () => true,
      (error) => {
        console.warn(`Skipped git: ${error.message}`);
        return false;
      },
    ));
  if (options.install) {
    // The app's `prepare` runs `skills sync`, which refuses to write a new
    // skills-lock.json in CI. A new app has none yet, so sync it here unfrozen.
    await run(
      "bun install",
      [
        process.execPath,
        "install",
        ...(options.agent ? ["--ignore-scripts"] : []),
      ],
      dir,
    );
    if (options.agent)
      await run(
        "skills sync",
        [
          join(dir, "node_modules/.bin/skills"),
          "sync",
          "-y",
          "--no-frozen-lockfile",
        ],
        dir,
      );
    await run(
      "brick db generate",
      [
        join(dir, "node_modules/.bin/brick"),
        "db",
        "generate",
        "--name",
        "init",
      ],
      dir,
    );
  }
  // The lockfiles (bun.lock, skills-lock.json) belong in the first commit.
  if (initGit)
    try {
      await run("git add", ["git", "add", "--all"], dir);
      await run(
        "git commit",
        [
          "git",
          "commit",
          "--quiet",
          "--message",
          "chore: create the app with brick new",
        ],
        dir,
      );
    } catch (error) {
      console.warn(`Skipped the first commit: ${(error as Error).message}`);
    }
  return dir;
}
