import {
  Cause,
  Config,
  ConfigProvider,
  Context,
  Effect,
  Exit,
  Layer,
  Redacted,
} from "effect";

/** A setting: the text itself, or an Effect `Config` that Brick reads from the running app's `ConfigProvider`. */
export type Setting =
  | string
  | Config.Config<string>
  | Config.Config<Redacted.Redacted<string>>;

export type AnyConfig = Config.Config<unknown>;
/** What an app, a service or a plugin lists in `config`. */
export type ConfigRecord = Readonly<Record<string, Config.Config<any>>>;

/** Throws for a value in `config` that is no `Config`. `owner` is who lists it. */
export function checkRecord(owner: string, config: ConfigRecord): void {
  for (const [key, value] of Object.entries(config))
    if (!Config.isConfig(value))
      throw new Error(
        `${owner}: config.${key} is not an Effect Config, such as Config.Redacted("STRIPE_KEY") from effect.`,
      );
}

// One for all copies of this package, as for `BrickError`: a secret may be read by another copy than the one that asks.
const CONFIG_PROBLEM = Symbol.for("brickkit.core.config-problem");

/**
 * Config that is missing or wrong. It names the variables, and never holds a
 * value: not in the message, and not in a cause.
 */
export class ConfigProblem extends Error {
  get [CONFIG_PROBLEM]() {
    return true;
  }
  static override [Symbol.hasInstance](value: unknown): boolean {
    return (
      (value as { [CONFIG_PROBLEM]?: true } | null | undefined)?.[
        CONFIG_PROBLEM
      ] === true
    );
  }
  override readonly name = "ConfigProblem";
  constructor(
    readonly missing: readonly string[],
    /** Each variable, with what it should be when that can be said without its value. */
    readonly invalid: readonly string[],
    note = "",
  ) {
    super(
      [
        ...(missing.length
          ? [
              `Missing required config: ${missing.join(", ")}. Set ${missing.length > 1 ? "them" : "it"} in .env (local) or the environment (prod)`,
            ]
          : []),
        ...(invalid.length ? [`Invalid config: ${invalid.join(", ")}`] : []),
      ].join("; ") + note,
    );
  }
}

const ABSENT = Symbol("absent");
type Asked = Map<string, string | undefined>;

/** Runs `config` against `provider`, and notes each name it asks for with the text it was given. */
const evaluate = (
  config: AnyConfig,
  provider: ConfigProvider.ConfigProvider,
): Effect.Effect<{ asked: Asked; exit: Exit.Exit<unknown, unknown> }> =>
  Effect.suspend(() => {
    const asked: Asked = new Map();
    const recording = ConfigProvider.make((path) =>
      Effect.tap(provider.load(path), (node) =>
        Effect.sync(() => {
          // As `ConfigProvider.fromEnv` names a path.
          const name = path.join("_");
          if (name) asked.set(name, node && (node.value ?? ""));
        }),
      ),
    );
    // A default stands in for absence alone, so it tells a missing value from a wrong one.
    return Effect.map(
      Effect.exit(Config.withDefault(config, ABSENT).parse(recording)),
      (exit) => ({ asked, exit }),
    );
  });

const nothing = ConfigProvider.make(() => Effect.succeed(undefined));
/** Always the same text, as wrong as can be: what a config says of it says nothing of another value. */
const probe = (text: string) =>
  ConfigProvider.make(() => Effect.succeed(ConfigProvider.makeValue(text)));
const PROBES = ["\u0000brick", "-1.5"].map(probe);

const askedOfNothing = (config: AnyConfig) =>
  Effect.map(evaluate(config, nothing), ({ asked }) => [...asked.keys()]);

/**
 * The names of the variables a config reads, found by running it against a
 * provider that has none. shortcut: a config that picks its next variable by the
 * value of another (`Config.flatMap`) shows only the first, a struct read from
 * one path shows that path, and a provider that renames is not seen. A `Config`
 * would have to list its names for more.
 */
