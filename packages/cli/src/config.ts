import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  DashboardExtensionOptions,
  DashboardTheme,
} from "./dashboard-extension";

export type { DashboardExtensionOptions, DashboardTheme };

const PRESET_NAMES = ["recommended", "layout", "strict", "plugin"] as const;
const SEVERITIES = ["error", "warn", "off"] as const;
export type LintPreset = (typeof PRESET_NAMES)[number];
export type LintSeverity = (typeof SEVERITIES)[number];

export const DEFAULT_PORT = 4000;
export const DEFAULT_DASHBOARD_PORT = 9400;
export const DEFAULT_HISTORY_DAYS = 90;
export const DEFAULT_OUTDIR = "dist/brick";
/** Project paths a config leaves out, relative to its folder. */
export const PROJECT_DEFAULTS = {
  entry: "src/app.ts",
  services: "src/services",
  generated: "_brick",
} as const;
/** The client contract's name in the generated folder, when `client.output` names none. */
export const CONTRACT_FILE = "contract.ts";
const CONFIG_FILE = "brick.config.ts";

/**
 * What a part of the config may hold. `message` says what is expected, and is
 * what an error names, at the deepest part that has one.
 */
type Spec =
  | { kind: "value"; message: string; is: (value: unknown) => boolean }
  | {
      kind: "object";
      message?: string;
      fields: Record<string, Spec>;
      or?: false;
    }
  | {
      kind: "list" | "map";
      message: string;
      item: (value: unknown) => boolean;
    };

const isString = (value: unknown) => typeof value === "string";
const value = (message: string, is: (value: unknown) => boolean): Spec => ({
  kind: "value",
  message,
  is,
});
const path = (message: string) =>
  value(message, (v) => isString(v) && v.length > 0);
const whole = (min: number, max: number) => (v: unknown) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const port = value("must be a port number", whole(1, 65535));
const flag = value("must be true or false", (v) => typeof v === "boolean");
const HOST_OPTIONS: Record<
  Host["name"],
  Record<string, (v: unknown) => boolean>
> = {
  server: { sleeps: (v) => typeof v === "boolean" },
  vercel: {
    plan: (v) => ["hobby", "pro", "enterprise"].includes(v as string),
    background: (v) => v === "elsewhere",
  },
  cloudflare: {},
};

export const HOST_NAMES = Object.keys(HOST_OPTIONS) as Host["name"][];

function isHost(setting: unknown) {
  if (typeof setting === "string")
    return HOST_NAMES.includes(setting as Host["name"]);
  if (!isPlainObject(setting)) return false;
  const { name, ...options } = setting;
  return (
    HOST_NAMES.includes(name as Host["name"]) &&
    Object.entries(options).every(
      ([key, v]) =>
        v === undefined || HOST_OPTIONS[name as Host["name"]][key]?.(v),
    )
  );
}

const shape = (fields: Record<string, Spec>): Spec => ({
  kind: "object",
  fields,
});
const tokens: Spec = {
  kind: "map",
  message: "must map token names to values",
  item: isString,
};

const names: Spec = {
  kind: "list",
  message: "must be a list of names",
  item: (v) => isString(v) && v.length > 0,
};

/**
 * Project and tooling settings read by the `brick` CLI and its lint rules.
 * Paths are relative to the folder that holds `brick.config.ts`. Runtime
 * behaviour (prefix, docs, telemetry, events, sockets) stays in `Brick.App()`.
 */
const BrickConfigSpec: Spec = {
  kind: "object",
  message: "must default-export defineConfig({ ... })",
  fields: {
    entry: path("must be a file path"),
    services: path("must be a folder path"),
    generated: path("must be a folder path"),
    host: value(
      'must be "server", "vercel" or "cloudflare", or an object with that name and its options: sleeps (server), plan and background (vercel)',
      isHost,
    ),
    client: shape({ output: path("must be a file path") }),
    openapi: shape({ output: path("must be a file path") }),
    dev: shape({
      port,
      frontend: path("must be a command"),
      dashboard: {
        kind: "object",
        message: "must be an object or false",
        or: false,
        fields: {
          port,
          historyDays: value(
            "must be a whole number of days, or 0 for none",
            whole(0, Number.MAX_SAFE_INTEGER),
          ),
        },
      },
    }),
    build: shape({
      outdir: path("must be a folder path"),
      requestLogging: flag,
      compile: flag,
      trim: shape({ allow: names, remove: names, locales: names }),
      bundle: flag,
      plugins: {
        kind: "list",
        message: "must list Bun plugins",
        item: (v) => typeof (v as Bun.BunPlugin | null)?.setup === "function",
      },
      order: path("must be a file path"),
      recordOrder: flag,
    }),
    dashboard: shape({
      extension: path("must be a file path"),
      theme: shape({
        light: tokens,
        dark: tokens,
        radius: path("must be a CSS length"),
        fonts: shape({
          sans: path("must be a font-family value"),
          mono: path("must be a font-family value"),
        }),
      }),
    }),
    lint: shape({
      presets: {
        kind: "list",
        message: `must list presets from ${PRESET_NAMES.join(", ")}`,
        item: (v) => PRESET_NAMES.includes(v as LintPreset),
      },
      rules: {
        kind: "map",
        message: 'must map rule names to "error", "warn" or "off"',
        item: (v) => SEVERITIES.includes(v as LintSeverity),
      },
      ignore: {
        kind: "list",
        message: "must be a list of glob patterns",
        item: (v) => isString(v) && v.length > 0,
      },
      verbs: {
        kind: "list",
        message: 'must be a list of single lowercase words, such as "enrich"',
        item: (v) => isString(v) && /^[a-z][a-z0-9]*$/.test(v as string),
      },
    }),
  },
};

