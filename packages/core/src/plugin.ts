import { Effect, Schema } from "effect";
import { HTTP_METHODS, type AnyAction } from "./action";
import { actionMeta, type PluginRouteBinding } from "./action-meta";
import type { CallContext } from "./context";
import { DuplicateNameError } from "./errors";
import { refuseIgnored, refuseIgnoredIn, refuseInherited } from "./guard";
import { handler } from "./handler";
import {
  PLUGIN_COMMIT,
  PLUGIN_KIND,
  PLUGIN_ROUTE_SCOPES,
  type ContextOf,
  type PluginEndpointContext,
  type PluginRouteMethod,
  type PluginRouteRegistrar,
  type PluginRouteScope,
  type PluginRoutes,
  type ResourcePluginContext,
  type ServicePluginContext,
} from "./plugin-types";
import type { AnyResource, Resource } from "./resource";
import {
  DEFAULT_PREFIX,
  kebabCase,
  pathParamNames,
  pluginRoutePath,
} from "./routes";
import type { AnyService } from "./service";
import { internalsOf } from "./service-internals";

export interface ServicePlugin<S extends AnyService, A> {
  readonly [PLUGIN_KIND]: "service" | "plugin";
  readonly name: string;
  readonly routes?: PluginRoutes<"app" | "service"> | undefined;
  readonly setup: (context: ServicePluginContext<S>) => A;
}

/**
 * Define a plugin that installs onto a service with `service.use(plugin)`. Its
 * `setup` receives the service and a `routes` registrar for adding actions and
 * raw HTTP endpoints, and returns the typed API that `service.use` hands back.
 *
 * @param definition - A unique `name`, optional `routes` controls that let the
 * user move or switch off the plugin's routes, and `setup`, which must be
 * synchronous.
 * @returns The plugin descriptor, frozen.
 * @throws When the name is empty or has surrounding whitespace.
 * @example
 * export const greeting = (salutation = "Hello") =>
 *   Brick.ServicePlugin({
 *     name: "example/greeting",
 *     setup({ routes }) {
 *       const hello = routes.action({
 *         name: "hello",
 *         method: "POST",
 *         path: "/hello",
 *         input: Schema.Struct({ name: Schema.String }),
 *         output: Schema.String,
 *         execute: ({ input }) => Effect.succeed(`${salutation}, ${input.name}!`),
 *       });
 *       return { hello };
 *     },
 *   });
 *
 * const api = greeterService.use(greeting("Welcome"));
 * await Effect.runPromise(api.hello.run({ name: "Ada" }));
 */
export function ServicePlugin<S extends AnyService = AnyService, A = unknown>(
  definition: Omit<ServicePlugin<S, A>, typeof PLUGIN_KIND> & {
    setup: (
      context: ServicePluginContext<S>,
    ) => A & (A extends PromiseLike<unknown> ? never : unknown);
  },
): ServicePlugin<S, A> {
  validateName(definition.name);
  return Object.freeze({
    ...definition,
    routes: checkRoutes(definition),
    [PLUGIN_KIND]: "service" as const,
  });
}

export interface ResourcePlugin<
  S extends AnyService,
  R extends AnyResource,
  A extends object,
> {
  readonly [PLUGIN_KIND]: "resource" | "plugin";
  readonly name: string;
  readonly routes?: PluginRoutes | undefined;
  readonly setup: (context: ResourcePluginContext<S, R>) => A;
}

/**
 * Define a plugin that installs onto a resource (a table and its entity) with
 * `resource.use(plugin)`. Its `setup` receives the service, the resource, and a
 * `routes` registrar, whose routes mount under `${prefix}/${service}/${resource}`, and
 * returns the typed API that `resource.use` hands back.
 *
 * @param definition - A unique `name`, optional `routes` controls, and `setup`,
 * which must be synchronous.
 * @returns The plugin descriptor, frozen.
 * @throws When the name is empty or has surrounding whitespace.
 */
export function ResourcePlugin<
  S extends AnyService = AnyService,
  R extends AnyResource = Resource<any, ContextOf<S>, any>,
  A extends object = object,