export function configNames(config: AnyConfig): string[] {
  const exit = Effect.runSyncExit(askedOfNothing(config));
  return Exit.isSuccess(exit) ? exit.value : [];
}

/** What a failed config expected, when the text cannot depend on the value: it is the same for a probe. */
const expectation = (config: AnyConfig, exit: Exit.Exit<unknown, unknown>) =>
  Effect.gen(function* () {
    const textOf = (failed: Exit.Exit<unknown, unknown>) => {
      const error = Exit.isFailure(failed) && Cause.squash(failed.cause);
      const cause = error instanceof Config.ConfigError ? error.cause : error;
      return cause instanceof Error ? cause.message : undefined;
    };
    const text = textOf(exit);
    if (text === undefined) return undefined;
    for (const provider of PROBES)
      if (textOf((yield* evaluate(config, provider)).exit) === text)
        return text.split("\n  at ")[0];
    return undefined;
  });

/** Reads one config. Fails with the names of what is missing or wrong. */
const readFrom = <A>(
  config: Config.Config<A>,
  provider: ConfigProvider.ConfigProvider,
): Effect.Effect<A, ConfigProblem> =>
  Effect.gen(function* () {
    const { asked, exit } = yield* evaluate(config, provider);
    if (Exit.isSuccess(exit) && exit.value !== ABSENT) return exit.value as A;
    const fixed = new Set(yield* askedOfNothing(config));
    const given = [...asked.values()].filter((value) => !!value) as string[];
    // A name built from a value (`${env}_HOST`) would show that value.
    const names = [...asked].filter(
      ([name]) =>
        fixed.has(name) || !given.some((value) => name.includes(value)),
    );
    const pick = (found: boolean) =>
      names
        .filter(([, value]) => (value !== undefined) === found)
        .map(([name]) => name);
    if (Exit.isSuccess(exit)) {
      const missing = pick(false);
      return yield* Effect.fail(
        new ConfigProblem(
          missing.length
            ? missing
            : [`a variable that ${pick(true).join(", ")} picks`],
          [],
        ),
      );
    }
    const expected = yield* expectation(config, exit);
    const wrong = pick(true);
    return yield* Effect.fail(
      new ConfigProblem(
        [],
        [
          `${(wrong.length ? wrong : pick(false)).join(", ") || "a config without a name"}${expected ? ` (${expected})` : ""}`,
        ],
      ),
    );
  });

/** The readers of one app, by the provider they read from, so the checks before and after its layer read each value once. */
export type ConfigReaders = WeakMap<
  ConfigProvider.ConfigProvider,
  AppConfig["Service"]
>;

const readerOf = (
  readers: ConfigReaders,
  provider: ConfigProvider.ConfigProvider,
): AppConfig["Service"] => {
  let reader = readers.get(provider);
  if (!reader) {
    const known = new Map<AnyConfig, unknown>();
    reader = {
      records: new WeakMap(),
      read: <A>(config: Config.Config<A>) =>
        known.has(config)
          ? Effect.succeed(known.get(config) as A)
          : Effect.tap(readFrom(config, provider), (value) =>
              Effect.sync(() => known.set(config, value)),
            ),
    };
    readers.set(provider, reader);
  }
  return reader;
};

/** The config of one running app, each value read once from the app's own `ConfigProvider`. */
export class AppConfig extends Context.Service<
  AppConfig,
  {
    readonly read: <A>(
      config: Config.Config<A>,
    ) => Effect.Effect<A, ConfigProblem>;
    /** `ctx.config` of a service, by its `config` option. */
    readonly records: WeakMap<ConfigRecord, object>;
  }
>()("@brickkit/core/AppConfig") {
  static readonly layer = (readers: ConfigReaders) =>
    Layer.effect(AppConfig)(
      Effect.map(ConfigProvider.ConfigProvider, (provider) =>
        readerOf(readers, provider),
      ),
    );
}

/** What was read while the app's own layer was built, before its `ConfigProvider` was known. */
export const EarlyReads = Context.Reference<
  { config: AnyConfig; provider: ConfigProvider.ConfigProvider }[] | undefined
