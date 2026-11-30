import { Schema } from "effect";
import type { AnySchema, ErrorDefinition, HttpMethod } from "./action";
import type { RouteIR } from "./routes";
import type { AnyService } from "./service";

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
  accessPolicy: "public" | "authorized";
  errors?: Readonly<Record<string, ErrorDefinition>>;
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
  actions: ActionSchema[];
  /** The events the service declares, with their payload schemas; absent without a catalog or plugin events. */
  events?: { name: string; schema: unknown; plugin?: string }[];
}

/** The shape of the app that `/_brick/services` serves, and the CLI's dashboard and client contract read. */
export interface ArchitectureSchema {
  version: string;
  services: ServiceSchema[];
  /** Present when the app has an `events` option. */
  events?: unknown;
  /** Every plugin installation, with its dashboard extension. */
  plugins?: readonly unknown[];
}

/** What `app.definition` holds of the app: the part the architecture is built from. */
export interface ArchitectureApplication {
  services: readonly AnyService[];
  routes: readonly RouteIR[];
  events?: unknown;
  plugins?: readonly unknown[];
}

const jsonSchema = (schema: AnySchema) => {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema);
  return Object.keys(definitions).length
    ? { ...root, $defs: definitions }
    : root;
};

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
    services: application.services.map((service) => {
      const routes = new Map(
        application.routes
          .filter((route) => route.service === service.name)
          .map((route) => [route.action, route]),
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
        actions: service.listActions().map((action) => {
          const { config } = action;
          const route = routes.get(action.name);
          return {
            name: action.name,
            serviceName: service.name,
            ...(route && { method: route.method, path: route.path }),
            description: config.description,
            ...(config.input && { inputSchema: jsonSchema(config.input) }),
            ...(config.output && { outputSchema: jsonSchema(config.output) }),
            hasAuthorize: typeof config.authorize === "function",
            accessPolicy:
              typeof config.authorize === "function" ? "authorized" : "public",
            errors: config.errors,
            tags: config.tags,
          } satisfies ActionSchema;
        }),
      } satisfies ServiceSchema;
    }),
  };
}
