import { Effect } from "effect";
import type { Handled, Yielded } from "./handler";

/**
 * What a `guard` returns: `Handled` with nothing in it. `void` alone would accept
 * any value, as `Effect<boolean>` is assignable to `Effect<void>`; a union with
 * `void` accepts only its members. No value has the second member's type: it is
 * the sentence the compiler shows, so the union has no name that would hide it.
 */
export type Guarded<E, R, G extends Yielded = never, N = never> = Handled<
  void | {
    readonly "a guard fails to refuse the call and succeeds with nothing": never;
  },
  E,
  R,
  G,
  N
>;

/** `Guarded` for a guard whose errors and requirements are not tracked. A guard may delegate to one. */
export type AnyGuarded = Guarded<unknown, any, Yielded, any>;

/**
 * Runs a `guard`: it passes when the effect succeeds with nothing, and refuses
 * by failing. Any other value, `false` or `null` or `0` or `""`, is a guard
 * written as the boolean `authorize` it replaced; letting it through would open
 * what the author meant to close, and refusing it as a 403 would hide the bug,
 * so it is a defect (500) at every place a guard runs.
 * The type of a guard (`Guarded`) refuses it first. It misses a value on one of two
 * branches (`ok ? Effect.void : Effect.succeed(false)` is an `Effect<void>`), a cast and an `any`.
 */
export const runGuard = <E, R>(
  owner: string,
  guard: Effect.Effect<unknown, E, R>,
): Effect.Effect<void, E, R> =>
  Effect.flatMap(guard, (verdict) =>
    verdict === undefined
      ? Effect.void
      : Effect.die(
          new Error(
            `${owner}: guard returned ${JSON.stringify(verdict) ?? String(verdict)}. A guard fails to refuse the call (yield* new Forbidden()) and succeeds with nothing to allow it; it does not return a boolean.`,
          ),
        ),
  );

const REMOVED = {
  context:
    "`context` is gone: declare `middleware: [...]` on the service, which provides the caller as a service (see `Brick.Middleware`)",
  listeners:
    "`listeners` is gone: declare each one on its service, `service.listener({ name, on, run })`, and give Brick.App the service",
  secrets:
    "`secrets` is gone: a plugin lists Effect Config values in `config`, a service in its own `config`, and an app sets values with a ConfigProvider in its `layer`",
  schedules:
    "`schedules` is gone: declare each one on its service, `schedule(service, { name, cron, run })` of @brickkit/schedules, and give Brick.App the service",
  files:
    "`files` is gone: list what `files(name)` of @brickkit/files returns in the `uses` of a service whose handlers use it, and Brick.App finds it there (`bun add @brickkit/files`)",
  identity:
    "`identity` is gone from the service: declare it on the middleware, `Brick.Middleware({ provides, resolve, identity })`",
};

/**
 * Refuses an option an earlier version took, where it would otherwise be
 * ignored: a call left open that its author meant to protect, or a listener
 * that never runs.
 *
 * @throws When `config` still has one of `keys`.
 */
export function rejectRemoved(
  owner: string,
  config: object,
  keys: readonly (keyof typeof REMOVED)[],
): void {
  for (const key of keys)
    if ((config as Record<string, unknown>)[key] !== undefined)
      throw new Error(`${owner}: ${REMOVED[key]}.`);
}

const TELEMETRY_MOVED =
  "Brick: telemetry moved to a package. Run bun add @brickkit/telemetry, and write use: [telemetry({ otlp })]. Without `otlp`, take the option out.";

/** The type of the old `telemetry` option: the compiler prints it, which says what to write. */
export type TelemetryMoved = typeof TELEMETRY_MOVED;

/**
 * Refuses the `telemetry` option of an earlier version, `false` too: ignored,
 * the app would run on without its traces.
 *
 * @throws When `config` has it.
 */
export function refuseTelemetryOption(config: object): void {
  if ((config as { telemetry?: unknown }).telemetry !== undefined)
    throw new Error(TELEMETRY_MOVED);
}