>("@brickkit/core/EarlyReads", { defaultValue: () => undefined });

/** Reads a config: once per app inside one, and straight from the fiber's `ConfigProvider` outside. */
const readConfig = <A>(
  config: Config.Config<A>,
): Effect.Effect<A, ConfigProblem> =>
  Effect.gen(function* () {
    const app = yield* Effect.serviceOption(AppConfig);
    if (app._tag === "Some") return yield* app.value.read(config);
    const provider = yield* ConfigProvider.ConfigProvider;
    (yield* EarlyReads)?.push({ config, provider });
    return yield* readFrom(config, provider);
  });

/** The text of a setting. */
export const readSetting = (
  setting: Setting | Redacted.Redacted<string>,
): Effect.Effect<string, ConfigProblem> =>
  typeof setting === "string"
    ? Effect.succeed(setting)
    : Effect.map(
        Redacted.isRedacted(setting)
          ? Effect.succeed(setting)
          : readConfig(
              setting as Config.Config<string | Redacted.Redacted<string>>,
            ),
        (value) => (Redacted.isRedacted(value) ? Redacted.value(value) : value),
      );

/**
 * The `ctx.config` of a service. A value that cannot be read throws only when a
 * handler reaches for it, so a test needs just the ones its calls use; an app
 * that starts has checked them all.
 */
export const readRecord = (record: ConfigRecord): Effect.Effect<object> =>
  Effect.gen(function* () {
    const app = yield* Effect.serviceOption(AppConfig);
    const records = app._tag === "Some" ? app.value.records : undefined;
    const known = records?.get(record);
    if (known) return known;
    let whole = true;
    const values = {};
    for (const [key, config] of Object.entries(record)) {
      const exit = yield* Effect.exit(readConfig(config));
      if (Exit.isSuccess(exit))
        Object.defineProperty(values, key, {
          value: exit.value,
          enumerable: true,
        });
      else {
        whole = false;
        Object.defineProperty(values, key, {
          get: () => {
            throw Cause.squash(exit.cause);
          },
        });
      }
    }
    Object.freeze(values);
    if (whole) records?.set(record, values);
    return values;
  });

/** Each config of a plugin as an Effect of its value, for a handler to `yield*`: the app checked it at start, so it declares no error. */
export const readable = (record: ConfigRecord = {}) =>
  Object.freeze(
    Object.fromEntries(
      Object.entries(record).map(([key, config]) => [
        key,
        Effect.orDie(readConfig(config)),
      ]),
    ),
  );

/** The names of what is missing and wrong among `configs`. */
const problemsOf = (configs: Iterable<AnyConfig>) =>
  Effect.gen(function* () {
    const missing = new Set<string>();
    const invalid = new Set<string>();
    for (const config of new Set(configs)) {
      const exit = yield* Effect.exit(readConfig(config));
      if (Exit.isSuccess(exit)) continue;
      const problem = Cause.squash(exit.cause);
      if (!(problem instanceof ConfigProblem))
        return yield* Effect.die(problem);
      for (const name of problem.missing) missing.add(name);
      for (const name of problem.invalid) invalid.add(name);
    }
    return { missing, invalid };
  });

/** Fails with every problem of `configs` at once. */
export const checkConfigs = (
  configs: Iterable<AnyConfig>,
): Effect.Effect<void, ConfigProblem> =>
  Effect.flatMap(problemsOf(configs), ({ missing, invalid }) =>
    missing.size || invalid.size
      ? Effect.fail(new ConfigProblem([...missing], [...invalid]))
      : Effect.void,
  );

/** Where a `ConfigProvider` goes in the app's `layer`, for the errors about one that is beside it. */
export const PROVIDE_AROUND =
  "around the whole of it, as Layer.provideMerge(layer, ConfigProvider.layer(...)): a layer beside it is built without it.";

