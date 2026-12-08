import type { Handled, Yielded } from "./handler";
import type { HttpMethod } from "./action";
import type { AnyDatabaseHandle } from "./db";
import type { RateLimit, RateLimits } from "./rate-limit";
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
  traceId: string;
  requestId: string;
}

/** What a `rateLimit` `per` function of an endpoint gets as `input`: the path parameters and the query string. The body is not read yet. */
export interface EndpointLimitInput {
  params: Record<string, string>;
  query: Record<string, string | undefined>;
}

/** What it gets as `ctx`: the request, for its headers or `clientAddress(ctx)`. */
export interface EndpointLimitContext {
  request: Request;
}

/** What `onRateLimited` receives. */
export interface RateLimitedContext extends EndpointLimitInput {
  request: Request;
  /** Seconds until the window that refused the request ends. */
  retryAfterSeconds: number;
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
  /**
   * At most `max` requests per `windowMs`, per key, counted in the service's or
   * the app's key-value storage, the way an action's `rateLimit` is. It counts
   * before the body is read and before the handler runs. `per` is `"ip"` or a
   * function of `{ input: { params, query }, ctx: { request } }`; `"actor"` is
   * refused, since an endpoint runs no middleware and has no actor. A request
   * over it answers `RATE_LIMITED` (429) with `Retry-After`, or what
   * `onRateLimited` returns.
   */
  rateLimit?: RateLimits<EndpointLimitInput, EndpointLimitContext>;
  /**
   * The response for a request `rateLimit` refuses, instead of the 429 error
   * JSON: a legacy error body, a redirect, a 1x1 gif. It sets its own status
   * and headers, `Retry-After` included. A storage that is down and a limit with
   * `whenStorageDown: "reject"` still answer `SERVICE_UNAVAILABLE` (503).
   */
  onRateLimited?: (ctx: RateLimitedContext) => Response;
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
      responses: {
        200: { description: "Successful response" },
        ...(def.rateLimit && {
          429: {
            description: "Too many requests; retry after Retry-After seconds",
            headers: {
              "Retry-After": {
                description: "Seconds until the window resets",
                schema: { type: "integer", minimum: 1 },
              },
            },
          },
        }),
        ...(([def.rateLimit].flat() as (RateLimit | undefined)[]).some(
          (limit) => limit?.whenStorageDown === "reject",
        ) && {
          503: {
            description: "Rate limit storage is unavailable; retry later",
          },
        }),
      },
    };
  }
  return paths;
}