>(
  definition: Omit<ResourcePlugin<S, R, A>, typeof PLUGIN_KIND> & {
    setup: (
      context: ResourcePluginContext<S, R>,
    ) => A & (A extends PromiseLike<unknown> ? never : unknown);
  },
): ResourcePlugin<S, R, A> {
  validateName(definition.name);
  return Object.freeze({
    ...definition,
    routes: checkRoutes(definition),
    [PLUGIN_KIND]: "resource" as const,
  });
}

export function validateName(name: string) {
  if (!name || name.trim() !== name)
    throw new Error(
      "Plugin and route names must be nonempty and have no surrounding whitespace",
    );
}
export function validatePath(path: string) {
  if (
    !path.startsWith("/") ||
    path.includes("?") ||
    path.includes("#") ||
    path.includes("//") ||
    path.split("/").some((part) => part === "." || part === "..")
  )
    throw new Error(`Invalid plugin route path '${path}'`);
}
/** Checks what a plugin declares beside its `setup`, and copies its route controls. */
function checkRoutes<S extends PluginRouteScope>(definition: {
  name: string;
  routes?: PluginRoutes<S> | undefined;
}) {
  const owner = `Plugin '${definition.name}'`;
  refuseIgnored("plugin", owner, definition);
  return copyControls(definition.routes, "pluginRoute", `${owner}, route`);
}
/** The names that the classes and prototypes of `value` hold. */
function inheritedNames(value: object): string[] {
  const from = Object.getPrototypeOf(value);
  return from && from !== Object.prototype
    ? [...Object.getOwnPropertyNames(from), ...inheritedNames(from)]
    : [];
}
export function copyControls<S extends PluginRouteScope>(
  controls: PluginRoutes<S> | undefined,
  kind: "crudRoute" | "pluginRoute",
  owner: string,
  /** The names of the routes, when they are known before the plugin is set up. */
  names?: readonly string[],
): PluginRoutes<S> | undefined {
  if (controls === undefined || controls === false) return controls;
  refuseInherited(
    owner,
    controls,
    names ?? inheritedNames(controls),
    (value) => value === false,
  );
  refuseIgnoredIn(kind, owner, controls);
  const result: Record<string, false | { path?: string; scope?: S }> =
    Object.create(null);
  for (const [name, value] of Object.entries(controls)) {
    validateName(name);
    if (value === false) {
      result[name] = false;
      continue;
    }
    if (value.path !== undefined) validatePath(value.path);
    if (value.scope !== undefined && !PLUGIN_ROUTE_SCOPES.includes(value.scope))
      throw new Error(`Invalid plugin route scope '${value.scope}'`);
    result[name] = Object.freeze({ ...value });
  }
  return Object.freeze(result);
}

interface RawBinding extends PluginRouteBinding {
  handler: (
    context: PluginEndpointContext<any>,
  ) => Effect.Effect<unknown, unknown, any>;
  summary?: string | undefined;
  description?: string | undefined;
  tags?: string[] | undefined;
  /** Skips the service's middleware. */
  public: boolean;
}
interface Installation {
  descriptor: object;
  status: "installing" | "installed";
  api?: unknown;
}
interface PluginState {
  hosts: Map<object, Map<string, Installation>>;
  actions: Map<AnyAction, PluginRouteBinding>;
  endpoints: RawBinding[];
  /** The URL segments under each resource that its plugins claim, and which plugin. */
  claims: Map<object, Map<string, string>>;
}
const states = new WeakMap<object, PluginState>();

/** Records the plugin state; the returned function puts all of it back (a failed install's rollback). */
function snapshotState(state: PluginState): () => void {
  const copy = <V>(maps: Map<object, Map<string, V>>) =>
    new Map([...maps].map(([key, inner]) => [key, new Map(inner)]));
  const saved: PluginState = {
    hosts: copy(state.hosts),
    actions: new Map(state.actions),
    endpoints: [...state.endpoints],
    claims: copy(state.claims),
  };
  return () => {
    // Actions the failed install bound lose their route too.
    for (const action of state.actions.keys())
      if (!saved.actions.has(action)) delete actionMeta(action).route;
    Object.assign(state, saved);
  };
}
function stateOf(service: AnyService): PluginState {
  let state = states.get(service);
  if (!state) {
    state = {
      hosts: new Map(),
      actions: new Map(),
      endpoints: [],
      claims: new Map(),
    };
    states.set(service, state);
  }
  return state;
}