/**
 * What migrations and patches run before they apply anything, told whether
 * there is something to apply. While the app's own layer is built at a start it
 * is the app's config check, so a start that cannot succeed leaves the database
 * as it was. With nothing to apply it only warns, once per app. Anywhere else it
 * does nothing.
 */
export const BeforeSchemaChange = Context.Reference<
  (pending: boolean) => Effect.Effect<void, ConfigProblem>
>("@brickkit/core/BeforeSchemaChange", {
  defaultValue: () => () => Effect.void,
});

/**
 * The check for `BeforeSchemaChange`. Nobody can tell whether a layer holds a
 * `ConfigProvider` before it is built, so a value may be in the provider around
 * the app or in the one around the schema change.
 */
export const schemaChangeCheck = (
  configs: () => readonly AnyConfig[],
  readers: ConfigReaders,
): Effect.Effect<(pending: boolean) => Effect.Effect<void, ConfigProblem>> =>
  Effect.map(ConfigProvider.ConfigProvider, (around) => {
    let warned = false;
    const checkWith = (provider: ConfigProvider.ConfigProvider) =>
      Effect.provideService(
        checkConfigs(configs()),
        AppConfig,
        readerOf(readers, provider),
      );
    const check = Effect.flatMap(ConfigProvider.ConfigProvider, (provider) =>
      provider === around
        ? checkWith(around)
        : Effect.catch(checkWith(around), () => checkWith(provider)),
    );
    const warn = (problem: ConfigProblem) =>
      Effect.sync(() => {
        if (warned) return;
        warned = true;
        console.warn(
          `[Brick] The migrations and patches in the app's \`layer\` do not see all of the app's config, so the next pending one will stop the start. ${problem.message}. If a ConfigProvider in that \`layer\` has the value, provide it ${PROVIDE_AROUND}`,
        );
      });
    return (pending) => (pending ? check : Effect.catch(check, warn));
  });

/**
 * What a layer of the app failed with, when that was config: with every other
 * problem of `configs`, and without the value that Effect's own error may quote.
 * `undefined` for any other failure. shortcut: a layer that reads from a provider
 * of its own has a wrong value called missing, as only the app's is looked at.
 */
export const withOtherProblems = (
  error: unknown,
  configs: Iterable<AnyConfig>,
  note: string,
): Effect.Effect<ConfigProblem | undefined> =>
  Effect.gen(function* () {
    const own = error instanceof Config.ConfigError;
    if (!own && !(error instanceof ConfigProblem)) return undefined;
    const { missing, invalid } = yield* problemsOf(configs);
    if (own) {
      const { cause } = error;
      const path =
        "issue" in cause && cause.issue._tag === "Pointer"
          ? cause.issue.path.map(String)
          : [];
      const provider = yield* ConfigProvider.ConfigProvider;
      const found = yield* Effect.exit(provider.load(path));
      (Exit.isSuccess(found) && found.value === undefined
        ? missing
        : invalid
      ).add(path.join("_") || "a config without a name");
    } else {
      for (const name of error.missing) missing.add(name);
      for (const name of error.invalid) invalid.add(name);
    }
    return new ConfigProblem([...missing], [...invalid], own ? "" : note);
  });

// One for all copies of this package: a verifier that one copy made is checked at the start of an app of another.
const HELD = Symbol.for("brickkit.core.held-configs");
// Not `??=`: with it on `globalThis`, Bun's compiler keeps every API of Bun in the executable.
/** The configs a value was made with (a database, a driver, a verifier), for the check at start. */
const held: WeakMap<object, readonly AnyConfig[]> =
  (globalThis as any)[HELD] ?? new WeakMap();
(globalThis as any)[HELD] = held;

/** Notes which of `settings` are a `Config`, on the value made with them. */
export function holdConfigs<T extends object>(
  owner: T,
  settings: Iterable<unknown>,
): T {
  const configs = [...settings].filter(Config.isConfig);
  if (configs.length) held.set(owner, configs);
  return owner;
}

export const configsOf = (owner: object | undefined): readonly AnyConfig[] =>
  (owner && held.get(owner)) ?? [];
