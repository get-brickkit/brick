import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema, SchemaIssue } from "effect";
import { getTableName, type Table } from "drizzle-orm";
import type { AnySchema } from "./action";
import { actionMeta } from "./action-meta";
import type { BaseContext } from "./context";
import { handler, type AnyHandled } from "./handler";
import { freezeAsBuiltDeps } from "./deps";
import type { EventRef, EventRefs } from "./events/catalog";
import type { EventListener } from "./events/types";
import { INTERNALS, type Internals } from "./plugin-app";
import {
  addHostHooks,
  HOOK_NAMES,
  type HostHooks,
  type PluginHooks,
} from "./plugin-hooks";
import {
  builders,
  setPluginOwner,
  type PluginTableBuilders,
} from "./plugin-tables";
import { hasPlugin } from "./plugin";
import {
  PLUGIN_COMMIT,
  PLUGIN_KIND,
  type PluginRouteRegistrar,
  type ResourcePlugin,
  type ServicePlugin,
} from "./plugin-types";
import type { AnyResource, Resource } from "./resource";
import { definitionSite } from "./definition-site";
import type { SecretRef } from "./secrets";
import { sensitivePointer } from "./sensitive";
import type { AnyService, Service } from "./service";
import { internalsOf } from "./service-internals";
import { brickVersion, satisfiesRange } from "./version";

/*
 * definePlugin: one plugin with a manifest Brick checks (name, supported Brick
 * versions, required plugins, typed options, secrets) and a place for each
 * capability: owned tables, catalog events, host CRUD hooks, routes, and an
 * app part with start/stop lifecycle and middleware. Installing on a service or resource reuses
 * `installPlugin`, so route registration, collision checks and rollback are the
 * same as for the other two kinds.
 */

type Secrets = Record<string, SecretRef<any>>;
type Events = Record<string, AnySchema>;
type OptionsOf<O> = O extends AnySchema ? O["Type"] : {};
type OptionsInput<O> = O extends AnySchema ? Partial<O["Encoded"]> : {};

/** A plugin's view of its host's service context: loose, except `deps`, which is the plugin's. */
export type PluginServiceContext<P extends Record<string, unknown> = {}> = {
  [key: string]: any;
  /** The values passed for the plugin's `deps` when it was installed. */
  deps: Readonly<P>;
};
/** The context of a plugin's actions, endpoints and hooks. */
export type PluginContext<P extends Record<string, unknown> = {}> =
  BaseContext & PluginServiceContext<P>;

/** What every setup callback receives. */
export interface PluginSetupContext<
  O,
  S,
  T,
  E extends Events,
  P extends Record<string, unknown> = {},
> {
  /** The validated options, defaults filled in. */
  options: O;
  /** The declared secrets, to read when they are needed. */
  secrets: S;
  /** The tables this plugin owns, by the keys `tables` returned. */
  tables: T;
  /** The plugin's events, as `emitEvent` and `defineListener` take them. */
  events: EventRefs<E>;
  /** The values passed for `deps` when the plugin was installed. */
  deps: Readonly<P>;
  /** The host service. Actions registered on it read the plugin's deps as `ctx.deps`. */
  service: Service<string, PluginServiceContext<P>, never>;
  routes: PluginRouteRegistrar<PluginContext<P>>;
  /** The host's CRUD writes: on a service, those of all its resources. */
  hooks: PluginHooks<PluginContext<P>>;
}

/** The lifecycle context of `on("start")` and `on("stop")`. */
export interface PluginLifecycleContext<
  O,
  S,
  P extends Record<string, unknown> = {},
> {
  options: O;
  secrets: S;
  deps: Readonly<P>;
}

type AppHook = AnyHandled<void>;

/** What `app` receives: the app-wide part of a plugin. */
export interface PluginAppContext<
  O,
  S,
  P extends Record<string, unknown> = {},
> {
  options: O;
  secrets: S;
  /** The values passed for `deps` when the plugin was installed. */
  deps: Readonly<P>;
  /**
   * Run when the app starts (`app.start()`, which `listen` calls) in install
   * order, and when it stops in reverse order.
   */
  on(
    event: "start" | "stop",
    handler: (context: PluginLifecycleContext<O, S, P>) => AppHook,
  ): void;
  /**
   * Run before every request is routed. Succeed with a `Response` (or any
   * value) to answer it here; with nothing to let it through.
   */
  middleware(
    handler: (context: {
      request: Request;
      set: { status?: number | string; headers: Record<string, string> };
    }) => AnyHandled<unknown>,
  ): void;
  /**
   * Event listeners to add to the app's `events`. `useDeps()` in their `run`,
   * and in their workflow, returns the plugin's deps, never the host's.
   */
  listeners(...listeners: EventListener[]): void;
}