/**
 * Refuses `workflow: true`, which an earlier version took: ignored, `run` would
 * run without being durable.
 *
 * @throws When `config` has it.
 */
export function rejectWorkflowOption(owner: string, config: object): void {
  if ((config as { workflow?: unknown }).workflow)
    throw new Error(
      `${owner}: \`workflow: true\` is gone. Install @brickkit/workflows (\`bun add @brickkit/workflows\`), and write \`run: durable(run)\`.`,
    );
}

/** The names an author writes to limit who may call something, or how often. */
export type AccessOption =
  | "guard"
  | "access"
  | "scope"
  | "middleware"
  | "rateLimit"
  | "public";

const ON_SERVICE =
  'Middleware goes on the service: Brick.Service(name, { middleware: [...] }). What is `public: true`, and a crud() with `access: "public"`, skips it';
const NESTED = "Write its options directly in `access`";
const EACH_LIMIT =
  "Give each action, command, crud(), webhook and endpoint its own `rateLimit`";
/** For what holds other definitions. No text about `public` says to write it elsewhere: that would open the app. */
const EACH = {
  access: "Give each crud(), command and record action its own `access`",
  scope:
    "Rows are limited by the `scope` in the `access` of each crud(), command and record action",
  public:
    "Remove it. `public: true` on an action opens that action to anyone: it skips the service's middleware",
} as const;
const ACTION = {
  access:
    "Only crud(), a command and a record action (`resource.action({ record: true })`) take `access`. Refuse the call in `guard`",
  scope:
    "`scope` goes inside the `access` of crud(), a command or a record action. Limit the rows in the query of `execute`",
  middleware: ON_SERVICE,
} as const;
const RECORD_ACTION = {
  scope: "Put `scope` inside `access`: access: { scope }",
  middleware: ON_SERVICE,
} as const;
const SOCKET = {
  access: "A socket has no `access`. Refuse the connection in `guard`",
  scope: "A socket has no `scope`. Refuse the connection in `guard`",
  middleware: ON_SERVICE,
} as const;
const VERIFY = "`verify` is the check of a webhook";
const CRUD_PUBLIC =
  'Remove it. `access` decides who may call, and `access: "public"` would open every operation to anyone';
const FIELD =
  "A field has no access options. The `access` of crud() decides who may call and which rows they reach, and `scrub` hides a value";
const CRUD_ROUTE = {
  guard:
    "Check it in the one `guard` inside `access`, which is told the `operation`",
  access: "crud() has one `access` for all its operations, beside `fields`",
  middleware: ON_SERVICE,
  rateLimit:
    "Put `rateLimit` beside `access`. It takes limits by operation: rateLimit: { create: { per, max, windowMs } }",
  public: CRUD_PUBLIC,
} as const;
const PLUGIN_CHECK =
  "Refuse the caller in the `guard` of each action that the plugin registers, and in the `handler` of each endpoint";
const PLUGIN_ROUTE = {
  guard: PLUGIN_CHECK,
  access: PLUGIN_CHECK,
  middleware: ON_SERVICE,
  rateLimit: "Give each action that the plugin registers its own `rateLimit`",
  public: EACH.public,
} as const;
const ANYONE =
  "Anyone may open what `static` and `reference` serve. Serve what is private from an endpoint, and refuse the caller in its `middleware`";

/**
 * For each kind of definition, the access options that it does not read, and
 * what to write instead. Ignored in silence, each would leave open what its
 * author meant to close. An option that is not listed is one the kind reads:
 * `ignored-options.test.ts` tries them all. No kind reads `authorize`.
 */