/** A raw HTTP endpoint a plugin registered, ready to mount on the app. */
export interface PluginEndpoint {
  path: string;
  method: PluginRouteMethod;
  service: AnyService;
  plugin: string;
  summary?: string | undefined;
  description?: string | undefined;
  tags?: string[] | undefined;
  /** Resolves the service's context (from `call`), then runs the plugin's handler. */
  handler(
    context: Omit<PluginEndpointContext, "ctx">,
    call?: CallContext,
  ): Effect.Effect<unknown, unknown, any>;
}

/**
 * The raw HTTP endpoints plugins registered on a service, ready to mount on the
 * application. Each handler resolves the service's context before it runs.
 *
 * @param service - The service plugins were installed on.
 * @param prefix - The application's route prefix (default `/api`).
 * @returns The enabled endpoints.
 */
export function getPluginEndpoints(
  service: AnyService,
  prefix = DEFAULT_PREFIX,
): PluginEndpoint[] {
  return stateOf(service)
    .endpoints.filter((binding) => binding.enabled)
    .map((binding) => ({
      path: pluginRoutePath(binding, prefix),
      method: binding.method,
      service,
      plugin: binding.plugin,
      summary: binding.summary,
      description: binding.description,
      tags: binding.tags,
      handler: (context, call) =>
        Effect.flatMap(
          // A public endpoint skips the middleware: it has no actor, and its handler decides who may call.
          (binding.public ? service.resolveContext : service.resolveRequest)({
            ...call,
            request: context.request,
          }),
          (ctx) => binding.handler({ ...context, ctx }),
        ),
    }));
}

/**
 * Where a plugin mounted an action over HTTP, for OpenAPI and the typed client.
 *
 * @returns `undefined` when no plugin bound the action (it uses its own route),
 * `false` when the plugin's route was switched off, otherwise the route's
 * `path`, `method`, the `clientPath` the typed client uses, and the owning
 * `plugin` and `resource`.
 */
export function getPluginActionRoute(
  action: AnyAction,
  prefix = DEFAULT_PREFIX,
) {
  const binding = actionMeta(action).route;
  if (!binding) return undefined;
  if (!binding.enabled) return false;
  return {
    path: pluginRoutePath(binding, prefix),
    method: binding.method,
    clientPath: binding.clientPath,
    plugin: binding.plugin,
    resource: binding.resource,
  };
}

/** Whether `input` is a schema with a field named `name`. */
const declares = (input: unknown, name: string) => {
  if (!Schema.isSchema(input)) return false;
  const ast = Schema.toType(input).ast;
  return (
    ast._tag === "Objects" &&
    ast.propertySignatures.some((property) => property.name === name)
  );
};

/** The plugin that claimed `segment` under `resource`, if one did. */
export function segmentClaimant(
  service: AnyService,
  resource: object,
  segment: string,
): string | undefined {
  return states.get(service)?.claims.get(resource)?.get(segment);
}

/**
 * Reserve a URL segment under `resource` for `plugin`, as a plugin's
 * `routes.claim` does, for code that is not installed as a plugin (`crud`).
 *
 * @throws When a resource action already has that segment.
 */
export function claimSegment(
  service: AnyService,
  resource: AnyResource,
  segment: string,
  plugin: string,
): void {
  const state = stateOf(service);
  const claims = state.claims.get(resource) ?? new Map<string, string>();
  state.claims.set(resource, claims);
  if (claims.has(segment)) return;
  const taken = service.listActions().find((action) => {
    const info = actionMeta(action).resourceAction;
    return info?.resource === resource.name && kebabCase(info.name) === segment;
  });
  if (taken)
    throw new DuplicateNameError(
      `Brick: duplicate name "${taken.name}" in service "${service.name}": "${segment}" is a ${plugin} route`,
    );
  claims.set(segment, plugin);
}

