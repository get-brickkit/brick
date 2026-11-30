import { Schema } from "effect";
import type { AnyAction, HttpMethod } from "./action";
import { actionMeta, type PluginRouteBinding } from "./action-meta";
import { DuplicateNameError } from "./errors";
import { fileFields } from "./file-schema";
import type { AnyService } from "./service";

/** The route prefix of actions when the app sets none. */
export const DEFAULT_PREFIX = "/api";

/** `orderBilling` becomes `order-billing`, `importCSV` becomes `import-csv`. Dots and dashes stay. */
export function kebabCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase();
}

const PATH_PARAM = /:([^/]+)/g;

/** `/p/:slug` becomes `/p/{slug}` for OpenAPI. */
export const toOpenApiPath = (path: string) => path.replace(PATH_PARAM, "{$1}");

/** The parameter names of a route path: `/p/:slug` gives `["slug"]`. */
export const pathParamNames = (path: string) =>
  [...path.matchAll(PATH_PARAM)].map((match) => match[1]!);

/** Two routes collide when their keys are equal: the same method and path, whatever the parameter names. */
export const routeKey = (method: string, path: string) =>
  `${method} ${path.replace(/:[^/]+/g, ":param")}`;

/** Where callers send an action's input: the query (GET, DELETE) or the body. */
export const inputSource = (method: HttpMethod): "query" | "body" =>
  method === "GET" || method === "DELETE" ? "query" : "body";

/** Where a plugin route mounts: under the app prefix, its service, or its resource. */
export function pluginRoutePath(
  binding: PluginRouteBinding,
  prefix: string,
): string {
  const root = prefix.replace(/\/$/, "");
  const owner =
    binding.scope === "app"
      ? root
      : `${root}/${kebabCase(binding.service)}${binding.scope === "resource" && binding.resource !== undefined ? `/${kebabCase(binding.resource)}` : ""}`;
  return `${owner}${binding.path === "/" ? "" : binding.path}` || "/";
}

/** What the app records about one action route, as `@brickkit/core`'s `RouteIR`, for the CLI and the dashboard. */
export interface RouteIR {
  readonly method: HttpMethod;
  readonly path: string;
  readonly service: string;
  readonly action: string;
  /** A `webhook` has a verified raw body; see `service.webhook`. */
  readonly kind: "action" | "webhook";
  /** The plugin that registered the action, if one did. */
  readonly plugin?: string;
  readonly input: boolean;
  readonly output: boolean;
  readonly context: boolean;
  readonly authorize: boolean;
  readonly inputSource: "query" | "body";
  /** The most bytes of a body, for an action with file fields (by `Content-Length`): the files' sizes and room for the form's other fields. Absent when it is not bounded. */
  readonly bodyLimit?: number;
}

export interface RouteBinding {
  readonly service: AnyService;
  readonly action: AnyAction;
}

/** Room for the form's other fields and the multipart framing around the files. */
const FORM_FIELDS_AND_FRAMING_BYTES = 1024 * 1024;

/** The most bytes a body may have, when the action takes files and every one has a size limit. */
const bodyLimitOf = (action: AnyAction): number | undefined => {
  const files = fileFields(action.config.input);
  return files.length && files.every(({ maxBytes }) => maxBytes !== undefined)
    ? files.reduce((sum, { maxBytes }) => sum + (maxBytes ?? 0), 0) +
        FORM_FIELDS_AND_FRAMING_BYTES
    : undefined;
};

const describe = (
  service: AnyService,
  action: AnyAction,
  method: HttpMethod,
  path: string,
  plugin?: string,
): RouteIR => ({
  method,
  path,
  service: service.name,
  action: action.name,
  kind: action.webhook ? "webhook" : "action",
  ...(plugin && { plugin }),
  input: Boolean(action.config.input),
  output: Boolean(action.config.output),
  context: service.hasContext,
  authorize: typeof action.config.authorize === "function",
  inputSource: inputSource(method),
  ...(bodyLimitOf(action) !== undefined && { bodyLimit: bodyLimitOf(action)! }),
});

/**
 * The routes of the services, in a canonical order, as `@brickkit/core` names
 * them: `${prefix}/${service}/${action}` in kebab-case, or the action's `path`
 * under the service. An action whose route an earlier one holds is left out.
 *
 * @throws When two services share a name, or two actions of a service share a URL segment.
 */