export interface PluginManifest<
  O extends AnySchema | undefined = undefined,
  S extends Secrets = {},
  T extends Record<string, Table> = {},
  E extends Events = {},
  RA extends object = {},
  SA = unknown,
  P extends Record<string, unknown> = {},
> {
  /** The npm package name, scoped: `@acme/brick-comments`. */
  name: string;
  description?: string;
  /** The Brick versions it supports, as a semver range: `^0.12.0`. */
  brick?: string;
  /** Plugins that must be installed on the same host first, by name. */
  requires?: readonly string[];
  /** A Schema for the options; its decoding defaults fill what the user leaves out. */
  options?: O;
  /** Secrets it reads, from `defineSecret`. */
  secrets?: S;
  /**
   * What it needs from the app, by name, each with a placeholder of its type:
   * `{ mailer: {} as Mailer }`. Only the names and types are used. The user passes
   * the values when installing: `notify(options, { deps: { mailer } })`. Setup
   * parts read them as `deps`, the plugin's actions as `ctx.deps`.
   */
  deps?: P;
  /**
   * Tables it owns. They are created for the host database's engine, named
   * `<host>_<table>` (or with the install's `prefix`), and join its `tables`.
   */
  tables?: (builders: PluginTableBuilders) => T;
  /** Events it emits; they join the host catalog as `<plugin>.<event>`. */
  events?: E;
  /** Installed with `resource.use()`; returns what the resource gains. */
  resource?: (
    context: PluginSetupContext<OptionsOf<O>, S, T, E, P> & {
      resource: Resource<any, PluginContext<P>, any>;
    },
  ) => RA & (RA extends PromiseLike<unknown> ? never : unknown);
  /** Installed with `service.use()`; returns what `use` hands back. */
  service?: (
    context: PluginSetupContext<OptionsOf<O>, S, T, E, P>,
  ) => SA & (SA extends PromiseLike<unknown> ? never : unknown);
  /**
   * The app-wide part: lifecycle, middleware and listeners. Runs once per plugin instance
   * when `brick()` creates the app, whether the plugin was installed with
   * `brick({ plugins })`, `service.use()` or `resource.use()`.
   */
  app?: (context: PluginAppContext<OptionsOf<O>, S, P>) => void;
  /**
   * A dashboard extension module (`defineDashboard`), relative to the file
   * that calls `definePlugin`. The dashboard merges it with the app's own.
   */
  dashboard?: string;
}

/** Where the plugin is installed, besides its options. */
export interface PluginInstallOptions {
  /** Table name prefix instead of `<host>_`, such as `"blog_"`; `""` for none. */
  prefix?: string;
}

/** What the plugin's capabilities are, read from its manifest. */
export interface PluginInfo {
  readonly name: string;
  readonly description?: string | undefined;
  readonly brick?: string | undefined;
  readonly requires: readonly string[];
  readonly options?: AnySchema | undefined;
  /** The names of the secrets it declares. */
  readonly secrets: readonly string[];
  /** The names of the deps it declares, passed when installing. */
  readonly deps: readonly string[];
  readonly capabilities: readonly (
    | "tables"
    | "events"
    | "resource"
    | "service"
    | "app"
    | "dashboard"
  )[];
}

let installCount = 0;

/** A plugin ready to install: `resource.use(p)`, `service.use(p)` or `brick({ plugins: [p] })`. */
export type PluginInstance<
  RA extends object = {},
  SA = unknown,
> = ResourcePlugin<any, any, RA> &
  ServicePlugin<any, SA> & { readonly info: PluginInfo };

/** `definePlugin`'s result: call it with options to get an instance. */
export type PluginFactory<
  O extends AnySchema | undefined,
  RA extends object,
  SA,
  P extends Record<string, unknown> = {},
> = ((
  ...args: {} extends P
    ? [options?: OptionsInput<O>, install?: PluginInstallOptions]
    : [
        options: OptionsInput<O> | undefined,
        install: PluginInstallOptions & { deps: P },
      ]
) => PluginInstance<RA, SA>) & { readonly info: PluginInfo };