export const IGNORED = {
  app: {
    ...EACH,
    guard:
      "Give each action, command, tool and socket, and the `access` of each crud(), its own `guard`, and each endpoint its own `middleware`",
    middleware:
      "Middleware goes on each service, Brick.Service(name, { middleware: [...] }), and on each endpoint, which does not run the middleware of a service",
    rateLimit: EACH_LIMIT,
  },
  service: {
    ...EACH,
    guard:
      "Give each action, command, tool and socket, and the `access` of each crud(), its own `guard`, or refuse the caller in a `middleware`",
    rateLimit: EACH_LIMIT,
  },
  resource: {
    ...EACH,
    guard:
      "Give each action and command, and the `access` of crud(), its own `guard`",
    middleware: ON_SERVICE,
    rateLimit: EACH_LIMIT,
  },
  /** A child table of a resource. */
  child: {
    guard: "Refuse the caller in the `guard` of each command",
    access: "A command reaches the children through its own `access`",
    scope: "A command reaches the children through the `scope` of its `access`",
    middleware: ON_SERVICE,
    rateLimit: EACH_LIMIT,
    public: EACH.public,
  },
  crud: {
    guard: "Put `guard` inside `access`: access: { guard, scope }",
    scope: "Put `scope` inside `access`: access: { guard, scope }",
    middleware: ON_SERVICE,
    public: CRUD_PUBLIC,
  },
  crudAccess: {
    access: NESTED,
    middleware: ON_SERVICE,
    rateLimit: "Put `rateLimit` beside `access`, not inside it",
    public: CRUD_PUBLIC,
  },
  crudField: {
    guard: FIELD,
    access: FIELD,
    scope: FIELD,
    middleware: ON_SERVICE,
    rateLimit: "Put `rateLimit` beside `fields`, not inside it",
    public: CRUD_PUBLIC,
  },
  /** `operations`, `hooks` and `routes` of crud(), and what `operations` holds for one operation. */
  crudOperation: {
    ...CRUD_ROUTE,
    scope:
      "Return it from the one `scope` inside `access`, which is told the `operation`",
  },
  /** What `routes` of crud() holds for one operation. Its `scope` is the scope of the route. */
  crudRoute: CRUD_ROUTE,
  action: ACTION,
  tool: ACTION,
  /** Its `scope` is the scope of its route. */
  pluginAction: { access: ACTION.access, middleware: ON_SERVICE },
  recordAction: RECORD_ACTION,
  command: RECORD_ACTION,
  /** The `access` of a record action or a command, and of `loadRecord`. */
  recordAccess: {
    guard: "Put `guard` beside `access`, not inside it",
    access: NESTED,
    middleware: ON_SERVICE,
    rateLimit: "Put `rateLimit` beside `access`, not inside it",
    public:
      'Remove it. Beside `access`, `public: true` would skip the service\'s middleware, and `access: "public"` would load any row',
  },
  socket: {
    ...SOCKET,
    rateLimit:
      "A socket has no rate limit. Count in `guard`, which runs before every message",
  },
  rawSocket: {
    ...SOCKET,
    rateLimit:
      "A raw socket has no rate limit. `maxConnections` caps the open connections",
  },
  webhook: {
    guard: VERIFY,
    access: VERIFY,
    scope: VERIFY,
    middleware: VERIFY,
    public: `Remove it. A webhook always skips the service's middleware, and ${VERIFY}`,
  },
  endpoint: {
    guard: "Refuse the caller in the `middleware` of the endpoint",
    access: "Refuse the caller in the `middleware` of the endpoint",
    scope: "Limit the rows in `handler`",
    public:
      "Remove it. An endpoint runs only the `middleware` that it lists itself, and without one anyone may call it",
  },
  /** Its `scope` is the scope of its route. */
  pluginEndpoint: {
    guard: "Refuse the caller in `handler`, or use routes.action",
    access: "Refuse the caller in `handler`, or use routes.action",
    middleware: ON_SERVICE,
    rateLimit: "Use routes.action, which takes `rateLimit`",
  },
  plugin: {
    ...PLUGIN_ROUTE,
    scope:
      "Limit the rows in the actions and endpoints that the plugin registers",
    middleware:
      "Middleware for every request goes in the `app` part of Brick.Plugin: app: ({ middleware }) => middleware(...)",
  },
  /** What `routes` of a plugin holds for one route. Its `scope` is the scope of the route. */
  pluginRoute: PLUGIN_ROUTE,
  middleware: {
    ...EACH,
    guard: "Refuse the caller in `resolve`",
    middleware:
      "List each middleware on the service, in order: Brick.Service(name, { middleware: [First, Second] })",
    rateLimit: EACH_LIMIT,
  },
  /** `static` and `reference` of the app. */
  pages: {
    guard: ANYONE,
    access: ANYONE,
    scope: ANYONE,
    middleware: ANYONE,
    rateLimit: ANYONE,
    public: `Remove it. ${ANYONE}`,
  },
  /** The options of `createMcpRegistry` and of `createMcpHandler`. */
  mcp: {
    ...EACH,
    guard: "Give each tool its own `guard`",
    middleware: ON_SERVICE,
    rateLimit: "Give each tool its own `rateLimit`",
  },
} as const satisfies Record<string, Partial<Record<AccessOption, string>>>;

