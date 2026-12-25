import type { AnySchema, HttpMethod } from "./action";
import { classCode, classStatus, classTag, type ErrorClass } from "./errors";
import { toJsonSchemaDocument } from "./json-schema";
import { getActionAccess } from "./access";
import type { ActionAccessPolicy } from "./action-meta";
import type { EndpointDefinition } from "./endpoints";
import { actionOwners, getActionRoute, type RouteIR } from "./routes";
import type { AnyService } from "./service";
import type { SocketSchema } from "./socket-types";

/** A socket of the app, as `definition.sockets` lists it: its schema, its service and its path. */
export type AppSocket = SocketSchema & { service: string; path: string };

/** One error an action declares. */
export interface ActionError {
  readonly tag: string;
  readonly code: string;
  readonly status: number;
}

export interface ActionSchema {
  name: string;
  /** Present only when this action has a route. */
  method?: HttpMethod;
  path?: string;
  serviceName: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  hasAuthorize: boolean;
  hasScope: boolean;
  accessPolicy: ActionAccessPolicy;
  /** The plugin that registered the action, and its resource. */
  plugin?: string;
  resource?: string;
  /** The errors the action declares, with the `code` and `status` each answers with. */
  errors?: readonly ActionError[];
  /** The events the action says it emits (documentation only). */
  emits?: readonly string[];
  tags?: readonly string[];
}

/** A raw endpoint of the app. */
export interface EndpointSchema {
  method: HttpMethod;
  path: string;
  summary?: string;
  description?: string;
  /** Whether middleware checks the caller before the handler runs. */
  hasAuthorize: boolean;
  accessPolicy: ActionAccessPolicy;
  /** The plugin that registered it. */
  plugin?: string;
  tags?: readonly string[];
}

export interface ServiceSchema {
  name: string;
  /** The service options as JSON. The functions, such as `context`, are left out. */
  options: Record<string, unknown>;
  hasDatabase: boolean;
  databaseConfig?: {
    engine: "sqlite" | "postgres";
    tables: string[];
  };
  /** Present when the application lists its sockets. */
  sockets?: AppSocket[];
  actions: ActionSchema[];
  /** The events the service declares, with their payload schemas; absent without a catalog or plugin events. */
  events?: { name: string; schema: unknown; plugin?: string }[];
}

/** The shape of the app that `/_brick/services` serves, and the CLI's dashboard and client contract read. */
export interface ArchitectureSchema {
  version: string;
  services: ServiceSchema[];
  /** Present when the app serves raw endpoints. */
  endpoints?: EndpointSchema[];
  /** Present when the app has an `events` option. */
  events?: unknown;
  /** Every plugin installation, with its dashboard extension. */
  plugins?: readonly unknown[];
}

/** What `app.definition` holds of the app: the part the architecture is built from. */
export interface ArchitectureApplication {
  services: readonly AnyService[];
  /** The routes the app mounted. Without them, every action has its default route under `/api`. */
  routes?: readonly RouteIR[];
  sockets?: readonly AppSocket[];
  events?: unknown;
  plugins?: readonly unknown[];
  endpoints?: readonly EndpointSchema[];
}

const jsonSchema = (schema: AnySchema) => {
  const { schema: root, definitions } = toJsonSchemaDocument(schema);
  return Object.keys(definitions).length
    ? { ...root, $defs: definitions }
    : root;
};

/** An endpoint as the architecture shows it. `guarded` says whether middleware checks its caller. */
export const describeEndpoint = (
  def: EndpointDefinition,
  guarded: boolean,
): EndpointSchema => ({
  method: def.method,
  path: def.path,
  ...(def.summary && { summary: def.summary }),
  ...(def.description && { description: def.description }),
  hasAuthorize: guarded,
  accessPolicy: guarded ? "authorized" : "public",
  ...(def.plugin && { plugin: def.plugin }),
  ...(def.tags && { tags: def.tags }),
});

/**
 * The architecture of an app: each service with its database and its actions,
 * and the method and path of every action that has a route.
 */
export function exportArchitecture(
  application: ArchitectureApplication,
): ArchitectureSchema {
  return {
    version: "1.0.0",
    ...(application.events ? { events: application.events } : {}),
    ...(application.plugins?.length
      ? { plugins: [...application.plugins] }
      : {}),
    ...(application.endpoints?.length
      ? { endpoints: [...application.endpoints] }
      : {}),
    services: application.services.map((service) => {
      const routes = new Map(
        application.routes
          ? application.routes
              .filter((route) => route.service === service.name)
              .map((route) => [route.action, route])
          : service.listActions().flatMap((action) => {
              const route = getActionRoute(action);
              return route ? [[action.name, route] as const] : [];
            }),
      );
      return {
        name: service.name,
        options: {},
        hasDatabase: Boolean(service.database),
        ...(service.database && {
          databaseConfig: {
            engine: service.database.engine,
            tables: Object.keys(service.database.tables),
          },
        }),
        ...(service.hasCatalog || Object.keys(service.events).length
          ? {
              events: Object.values(service.events).map((ref) => ({
                name: ref.name,
                schema: jsonSchema(ref.schema),
                ...(ref.plugin ? { plugin: ref.plugin } : {}),
              })),
            }
          : {}),
        ...(application.sockets && {
          sockets: application.sockets.filter(
            (socket) => socket.service === service.name,
          ),
        }),
        actions: service.listActions().map((action) => {
          const { config } = action;
          const route = routes.get(action.name);
          const access = getActionAccess(action);
          return {
            name: action.name,
            serviceName: service.name,
            ...(route && { method: route.method, path: route.path }),
            description: config.description,
            ...(config.input && { inputSchema: jsonSchema(config.input) }),
            ...(config.output && { outputSchema: jsonSchema(config.output) }),
            hasAuthorize: access.hasAuthorize,
            hasScope: access.hasScope,
            accessPolicy: access.policy,
            ...actionOwners(action),
            ...(config.errors?.length && {
              errors: config.errors.map((cls: ErrorClass) => ({
                tag: classTag(cls),
                code: classCode(cls),
                status: classStatus(cls)!,
              })),
            }),
            emits: config.emits,
            tags: config.tags,
          } satisfies ActionSchema;
        }),
      } satisfies ServiceSchema;
    }),
  };
}