const toWords = (name: string) =>
  (name.split("/").pop() ?? name)
    .replace(/^brick-/, "")
    .replace(/-plugin$/, "")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
const snake = (value: string) =>
  value.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/**
 * Define a plugin: a manifest Brick checks, plus the capabilities the plugin
 * brings. Install its instances with `resource.use()`, `service.use()` or
 * `brick({ plugins })`; scope comes from where it is installed.
 *
 * @param manifest - `name`, `brick` (semver range), `requires`, `options`
 * (Schema), `secrets`, `deps`, `tables`, `events`, the `resource`, `service`
 * and `app` parts, and a `dashboard` extension.
 * @returns A factory: `comments({ maxLength: 500 })` validates the options and
 * the Brick version and returns an instance to install.
 * @throws From the factory, when the running Brick is outside `brick` or an
 * option is invalid; when installed, when a required plugin is missing or the
 * host does not suit the plugin.
 * @example
 * export const audit = definePlugin({
 *   name: "@acme/brick-audit",
 *   requires: ["@brickkit/crud"],
 *   options: Schema.Struct({
 *     table: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("audit"))),
 *   }),
 *   tables: ({ table, text, timestamp }) => ({
 *     log: table("log", { id: text("id").primaryKey(), at: timestamp("at").notNull() }),
 *   }),
 *   resource: ({ tables, hooks }) => {
 *     hooks.afterCreate(({ row, tx }) =>
 *       tx.insert(tables.log).values({ id: String(row.id), at: new Date() }));
 *     return {};
 *   },
 * });
 *
 * page.use(audit());
 */
export function definePlugin<
  O extends AnySchema | undefined = undefined,
  S extends Secrets = {},
  T extends Record<string, Table> = {},
  const E extends Events = {},
  RA extends object = {},
  SA = unknown,
  P extends Record<string, unknown> = {},