type Kind = keyof typeof IGNORED;

/** Never set: the compiler prints what to write instead of an option that this kind does not read. `public` opens nothing there, so it is only a warning at run time. */
export type Ignored<K extends Kind> = {
  readonly [
    O in Exclude<keyof (typeof IGNORED)[K], "public">
  ]?: (typeof IGNORED)[K][O];
};

const isOn = (value: unknown) =>
  Boolean(value) && !(Array.isArray(value) && !value.length);
const warned = new Set<string>();

/**
 * Refuses an access option that this kind of definition does not read, unless
 * it is off (`undefined`, `null`, `false` or `[]`). Any other unknown key passes.
 * A `public` that is ignored opens nothing, so it is only a warning, once.
 *
 * @throws When `config` has one.
 */
export function refuseIgnored(kind: Kind, owner: string, config: object): void {
  const given = config as Record<string, unknown>;
  const table: Partial<Record<AccessOption, string>> = IGNORED[kind];
  const refuse = (option: string, instead: string) => {
    throw new Error(
      `${owner}: \`${option}\` would be ignored here. ${instead}.`,
    );
  };
  if (given.authorize !== undefined)
    refuse(
      "authorize",
      `\`authorize\` is gone: use \`guard\`, which fails to refuse the call (yield* new Forbidden()) instead of returning a boolean${table.guard ? `. ${table.guard}` : ""}`,
    );
  // A webhook refused any `guard` before this table, `false` included.
  if (kind === "webhook" && given.guard !== undefined) refuse("guard", VERIFY);
  for (const [option, instead] of Object.entries(table)) {
    const value = given[option];
    if (option !== "public") {
      if (isOn(value)) refuse(option, instead);
      continue;
    }
    // In an app's options, `public` may well be the folder of its front end.
    if (kind === "app" && value !== true) continue;
    if (!value && !(kind === "webhook" && value === false)) continue;
    const message = `[Brick] ${owner}: \`public\` is ignored here. ${instead}.`;
    if (!warned.has(message)) console.warn(message);
    warned.add(message);
  }
}

/** `refuseIgnored` for each value of a map by name. */
export function refuseIgnoredIn(kind: Kind, owner: string, map: object): void {
  for (const [name, value] of Object.entries(map))
    if (typeof value === "object" && value !== null)
      refuseIgnored(kind, `${owner} '${name}'`, value);
}

/**
 * Refuses what a class or a prototype holds where Brick copies the own keys of
 * a config: the copy would lose it.
 *
 * @throws When one of `names` is not an own key, and its value protects.
 */
export function refuseInherited(
  owner: string,
  config: object,
  names: readonly string[],
  protects: (value: unknown) => boolean = isOn,
): void {
  for (const name of names)
    if (
      !Object.prototype.propertyIsEnumerable.call(config, name) &&
      protects((config as Record<string, unknown>)[name])
    )
      throw new Error(
        `${owner}: \`${name}\` comes from a class or a prototype, and would be lost here. Pass a plain object that holds \`${name}\` itself.`,
      );
}