export function describeRoutes(
  services: readonly AnyService[],
  prefix: string,
): { routes: RouteIR[]; bindings: RouteBinding[] } {
  if (!prefix.startsWith("/"))
    throw new Error("Brick: prefix must start with '/'");
  const names = new Set<string>();
  const candidates: [string, number, RouteBinding, RouteIR][] = [];
  for (const [index, service] of services.entries()) {
    if (names.has(service.name))
      throw new DuplicateNameError(
        `Brick: duplicate service "${service.name}" in brick()`,
      );
    names.add(service.name);
    const segments = new Set<string>();
    for (const action of service.listActions()) {
      const bound = actionMeta(action).route;
      if (bound) {
        if (!bound.enabled) continue;
        const full = pluginRoutePath(bound, prefix);
        candidates.push([
          routeKey(bound.method, full),
          index,
          { service, action },
          describe(service, action, bound.method, full, bound.plugin),
        ]);
        continue;
      }
      if (
        action.config.path === undefined &&
        !actionMeta(action).resourceAction
      ) {
        const segment = kebabCase(action.name);
        if (segments.has(segment))
          throw new DuplicateNameError(
            `Brick: duplicate name "${segment}" in service "${service.name}": two actions share the URL segment`,
          );
        segments.add(segment);
      }
      const { method, path: full } = ownRoute(action, service.name, prefix);
      if (!full.startsWith("/"))
        throw new Error(`Brick: invalid route '${method} ${full}'`);
      candidates.push([
        routeKey(method, full),
        index,
        { service, action },
        describe(service, action, method, full),
      ]);
    }
  }
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  candidates.sort(
    (a, b) =>
      compare(a[0], b[0]) ||
      a[1] - b[1] ||
      compare(a[2].action.name, b[2].action.name),
  );
  const taken = new Set<string>();
  const routes: RouteIR[] = [];
  const bindings: RouteBinding[] = [];
  for (const [key, , binding, route] of candidates) {
    if (taken.has(key)) {
      const other = routes.find(
        (claimed) => routeKey(claimed.method, claimed.path) === key,
      )!;
      if (route.kind === "webhook" || other.kind === "webhook")
        throw new DuplicateNameError(
          `Brick: '${route.service}.${route.action}' and '${other.service}.${other.action}' both claim '${key}', and a webhook cannot share its route`,
        );
      if (route.plugin || other.plugin)
        throw new DuplicateNameError(
          `Brick: duplicate plugin route '${route.method} ${route.path}'`,
        );
      continue;
    }
    taken.add(key);
    routes.push(route);
    bindings.push(binding);
  }
  return { routes, bindings };
}

/** Where an action is served: its method and path. */
export interface ActionRoute {
  method: HttpMethod;
  path: string;
}

/** The route of an action no plugin mounted: its own `method` and `path`, else `${prefix}/${service}/${action}`. */
const ownRoute = (
  action: AnyAction,
  service: string,
  prefix: string,
): ActionRoute => {
  const { path, method = "POST" } = action.config;
  const base = `${prefix.replace(/\/$/, "")}/${kebabCase(service)}`;
  const owned = actionMeta(action).resourceAction;
  if (owned) {
    // A resource action mounts under its resource: `/:id/<name>` for a record action.
    const under = `${base}/${kebabCase(owned.resource)}`;
    return {
      method,
      path:
        path === undefined
          ? `${under}${owned.record ? "/:id" : ""}/${kebabCase(owned.name)}`
          : `${under}${path === "/" ? "" : path}`,
    };
  }
  return {
    method,
    path:
      path === undefined
        ? `${base}/${kebabCase(action.name)}`
        : `${base}${path === "/" ? "" : path}`,
  };
};

/**
 * Where an action is served over HTTP: its method and its path
 * (`${prefix}/${service}/${action}` in kebab-case, the action's own `path`
 * under the service, or the route a plugin mounted it at).
 *
 * @param action - An action registered on a service.
 * @param prefix - The app's route prefix (default `/api`).
 * @returns `false` when a plugin switched the route off, otherwise the route.
 */
export function getActionRoute(
  action: AnyAction,
  prefix: string = DEFAULT_PREFIX,
): ActionRoute | false {
  const bound = actionMeta(action).route;
  if (bound)
    return bound.enabled
      ? { method: bound.method, path: pluginRoutePath(bound, prefix) }
      : false;
  return ownRoute(action, action.serviceName, prefix);
}

/** The plugin and resource that own an action, for OpenAPI, introspection and the client contract. */
export function actionOwners(action: AnyAction): {
  plugin?: string;
  resource?: string;
} {
  const { route, resourceAction } = actionMeta(action);
  const resource = route?.resource ?? resourceAction?.resource;
  return {
    ...(route && { plugin: route.plugin }),
    ...(resource && { resource }),
  };
}

/** Whether a schema describes an object, which an absent input then stands for as `{}`. */
export const isObjectSchema = (schema: unknown): boolean =>
  Schema.isSchema(schema) && schema.ast._tag === "Objects";