>(
  manifest: PluginManifest<O, S, T, E, RA, SA, P>,
): PluginFactory<O, RA, SA, P> {
  const { name } = manifest;
  if (!name || name.trim() !== name)
    throw new Error(
      "Plugin and route names must be nonempty and have no surrounding whitespace",
    );
  if (!manifest.resource && !manifest.service && !manifest.app)
    throw new Error(
      `Plugin "${name}" needs a resource, service or app part to install`,
    );
  for (const [key, schema] of Object.entries(manifest.events ?? {})) {
    if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(key))
      throw new Error(
        `Event "${key}" of plugin "${name}" must be a plain name such as added`,
      );
    if (!Schema.isSchema(schema))
      throw new Error(
        `Event "${key}" of plugin "${name}" needs a payload schema, such as Schema.Struct({ ... })`,
      );
    const at = sensitivePointer(schema);
    if (at)
      throw new Error(
        `Event "${key}" of plugin "${name}" marks '${at}' Sensitive, which event payloads do not support yet; carry an id and load the secret in the listener`,
      );
  }
  const site = definitionSite()?.replace(/:\d+$/, "");
  const dashboard =
    manifest.dashboard === undefined
      ? undefined
      : manifest.dashboard.startsWith("file:")
        ? fileURLToPath(manifest.dashboard)
        : isAbsolute(manifest.dashboard) || !site
          ? resolve(manifest.dashboard)
          : resolve(dirname(site), manifest.dashboard);
  const words = toWords(name);
  const tableSpace = snake(words.join("_"));
  if (!tableSpace)
    throw new Error(`Plugin "${name}" needs letters or digits in its name`);
  const info: PluginInfo = Object.freeze({
    name,
    description: manifest.description,
    brick: manifest.brick,
    requires: Object.freeze([...(manifest.requires ?? [])]),
    options: manifest.options,
    secrets: Object.freeze(
      Object.values(manifest.secrets ?? {}).map((secret) => secret.name),
    ),
    deps: Object.freeze(Object.keys(manifest.deps ?? {})),
    capabilities: Object.freeze(
      (
        ["tables", "events", "resource", "service", "app", "dashboard"] as const
      ).filter((key) => manifest[key] !== undefined),
    ),
  });
  const camelName = words
    .map((word, index) =>
      index ? word[0]!.toUpperCase() + word.slice(1) : word,
    )
    .join("");

  const factory = (
    input: Record<string, unknown> = {},
    install: PluginInstallOptions & { deps?: Record<string, unknown> } = {},
  ): PluginInstance<RA, SA> => {
    const version = brickVersion();
    if (manifest.brick && version && !satisfiesRange(version, manifest.brick))
      throw new Error(
        `${name} supports Brick ${manifest.brick}; this app runs ${version}`,
      );
    const options = checkOptions(name, manifest.options, input);
    const deps = checkDeps(name, camelName, manifest.deps, install.deps);
    const secrets = (manifest.secrets ?? {}) as S;
    const internals: Internals = {
      manifest,
      options,
      deps,
      install,
      ...(dashboard !== undefined && { dashboard }),
      installs: [],
    };
    const setup = (context: {
      service: AnyService;
      resource?: AnyResource;
      routes: PluginRouteRegistrar<any>;
      [PLUGIN_COMMIT]?: (commit: () => void) => void;
    }) => {
      const { service, resource } = context;
      const host = resource ?? service;
      const where = resource
        ? `resource "${resource.name}"`
        : `service "${service.name}"`;
      const part = resource ? manifest.resource : manifest.service;
      if (!part)
        throw new Error(
          `${name} cannot be installed on a ${resource ? "resource" : "service"}; ${
            manifest.resource
              ? "use resource.use()"
              : manifest.service
                ? "use service.use()"
                : "add it to brick({ plugins })"
          }`,
        );
      for (const required of manifest.requires ?? [])
        if (!hasPlugin(service, host, required))
          throw new Error(
            `${name} requires ${required}, installed on ${where} before it`,
          );

      // Tables: built for the host's engine now, added to its database once installed.
      let tables = {} as T;
      if (manifest.tables) {
        const { database } = service;
        if (!database)
          throw new Error(
            `${name} owns tables, so service "${service.name}" needs a database`,
          );
        const prefix =
          install.prefix ?? `${snake(resource?.name ?? service.name)}_`;
        tables = manifest.tables(
          builders(database.engine, (table) =>
            install.prefix !== undefined || table === tableSpace
              ? `${prefix}${table}`
              : `${prefix}${tableSpace}_${table}`,
          ),
        );
        const taken = new Set(
          [
            ...service.listResources().map((item) => item.table),
            ...Object.values(database.tables),
          ].map((table) => getTableName(table as Table)),
        );
        for (const table of Object.values(tables)) {
          const tableName = getTableName(table);
          if (taken.has(tableName))
            throw new Error(
              `${name} table "${tableName}" clashes with a table service "${service.name}" already has; install it with another prefix`,
            );
          taken.add(tableName);
          setPluginOwner(table, name);
        }
      }

      // Events: `<plugin>.<event>` in the host catalog. The same plugin on
      // two resources of one service shares them.
      const catalog = service.events as Record<string, EventRef>;
      const events: Record<string, EventRef> = {};
      for (const [key, schema] of Object.entries(manifest.events ?? {})) {
        const existing = catalog[`${camelName}.${key}`];
        if (existing && existing.plugin !== name)
          throw new Error(
            `${name} event "${camelName}.${key}" is already in the catalog of service "${service.name}"`,
          );
        events[key] =
          existing ??
          Object.freeze({
            name: `${service.name}.${camelName}.${key}`,
            service: service.name,
            schema,
            plugin: name,
          });
      }

      const added: Record<string, ((args: any) => unknown)[]> = {};
      const hooks = Object.fromEntries(
        HOOK_NAMES.map((hook) => [
          hook,
          (fn: (args: any) => unknown) => {
            if (typeof fn !== "function")
              throw new Error(`${name}: hooks.${hook} needs a function`);
            // A generator hook runs as `Effect.fn("<plugin>.<hook>")`.
            const run = handler(`${name}.${hook}`, fn);
            (added[hook] ??= []).push((args) =>
              run({ ...args, ctx: { ...args.ctx, deps } }),
            );
          },
        ]),
      ) as unknown as PluginHooks<any>;

      const routes: PluginRouteRegistrar<any> = {
        action: (config: any) => context.routes.action(config),
        endpoint: (config) =>
          context.routes.endpoint({
            ...config,
            handler: (args) =>
              config.handler({ ...args, ctx: { ...args.ctx, deps } }),
          }),
        claim: (segment) => context.routes.claim(segment),
      };
      const before = new Set<unknown>([
        ...service.listActions(),
        ...service.listTools(),
        ...service.listRawSockets(),
      ]);
      const started = bindings;
      const api = part({
        options: options as never,
        secrets,
        tables,
        events: events as EventRefs<E>,
        deps: deps as never,
        service: service as never,
        resource: resource as never,
        routes,
        hooks,
      });
      // Every action the setup added (its own, its resources', crud's) runs with the plugin's deps.
      for (const action of [...service.listActions(), ...service.listTools()])
        if (!before.has(action)) bindPluginDeps(name, action, deps, started);
      for (const socket of service.listRawSockets())
        if (!before.has(socket)) socket.deps ??= deps;

      context[PLUGIN_COMMIT]?.(() => {
        for (const table of Object.values(tables))
          (service.database!.tables as Record<string, unknown>)[
            getTableName(table)
          ] = table;
        if (Object.keys(events).length)
          internalsOf(service).addEvents(
            Object.fromEntries(
              Object.entries(events).map(([key, ref]) => [
                `${camelName}.${key}`,
                ref,
              ]),
            ),
          );
        addHostHooks(host, added as HostHooks);
        internals.installs.push({
          scope: resource ? "resource" : "service",
          service: service.name,
          ...(resource && { resource: resource.name }),
        });
        internals.order ??= ++installCount;
      });
      return resource ? (api ?? {}) : api;
    };

    return Object.freeze({
      [PLUGIN_KIND]: "plugin",
      name,
      info,
      setup,
      [INTERNALS]: internals,
    }) as unknown as PluginInstance<RA, SA>;
  };
  return Object.assign(factory, { info }) as never;
}