/** Where the app runs, and what that host needs to be told. */
export type Host =
  /** A process that stays up: Docker, Fly.io, Railway, Render, Unkey, a VPS. The default. `sleeps` is for one that stops without traffic. */
  | { name: "server"; sleeps?: boolean }
  | {
      name: "vercel";
      plan?: "hobby" | "pro" | "enterprise";
      /** A worker with `BRICK_ROLE=worker` runs on the same database. */
      background?: "elsewhere";
    }
  /** Deployed by `@brickkit/alchemy`, whose own checks at deploy stay. */
  | { name: "cloudflare" };

/** `host` in the config: a name, or a name with its options. */
export type HostSetting = Host["name"] | Host;

/** What a compiled executable holds: Bun's features, by the names of its `compile.trim`, and the parts of Brick. */
export interface CompileTrim {
  /** Kept though nothing seems to use them, or though Brick leaves them out: `interpreter` (for `eval`), `bundler`, `inspector`. */
  allow?: string[];
  /** Left out though code may use them, such as `webassembly`, or `brick:telemetry` of Brick: a call then throws. */
  remove?: string[];
  /** The only locales `Intl` knows (Linux and Windows). */
  locales?: string[];
}

/** The settings of `brick.config.ts`: every key is optional. */
export interface BrickConfig {
  /** App entry, which exports the app as its default export or as `app` (default `src/app.ts`). */
  entry?: string;
  /** Folder scanned for definition files (default `src/services`). */
  services?: string;
  /** Folder for `services.gen.ts` and the default contract (default `_brick`). */
  generated?: string;
  /** Where the app runs (default `server`). `brick add`, `lint` and `build` say what it cannot run there. */
  host?: HostSetting;
  client?: { output?: string };
  openapi?: { output?: string };
  dev?: {
    port?: number;
    /** Frontend command, started once the client contract exists. Needs `client.output`. */
    frontend?: string;
    dashboard?: false | { port?: number; historyDays?: number };
  };
  build?: {
    outdir?: string;
    requestLogging?: boolean;
    /** Compile the app to machine code, in one executable (`--compile`). */
    compile?: boolean;
    trim?: CompileTrim;
    /**
     * Compile one bundle in place of the app's modules, so functions that nothing calls are left out.
     * `import.meta.url` is then the bundle's, and stack traces name its lines.
     */
    bundle?: boolean;
    /** Bun plugins for `--compile`, before Brick's own. */
    plugins?: Bun.BunPlugin[];
    /** A profile that an executable built with `recordOrder` wrote: what a start needs is laid out together. */
    order?: string;
    /** Build an executable that writes such a profile to `BUN_AOT_ORDER_OUT` when it stops (Linux). */
    recordOrder?: boolean;
  };
  dashboard?: DashboardExtensionOptions;
  lint?: {
    presets?: LintPreset[];
    rules?: Record<string, LintSeverity>;
    ignore?: string[];
    /** Words an action name may start with besides Brick's own list, for `brick/naming`. */
    verbs?: string[];
  };
}

/** Types the config file in the editor; the CLI validates it at load. */
export function defineConfig(config: BrickConfig): BrickConfig {
  return config;
}

/** A user's mistake: a missing file, an invalid config, or flags that conflict. `brick` prints the message alone. */
export class ConfigError extends Error {}

/** The project: its config file, if any, and every path with defaults applied. */
export interface LoadedConfig {
  /** Absolute path of the config file; absent when the project has none. */
  file?: string;
  /** Folder the config's paths are relative to (the working folder without a file). */
  root: string;
  config: BrickConfig;
  /** Absolute paths with defaults applied. */
  entry: string;
  services: string;
  generated: string;
  /** Where the client contract goes: `client.output`, else `<generated>/contract.ts`. */
  contract: string;
  /** Where `brick build` writes: `build.outdir`, else `dist/brick`. */
  outdir: string;
}

/** The nearest `brick.config.ts` in `cwd` or its parents. */
export function findConfigFile(cwd = process.cwd()): string | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const file = join(dir, CONFIG_FILE);
    if (existsSync(file)) return file;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * The project, from `explicit` (`--config`) when given, else the nearest
 * `brick.config.ts`, validated. Without a file, the defaults from `cwd`.
 */
