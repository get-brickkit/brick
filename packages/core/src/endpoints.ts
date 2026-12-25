import type { Handled, Yielded } from "./handler";
import type { HttpMethod } from "./action";
import type { AnyDatabaseHandle } from "./db";
import type { AnyMiddleware } from "./middleware";
import { retryAfterHeader, type RateLimit } from "./rate-limit";
import { pathParamNames, toOpenApiPath } from "./routes";
import type { AnyService } from "./service";

export type EndpointMethod = HttpMethod;

/** What a raw endpoint's handler receives. */
export interface EndpointContext {
  params: Record<string, string>;
  query: Record<string, string | undefined>;
  /** The JSON body, the text of any other body, or `undefined`, as it is with `streamBody`. */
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

/** An endpoint's limit: as an action's, but never `per: "actor"`, since it counts before the endpoint's middleware knows the actor. */
export type EndpointRateLimit = Omit<
  RateLimit<EndpointLimitInput, EndpointLimitContext>,
  "per"
> & {
  readonly per: Exclude<
    RateLimit<EndpointLimitInput, EndpointLimitContext>["per"],
    "actor"
  >;
};

/**
 * A plain route beside the actions: a page, a redirect, a webhook receiver for
 * a provider Brick has no verifier for. Mount it with `Brick.App({ endpoints })` or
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
  /**
   * What checks the caller, the same values a service takes. They run in order
   * for each request, after `rateLimit` and before the body is read, and the
   * handler gets what they provide (`yield* Actor`). A failure answers the error
   * JSON an action behind them would. Without it anyone may call the endpoint:
   * the middleware of `service` does not apply. A `resolve` that reads the body
   * must read `request.clone()`, or the handler's `body` cannot be read. With
   * `streamBody`, do not read the body there at all: a clone holds in memory what
   * the handler has not read yet.
   *
   * In a definition written in place, a handler that reads a service which
   * neither the list nor the app's `layer` provides does not compile. An app
   * with no `layer`, and an endpoint typed `EndpointDefinition`, are not checked:
   * there it answers 500.
   */
  middleware?: readonly AnyMiddleware[];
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
   * the limit. Without it the body is not capped. Not with `streamBody`.
   */
  maxBodyBytes?: number;
  /**
   * Leaves the body to the handler, which starts before the body has arrived and
   * reads it from `request`, such as `request.body` for `files.in(tenant).putStream`.
   * `body` is then `undefined`. Without it Brick reads the whole body into memory
   * first. The handler caps what it reads, as `putStream` does with `maxBytes`:
   * `maxBodyBytes` beside it is refused at startup.
   *
   * Under `app.listen` the request is cut after 60 seconds in which no byte of the
   * body moved, because the client sent none or the handler read none. In your own
   * `Bun.serve`, its `idleTimeout` decides, 10 seconds by default.
   */
  streamBody?: boolean;
  /**
   * At most `max` requests per `windowMs`, per key, counted in the service's or
   * the app's key-value storage, the way an action's `rateLimit` is. It counts
   * before the body is read and before the handler runs. `per` is `"ip"` or a
   * function of `{ input: { params, query }, ctx: { request } }`; there is no
   * `"actor"`, since it counts before `middleware` runs. A `per` function gets the
   * path parameters decoded and as written, so `/px/ABC` and `/px/abc` are two
   * keys: normalize the value in `per` the way the handler does. A request over
   * the limit answers `RATE_LIMITED` (429) with `Retry-After`, or what
   * `onRateLimited` returns.
   */
  rateLimit?: EndpointRateLimit | readonly EndpointRateLimit[];
  /**
   * The response for a request `rateLimit` refuses, instead of the 429 error
   * JSON: a legacy error body, a redirect, a 1x1 gif. It must return a
   * `Response` at once, not a promise, and sets its own status and headers,
   * `Retry-After` included. Any other return, or a throw, is logged once and
   * the request gets the 429 error JSON. A storage that is down and a limit
   * with `whenStorageDown: "reject"` still answer `SERVICE_UNAVAILABLE` (503).
   * Needs `rateLimit`.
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

/** Whether middleware checks the caller of an endpoint. */
export const isGuarded = (def: EndpointDefinition): boolean =>
  Boolean(def.middleware?.length);

/** Refuses a `middleware` that would not run, such as one outside a list: the endpoint would be open to anyone. */
export function checkEndpointMiddleware(def: EndpointDefinition): void {
  const list: unknown = def.middleware;
  const listed = list !== undefined && !(Array.isArray(list) && !list.length);
  if (!listed && (def as { public?: unknown }).public === false)
    throw new Error(
      `Endpoint '${def.method} ${def.path}': \`public: false\` would be ignored here, and anyone may call it. List the \`middleware\` that checks the caller: middleware: [Authenticated].`,
    );
  if (list === undefined) return;
  if (
    !Array.isArray(list) ||
    !Array.from(list).every((item) => typeof item?.resolve === "function")
  )
    throw new Error(
      `Endpoint '${def.method} ${def.path}': middleware must be a list of what Brick.Middleware() returns: middleware: [Authenticated].`,
    );
}

/** The OpenAPI schema of the error envelope with one `code` and `status`. */
export const errorSchema = (code: string, status: number) => ({
  allOf: [
    { $ref: "#/components/schemas/ErrorEnvelope" },
    {
      type: "object",
      properties: { code: { const: code }, status: { const: status } },
    },
  ],
});
const errorContent = (code: string, status: number) => ({
  "application/json": { schema: errorSchema(code, status) },
});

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
    // The path is written in the code of the app, never taken from a request.
    // codeql[js/prototype-polluting-assignment]
    (paths[path] ??= {})[def.method.toLowerCase()] = {
      ...(def.summary && { summary: def.summary }),
      ...(def.description && { description: def.description }),
      ...(def.tags && { tags: def.tags }),
      ...(def.plugin && { "x-brick-plugin": def.plugin }),
      ...(params.length > 0 && { parameters: params }),
      ...(isGuarded(def) && { security: [{ bearerAuth: [] }] }),
      responses: {
        200: { description: "Successful response" },
        ...(isGuarded(def) && {
          401: {
            description: "Authentication required",
            content: errorContent("UNAUTHORIZED", 401),
          },
          403: {
            description: "Access denied",
            content: errorContent("FORBIDDEN", 403),
          },
        }),
        // With onRateLimited the answer is the endpoint's own, which OpenAPI cannot describe.
        ...(def.rateLimit &&
          !def.onRateLimited && {
            429: {
              description: "Too many requests; retry after Retry-After seconds",
              headers: { "Retry-After": retryAfterHeader },
              content: errorContent("RATE_LIMITED", 429),
            },
          }),
        ...([def.rateLimit]
          .flat()
          .some((limit) => limit?.whenStorageDown === "reject") && {
          503: {
            description: "Rate limit storage is unavailable; retry later",
            headers: { "Retry-After": retryAfterHeader },
            content: errorContent("SERVICE_UNAVAILABLE", 503),
          },
        }),
      },
    };
  }
  return paths;
}