/** Counts bindings, so a setup can tell a nested install's from an earlier one's. */
let bindings = 0;
/**
 * Run an action with the plugin's deps as `ctx.deps`: the action reads them
 * from its metadata. A nested definePlugin binds its own actions first, so they
 * keep its deps.
 *
 * @throws When the action is already bound to another install's deps: one
 * action object shared by two installs could only run with one of them.
 */
function bindPluginDeps(
  plugin: string,
  action: object & { name: string },
  deps: Readonly<Record<string, unknown>>,
  started: number,
) {
  const meta = actionMeta(action);
  if (meta.deps) {
    if (meta.deps.values === deps || meta.deps.at > started) return;
    throw new Error(
      `${plugin}: action "${action.name}" is already bound to the deps of another install; create the action inside the setup so each install gets its own`,
    );
  }
  meta.deps = { values: deps, at: ++bindings };
}

function checkDeps(
  plugin: string,
  /** The plugin's factory as the user imports it (its camelCase name), for the hint. */
  camelName: string,
  declaredDeps: Record<string, unknown> | undefined,
  given: unknown = {},
): Readonly<Record<string, unknown>> {
  if (given === null || typeof given !== "object" || Array.isArray(given))
    throw new Error(`${plugin}: deps must be an object`);
  const declared = Object.keys(declaredDeps ?? {});
  const provided = given as Record<string, unknown>;
  const extra = Object.keys(provided).filter((key) => !declared.includes(key));
  if (extra.length)
    throw new Error(
      `${plugin} does not declare ${extra.map((key) => `deps.${key}`).join(", ")}; ${
        declared.length ? `it takes ${declared.join(", ")}` : "it takes no deps"
      }`,
    );
  const missing = declared.filter((key) => provided[key] === undefined);
  if (missing.length)
    throw new Error(
      `${plugin} needs ${missing.map((key) => `deps.${key}`).join(", ")}; pass it when installing: ${camelName}(options, { deps: { ${missing.join(", ")} } })`,
    );
  return freezeAsBuiltDeps(
    Object.fromEntries(declared.map((key) => [key, provided[key]])),
  );
}

function checkOptions(
  plugin: string,
  schema: AnySchema | undefined,
  input: unknown,
): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw new Error(`${plugin}: options must be an object`);
  if (!schema) {
    if (Object.keys(input).length)
      throw new Error(`${plugin} takes no options`);
    return {};
  }
  try {
    return Schema.decodeUnknownSync(schema)(input) as Record<string, unknown>;
  } catch (error) {
    if (!Schema.isSchemaError(error)) throw error;
    const [first] = SchemaIssue.makeFormatterStandardSchemaV1()(
      error.issue,
    ).issues;
    const option = (first?.path ?? [])
      .map((item) =>
        String(
          typeof item === "object" && item !== null && "key" in item
            ? item.key
            : item,
        ),
      )
      .join(".");
    throw new Error(
      `${plugin}: option ${option ? `"${option}"` : ""} ${first?.message ?? "is invalid"}`.replace(
        /\s+/g,
        " ",
      ),
    );
  }
}
