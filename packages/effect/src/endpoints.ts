import type { Handled, Yielded } from "./handler";
import type { HttpMethod } from "./action";
import type { Logger } from "./context";
import type { AnyDatabaseHandle } from "./db";
import { pathParamNames, toOpenApiPath } from "./routes";
import type { AnyService } from "./service";

export type EndpointMethod = HttpMethod;

/** What a raw endpoint's handler receives. */
export interface EndpointContext {
  params: Record<string, string>;
  query: Record<string, string | undefined>;
  /** The JSON body, the text of any other body, or `undefined`. */
  body: unknown;
  headers: Record<string, string>;
  request: Request;
  /** Set the response's status and headers. Mutate it from the handler. */
  set: { status?: number; headers: Record<string, string> };
  /** The database of `service` (or of the first service that has one); `undefined` when there is none. */
  db: any;
  logger: Logger;
  traceId: string;
  requestId: string;
}

/**
 * A plain route beside the actions: a page, a redirect, a webhook receiver for
 * a provider Brick has no verifier for. Mount it with `brick({ endpoints })` or
 * `app.endpoint()`. Its handler returns an Effect, or a generator that yields them, which may need the services
 * of the app's `layer`; a failure becomes the same error JSON as an action's.
 */
export interface EndpointDefinition<E = any, R = any, G extends Yielded = any> {
  method: EndpointMethod;
  /** Path with `:name` parameters, such as `/p/:slug`. */
  path: string;
  /**
   * Its value is the response: a `Response`, text, or JSON; `undefined` is an
   * empty 200. `ctx.set` changes the status and headers of the other kinds.
   */
  handler: (ctx: EndpointContext) => Handled<unknown, E, R, G>;
  /** Where `ctx.db` comes from: a service, or its name. Defaults to the first service with a database. */
  service?: AnyService | string;
  /** An explicit database, independent of a service. */
  database?: AnyDatabaseHandle;
  summary?: string;
  description?: string;
  tags?: string[];
  /** The plugin that contributed it; OpenAPI labels it `x-brick-plugin`. */
  plugin?: string;
  /**
   * The most bytes of request body. A request that declares more in
   * `Content-Length`, or streams more with none, is refused with `PAYLOAD_TOO_LARGE`
   * (413) before the handler runs, and a streamed body is abandoned once it passes
   * the limit. Without it the body is not capped.
   */
  maxBodyBytes?: number;
}

/** The database of the service an endpoint names, or of the first that has one. */
export function resolveEndpointDatabase(
  service: AnyService | string | undefined,
  services: readonly AnyService[],
): AnyDatabaseHandle | undefined {
  if (service)
    return (
      typeof service === "string"
        ? services.find((item) => item.name === service)
        : service
    )?.database;
  return services.find((item) => item.database)?.database;
}

/** The OpenAPI `paths` of the endpoints. */
export function endpointPaths(
  defs: readonly EndpointDefinition[],
): Record<string, any> {
  const paths: Record<string, any> = {};
  for (const def of defs) {
    const path = toOpenApiPath(def.path);
    const params = pathParamNames(def.path).map((name) => ({
      in: "path",
      name,
      required: true,
      schema: { type: "string" },
    }));
    (paths[path] ??= {})[def.method.toLowerCase()] = {
      ...(def.summary && { summary: def.summary }),
      ...(def.description && { description: def.description }),
      ...(def.tags && { tags: def.tags }),
      ...(def.plugin && { "x-brick-plugin": def.plugin }),
      ...(params.length > 0 && { parameters: params }),
      responses: { 200: { description: "Successful response" } },
    };
  }
  return paths;
}