/**
 * Record `name` as installed on `host`, as `installPlugin` does, for code that
 * is not installed as a plugin (`crud`), so `requires` can name it.
 */
export function recordInstall(
  service: AnyService,
  host: object,
  name: string,
): void {
  const { hosts } = stateOf(service);
  const installations = hosts.get(host) ?? new Map<string, Installation>();
  hosts.set(host, installations);
  if (!installations.has(name))
    installations.set(name, { descriptor: { name }, status: "installed" });
}

/** Descriptor identity is scoped to the service or resource installation host. */
export function installPlugin(
  service: AnyService,
  resource: AnyResource | undefined,
  descriptor: ServicePlugin<any, any> | ResourcePlugin<any, any, any>,
) {
  if (
    descriptor[PLUGIN_KIND] !== (resource ? "resource" : "service") &&
    descriptor[PLUGIN_KIND] !== "plugin"
  )
    throw new Error("Plugin does not support this installation host");
  const state = stateOf(service);
  const host = resource ?? service;
  const existing = state.hosts.get(host)?.get(descriptor.name);
  if (existing) {
    if (existing.status === "installing")
      throw new Error(`Plugin dependency cycle at '${descriptor.name}'`);
    if (existing.descriptor !== descriptor)
      throw new Error(
        `Plugin '${descriptor.name}' already installed with a different descriptor; reuse the original descriptor`,
      );
    return resource ?? existing.api;
  }
  const restoreService = internalsOf(service).snapshot();
  const restoreState = snapshotState(state);
  const installations =
    state.hosts.get(host) ?? new Map<string, Installation>();
  state.hosts.set(host, installations);
  installations.set(descriptor.name, { descriptor, status: "installing" });
  const names = new Set<string>();
  const commits: (() => void)[] = [];
  const ownedActions = new Set<AnyAction>();
  let active = true;
  const claim = (segment: string) => {
    if (!resource) throw new Error("Only resource plugins claim URL segments");
    claimSegment(service, resource, segment, descriptor.name);
  };
  const bindingFor = (config: {
    name: string;
    path: string;
    method: PluginRouteMethod;
    scope?: PluginRouteScope;
  }): PluginRouteBinding => {
    if (!active)
      throw new Error("Plugin routes can only be registered during setup");
    validateName(config.name);
    validatePath(config.path);
    if (names.has(config.name))
      throw new DuplicateNameError(
        `Duplicate plugin route name '${config.name}'`,
      );
    names.add(config.name);
    const control =
      descriptor.routes === false ? false : descriptor.routes?.[config.name];
    const scope =
      (control && control.scope) ||
      config.scope ||
      (resource ? "resource" : "service");
    if (scope === "resource" && !resource)
      throw new Error("Service plugin routes cannot use resource scope");
    if (!PLUGIN_ROUTE_SCOPES.includes(scope))
      throw new Error(`Invalid plugin route scope '${scope}'`);
    if (!HTTP_METHODS.includes(config.method))
      throw new Error(`Invalid plugin route method '${config.method}'`);
    const path = (control && control.path) || config.path;
    validatePath(path);
    const segment = path.split("/")[1]!;
    if (scope === "resource" && segment && !segment.startsWith(":"))
      claim(segment);
    return {
      service: service.name,
      resource: resource?.name,
      plugin: descriptor.name,
      path,
      method: config.method,
      scope,
      enabled: control !== false,
    };
  };
  const routes: PluginRouteRegistrar<any> = {
    action(config: any) {
      const owner = `Plugin '${descriptor.name}' action '${config.name}' in service '${service.name}'`;
      refuseIgnored("pluginAction", owner, config);
      refuseInherited(owner, config, [
        "guard",
        "rateLimit",
        "dashboard",
        "input",
        "output",
        "checkInput",
      ]);
      const binding = bindingFor(config);
      for (const name of pathParamNames(binding.path))
        if (!declares(config.input, name))
          throw new Error(
            `Plugin action path parameter '${name}' must be declared in its input schema`,
          );
      // The public name is resource/operation only (`page.list`). The owning
      // plugin stays in the binding, so it never leaks into names, OpenAPI or
      // client contracts.
      const name = `${resource ? `${resource.name}.` : ""}${config.name}`;
      if (service.getAction(name))
        throw new DuplicateNameError(
          `Duplicate plugin action '${name}' (from plugin '${descriptor.name}')`,
        );
      const { scope: _scope, path: _path, ...rest } = config;
      const action = service.action({ ...rest, name }) as AnyAction;
      actionMeta(action).route = binding;
      ownedActions.add(action);
      state.actions.set(action, binding);
      return action;
    },
    endpoint(config) {
      refuseIgnored(
        "pluginEndpoint",
        `Plugin '${descriptor.name}' endpoint '${config.name}' in service '${service.name}'`,
        config,
      );
      const binding = bindingFor(config);
      state.endpoints.push({
        ...binding,
        public: config.public === true,
        handler: handler(`${descriptor.name}.${config.name}`, config.handler),
        summary: config.summary,
        description: config.description,
        tags: config.tags,
      });
    },
    claim,
  };
  try {
    const context = {
      service,
      ...(resource ? { resource } : {}),
      routes,
      [PLUGIN_COMMIT]: (commit: () => void) => commits.push(commit),
    };
    const api = resource
      ? (descriptor as ResourcePlugin<any, any, any>).setup(
          context as typeof context & { resource: AnyResource },
        )
      : (descriptor as ServicePlugin<any, any>).setup(context);
    if (api && typeof api === "object" && "then" in api)
      throw new Error("Plugin setup must be synchronous");
    if (
      descriptor.routes &&
      Object.keys(descriptor.routes).some((name) => !names.has(name))
    )
      throw new Error(
        `Plugin '${descriptor.name}' has an override for an unknown route`,
      );
    const walk = (value: unknown, path: string[], ancestors: Set<object>) => {
      if (typeof value === "object" && value !== null && "run" in value) {
        const binding = state.actions.get(value as AnyAction);
        if (binding && ownedActions.has(value as AnyAction)) {
          if (binding.clientPath)
            throw new Error("Plugin actions must have one returned API path");
          binding.clientPath = resource
            ? [service.name, resource.name, ...path]
            : [service.name, ...path];
        }
      } else if (value && typeof value === "object" && !ancestors.has(value)) {
        const next = new Set(ancestors).add(value);
        for (const [key, child] of Object.entries(value))
          walk(child, [...path, key], next);
      }
    };
    walk(api, [], new Set());
    if (resource) {
      if (!api || typeof api !== "object" || Array.isArray(api))
        throw new Error("Resource plugins must return named API contributions");
      for (const key of Object.keys(api))
        if (
          key in resource ||
          ["__proto__", "prototype", "constructor"].includes(key)
        )
          throw new Error(
            `Resource plugin contribution '${key}' collides with an existing property`,
          );
      Object.assign(resource, api);
    }
    state.hosts.get(host)!.set(descriptor.name, {
      descriptor,
      status: "installed",
      api,
    });
    for (const commit of commits) commit();
    return resource ?? api;
  } catch (error) {
    restoreService();
    restoreState();
    throw error;
  } finally {
    active = false;
  }
}

/** Whether a plugin named `name` is installed on `host` (the service or a resource). */
export function hasPlugin(
  service: AnyService,
  host: object,
  name: string,
): boolean {
  return (
    states.get(service)?.hosts.get(host)?.get(name)?.status === "installed"
  );
}

/** Every descriptor installed on the service or its resources, in install order per host. */
export function installedPlugins(service: AnyService): object[] {
  return [...(states.get(service)?.hosts.values() ?? [])].flatMap(
    (installations) =>
      [...installations.values()]
        .filter((item) => item.status === "installed")
        .map((item) => item.descriptor),
  );
}
