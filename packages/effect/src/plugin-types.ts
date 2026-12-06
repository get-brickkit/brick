import type { ErrorClasses } from "./errors";
import type { Effect } from "effect";
import type {
  Action,
  ActionConfig,
  AnySchema,
  AuthorizedActionConfig,
  HttpMethod,
  PluginActionChecks,
} from "./action";
import type { PluginInstance } from "./define-plugin";
import type { AnyHandled, Yielded } from "./handler";
import type { AnyResource } from "./resource";
import type { AnyService, Service } from "./service";

export type PluginRouteMethod = HttpMethod;
/** Where a plugin route mounts: under the app prefix, its service, or its resource. */
export const PLUGIN_ROUTE_SCOPES = ["app", "service", "resource"] as const;
export type PluginRouteScope = (typeof PLUGIN_ROUTE_SCOPES)[number];
/** What the user may do with a plugin's routes: switch all off, or each off, or move it. */
export type PluginRoutes<S extends PluginRouteScope = PluginRouteScope> =
  | false
  | Readonly<Record<string, false | { path?: string; scope?: S }>>;

/** The `ctx` of a service's actions. */
export type ContextOf<S> = S extends Service<any, infer C, any> ? C : never;
/** What the actions of a service need to run. */
export type RequirementOf<S> = S extends Service<any, any, infer R> ? R : never;

/** What a plugin's raw HTTP endpoint receives. */
export interface PluginEndpointContext<C = any> {
  params: Record<string, string>;
  query: Record<string, string | undefined>;
  /** The JSON body, the text of any other body, or `undefined`. */
  body: unknown;
  headers: Record<string, string>;
  request: Request;
  /** Set the response's status and headers. */
  set: { status?: number; headers: Record<string, string> };
  ctx: C;
}

interface PluginRouteOptions<S extends PluginRouteScope> {
  readonly path: string;
  readonly method: PluginRouteMethod;
  readonly scope?: S;
}

export interface PluginRouteRegistrar<
  C = any,
  S extends PluginRouteScope = PluginRouteScope,
  TRequirement = never,
> {
  /**
   * Register an action at a route. It is callable in-process whatever the
   * route's state, and is named `<resource>.<name>` on a resource.
   */
  readonly action: {
    <
      I extends AnySchema | undefined = undefined,
      O extends AnySchema | undefined = undefined,
      const TErrors extends ErrorClasses = readonly [],
      A = never,
      E = never,
      R = never,
      RA = never,
      G extends Yielded = never,
      GA extends Yielded = never,
    >(
      config: AuthorizedActionConfig<I, O, TErrors, C, A, E, R, RA, G, GA> &
        PluginActionChecks &
        PluginRouteOptions<S>,
    ): Action<
      I,
      O,
      TErrors,
      A,
      R | RA | Effect.Services<G | GA> | TRequirement
    >;
    <
      I extends AnySchema | undefined = undefined,
      O extends AnySchema | undefined = undefined,
      const TErrors extends ErrorClasses = readonly [],
      A = never,
      E = never,
      R = never,
      G extends Yielded = never,
    >(
      config: ActionConfig<I, O, TErrors, C, A, E, R, G> &
        PluginActionChecks &
        PluginRouteOptions<S>,
    ): Action<I, O, TErrors, A, R | Effect.Services<G> | TRequirement>;
  };
  /**
   * Register a raw HTTP endpoint. Its Effect's result is the response: a
   * `Response` as it is, a string as text, `undefined` as an empty 200, and
   * anything else as JSON.
   */
  endpoint(
    config: PluginRouteOptions<S> & {
      name: string;
      handler: (context: PluginEndpointContext<C>) => AnyHandled<unknown>;
      summary?: string;
      description?: string;
      tags?: string[];
    },
  ): void;
  /**
   * Reserve a URL segment under the resource, so no resource action takes it,
   * for a route the plugin may add later. Resource-scoped routes claim their
   * first segment themselves.
   */
  claim(segment: string): void;
}

export interface ServicePluginContext<S extends AnyService = AnyService> {
  service: S;
  routes: PluginRouteRegistrar<
    ContextOf<S>,
    "app" | "service",
    RequirementOf<S>
  >;
}
export interface ResourcePluginContext<
  S extends AnyService = AnyService,
  R extends AnyResource = AnyResource,
> {
  service: S;
  resource: R;
  routes: PluginRouteRegistrar<
    ContextOf<S>,
    PluginRouteScope,
    RequirementOf<S>
  >;
}

/** Plugins may specialize their returned API for the installation host. */
export interface ResourcePluginTypes {
  readonly table: unknown;
  readonly context: unknown;
  readonly resource: unknown;
  readonly api: object;
}
export type ResourcePluginAPI<P, T, C, R = unknown> = P extends {
  readonly types: infer H extends ResourcePluginTypes;
}
  ? (H & {
      readonly table: T;
      readonly context: C;
      readonly resource: R;
    })["api"]
  : P extends PluginInstance<infer A extends object, any>
    ? A
    : P extends ResourcePlugin<any, any, infer A>
      ? A
      : never;

/** Which host a plugin descriptor installs on. Process-global, so descriptors survive a second copy of this package. */
export const PLUGIN_KIND: unique symbol = Symbol.for(
  "brickkit.effect.plugin.kind",
);
/**
 * The setup context's slot where a `definePlugin` setup hands over what to do
 * once its install succeeds; a failed install drops it.
 */
export const PLUGIN_COMMIT: unique symbol = Symbol.for(
  "brickkit.effect.plugin.commit",
);
export interface ServicePlugin<S extends AnyService, A> {
  readonly [PLUGIN_KIND]: "service" | "plugin";
  readonly name: string;
  readonly routes?: PluginRoutes<"app" | "service"> | undefined;
  readonly setup: (context: ServicePluginContext<S>) => A;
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

/** A plugin as `app.definition.plugins` lists it. */
export interface InstalledPlugin {
  readonly name: string;
  readonly brick?: string;
  readonly scope: "app" | "service" | "resource";
  readonly service?: string;
  readonly resource?: string;
  /** The plugin's dashboard extension, an absolute path. */
  readonly dashboard?: string;
}