export async function resolveProject(
  explicit?: string,
  cwd = process.cwd(),
): Promise<LoadedConfig> {
  const file = explicit ? resolve(cwd, explicit) : findConfigFile(cwd);
  if (file && !existsSync(file))
    throw new ConfigError(`Brick: config file not found: ${file}`);
  const config: BrickConfig = file
    ? (await import(pathToFileURL(file).href)).default
    : {};
  if (file)
    validateConfig(config, file.endsWith(CONFIG_FILE) ? CONFIG_FILE : file);
  const root = file ? dirname(file) : resolve(cwd);
  const generated = resolve(
    root,
    config.generated ?? PROJECT_DEFAULTS.generated,
  );
  return {
    file,
    root,
    config,
    entry: resolve(root, config.entry ?? PROJECT_DEFAULTS.entry),
    services: resolve(root, config.services ?? PROJECT_DEFAULTS.services),
    generated,
    contract: config.client?.output
      ? resolve(root, config.client.output)
      : join(generated, CONTRACT_FILE),
    outdir: resolve(root, config.build?.outdir ?? DEFAULT_OUTDIR),
  };
}

/**
 * Load and validate the project's config: `explicit` (`--config`) when given,
 * else the nearest `brick.config.ts`. Returns undefined when there is none.
 */
export async function loadConfig(
  explicit?: string,
  cwd = process.cwd(),
): Promise<LoadedConfig | undefined> {
  const project = await resolveProject(explicit, cwd);
  return project.file ? project : undefined;
}

/** The dashboard flags of `brick dev`. */
export interface DevDashboardFlags {
  /** `false` with `--no-dashboard`. */
  dashboard?: boolean;
  dashboardPort?: number;
  historyDays?: number;
  dashboardExtension?: string;
}

/**
 * Whether `brick dev` serves its dashboard, and its port and history, from the
 * config's `dev.dashboard` and the flags. The config can turn it off; a port or
 * history flag turns it back on.
 *
 * @throws ConfigError When a dashboard flag is combined with turning it off.
 */
export function resolveDevDashboard(
  configured: NonNullable<BrickConfig["dev"]>["dashboard"],
  flags: DevDashboardFlags,
): { port?: number; historyDays?: number } | false {
  if (flags.dashboard === false) {
    if (flags.dashboardPort !== undefined)
      throw new ConfigError(
        "Brick: --dashboard-port cannot be combined with --no-dashboard.",
      );
    if (flags.historyDays !== undefined)
      throw new ConfigError(
        "Brick: --history-days cannot be combined with --no-dashboard.",
      );
  }
  const off =
    flags.dashboard === false ||
    (configured === false &&
      flags.dashboardPort === undefined &&
      flags.historyDays === undefined);
  if (off && flags.dashboardExtension)
    throw new ConfigError(
      flags.dashboard === false
        ? "Brick: --dashboard-extension cannot be combined with --no-dashboard."
        : "Brick: --dashboard-extension needs the dashboard, which dev.dashboard: false in the config turns off.",
    );
  if (off) return false;
  const settings = configured || undefined;
  return {
    port: flags.dashboardPort ?? settings?.port,
    historyDays: flags.historyDays ?? settings?.historyDays,
  };
}

/** A port from a flag, else `PORT`, else the config, else 4000; throws outside 1-65535. */
export function resolvePort(
  flag?: number | string,
  configured?: number,
  env = process.env.PORT,
): number {
  const port = Number(flag ?? (env || undefined) ?? configured ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(
      `Invalid port: ${port}. Port must be an integer between 1 and 65535`,
    );
  return port;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Throws on an unknown key, a bad type, or `dev.frontend` without `client.output`. */
export function validateConfig(
  config: unknown,
  label = CONFIG_FILE,
): asserts config is BrickConfig {
  const fail = (message: string): never => {
    throw new ConfigError(`${label}: ${message}`);
  };
  /** `at` names the deepest part with a message, which is what the error reports. */
  const check = (
    spec: Spec,
    found: unknown,
    keys: string[],
    at: { keys: string[]; message: string },
  ): void => {
    const where = spec.message ? { keys, message: spec.message } : at;
    const wrong = () =>
      fail(
        where.keys.length
          ? `${where.keys.join(".")} ${where.message}`
          : where.message,
      );
    if (spec.kind === "value") {
      if (!spec.is(found)) wrong();
    } else if (spec.kind === "object") {
      if (spec.or !== undefined && found === spec.or) return;
      if (!isPlainObject(found))
        return keys.length && !spec.message
          ? fail(`${keys.join(".")} must be an object`)
          : wrong();
      for (const [key, child] of Object.entries(found)) {
        const field = spec.fields[key];
        if (!field) fail(`unknown key ${[...keys, key].join(".")}`);
        else if (child !== undefined)
          check(field, child, [...keys, key], where);
      }
    } else {
      const items =
        spec.kind === "list"
          ? Array.isArray(found) && found
          : isPlainObject(found) && Object.values(found);
      if (!items || !items.every(spec.item)) wrong();
    }
  };
  check(BrickConfigSpec, config, [], { keys: [], message: "" });
  const typed = config as BrickConfig;
  if (typed.dev?.frontend && !typed.client?.output)
    fail("dev.frontend requires client.output");
}
