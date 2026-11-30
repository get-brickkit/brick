import { Effect, Layer, ManagedRuntime, type Tracer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { invalid, type AnyAction, type Wire } from "./action";
import { exportArchitecture } from "./architecture";
import { createLogger, requestIds } from "./context";
import { markDashboardArrival } from "./dashboard-identity";
import { normalizeDashboard, type DashboardOptions } from "./dashboard";
import { BrickError, STANDARD_ERRORS, toErrorResponse } from "./errors";
import {
  LOCAL_FILES_ROUTE,
  localFileDirs,
  localFilesRoute,
} from "./file-storage";
import { OPENAPI_DEFAULTS, generateOpenApiSpec } from "./openapi";
import { resolveSecrets, type SecretSource } from "./secrets";
import {
  instrumentFetch,
  recordResponse,
  telemetryLayer,
  traceparentOf,
  traceRequest,
} from "./telemetry";
import {
  DEFAULT_PREFIX,
  describeRoutes,
  isObjectSchema,
  type RouteIR,
} from "./routes";
import type { AnyService } from "./service";

export interface RequestLoggingOptions {
  /** Where each line goes (default: the console). */
  logger?: (message: string) => void;
}

export interface BrickOptions {
  services: readonly AnyService[];
  /**
   * The Effect layer that provides the services the callbacks use. It is built
   * with the services' databases, once, on the first request, and released when the app stops.
   */
  layer?: Layer.Layer<never, any, never>;
  /** The route prefix of actions (default `/api`). */
  prefix?: string;
  /** `title`, `version` and `description` go in the OpenAPI document. */
  title?: string;
  version?: string;
  description?: string;
  /** Serve `/openapi.json` and `/docs` (default true). */
  docs?: boolean;
  /** Log `METHOD /path → status (Nms)` per request (default true). */
  requestLogging?: boolean | RequestLoggingOptions;
  /**
   * Record a span for each request, action, outbound `fetch` and SQL
   * statement (default false). `brick dev` and the dashboard read them from
   * `spanStore`.
   */
  telemetry?: boolean;
  /**
   * Monitoring dashboard for `brick start`, on a port of its own and behind
   * `auth`. Setting it turns on `telemetry`. See `DashboardOptions`.
   */
  dashboard?: DashboardOptions;
  /** Where `defineSecret` reads from, and whether to check every secret at startup (default true). */
  secrets?: { source?: SecretSource; validate?: boolean };
}

export interface ListeningServer {
  readonly port: number | undefined;
  readonly url: URL;
}

/** The app `brick` returns: a fetch handler, a server, and a description of what it serves. */
export interface BrickApp {
  /** A plain fetch handler: `Bun.serve({ fetch: app.fetch })`. */
  readonly fetch: (
    input: Request | string | URL,
    init?: RequestInit,
  ) => Promise<Response>;
  /** `fetch` under the name `@brickkit/core`'s app has. */
  readonly handle: (
    input: Request | string | URL,
    init?: RequestInit,
  ) => Promise<Response>;
  /** Serve over HTTP with `Bun.serve`. */
  listen(port: number): ListeningServer;
  /** Stop the server, then release the layer and the databases. */
  stop(): Promise<void>;
  /** The server `listen` or `serve` opened, until the app stops. */
  readonly server: ListeningServer | undefined;
  /** Start serving on `port`: what `brick start` and the CLI's workers call. */
  serve(options: { port: number }): Promise<BrickApp>;
  /** Stop for good: what the CLI calls at SIGINT and SIGTERM. */
  shutdown(): Promise<void>;
  /** The OpenAPI document `/openapi.json` serves. */
  openApiDocument(): Record<string, any>;
  /** The OpenAPI documents the dashboard's APIs view shows: the app's own, when `docs` is on. */
  referenceDocuments(): Promise<
    { title: string; document: Record<string, any> }[]
  >;
  readonly definition: {
    readonly services: readonly AnyService[];
    readonly prefix: string;
    readonly routes: readonly RouteIR[];
    /** Whether spans are recorded: `telemetry`, or a `dashboard`. */
    readonly telemetry: boolean;
    readonly dashboard: DashboardOptions | undefined;
  };
}

const scalarDocsHTML = (specUrl: string, title: string) => `<!doctype html>
<html>
  <head>
    <title>${title} — API Reference</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      body { margin: 0; padding: 0; height: 100vh; }
    </style>
  </head>
  <body>
    <script
      id="api-reference"
      data-url="${specUrl}"
      data-configuration='{"theme": "purple", "layout": "modern"}'
      src="https://cdn.jsdelivr.net/npm/@scalar/api-reference">
    </script>
  </body>
</html>`;

const success = (result: unknown) =>
  result === undefined
    ? HttpServerResponse.empty({ status: 200 })
    : typeof result === "string"
      ? HttpServerResponse.text(result)
      : HttpServerResponse.jsonUnsafe(result);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The action's input from the query string, or from the JSON body, with the path parameters on top. */
const readInput = (route: RouteIR, action: AnyAction) =>
  Effect.gen(function* () {
    const { input } = action.config;
    if (!input) return undefined;
    const params = Object.fromEntries(
      Object.entries(yield* HttpRouter.params).filter(
        ([, value]) => value !== undefined,
      ),
    );
    if (route.inputSource === "query")
      return { ...(yield* HttpServerRequest.ParsedSearchParams), ...params };
    const request = yield* HttpServerRequest.HttpServerRequest;
    const text = yield* request.text;
    let body: unknown;
    if (text)
      try {
        body = JSON.parse(text);
      } catch {
        return yield* invalid(action.name, "input", [
          { path: "", message: "Body is not valid JSON" },
        ]);
      }
    if (
      Object.keys(params).length &&
      (body === undefined || isPlainObject(body))
    )
      return { ...body, ...params };
    return body === undefined && isObjectSchema(input) ? {} : body;
  });

/**
 * Create the app: a fetch handler that serves every service's actions, plus
 * `/_health`, an OpenAPI document at `/openapi.json` and Scalar at `/docs`.
 * Routes, success bodies and error JSON are the same as `@brickkit/core`'s, so
 * its typed client works against it.
 *
 * @throws When two services share a name, or two actions share a URL segment.
 * @example
 * export default brick({ services: [pages], layer: Mailer.layer });
 */
export function brick(options: BrickOptions): BrickApp {
  const {
    services,
    prefix = DEFAULT_PREFIX,
    title = OPENAPI_DEFAULTS.title,
    version = OPENAPI_DEFAULTS.version,
    docs = true,
    requestLogging = true,
  } = options;
  if (options.secrets?.validate !== false)
    resolveSecrets({ source: options.secrets?.source });
  const dashboard = normalizeDashboard(options.dashboard);
  // The dashboard shows what is traced, so having one means tracing.
  const telemetry = options.telemetry === true || dashboard !== undefined;
  if (telemetry) instrumentFetch();
  const { routes, bindings } = describeRoutes(services, prefix);
  const definition = Object.freeze({
    services: Object.freeze([...services]),
    prefix,
    routes: Object.freeze(routes),
    telemetry,
    dashboard,
  });
  let architecture: string | undefined;
  const architectureJson = () =>
    (architecture ??= JSON.stringify(exportArchitecture(definition)));
  const openApiDocument = () =>
    generateOpenApiSpec({
      title,
      version,
      description: options.description,
      prefix,
      services,
    });
  const spec = docs ? JSON.stringify(openApiDocument()) : "";

  const databases = new Set(
    services.flatMap((service) =>
      service.database ? [service.database.layer] : [],
    ),
  );
  const layers = [
    ...(options.layer ? [options.layer] : []),
    ...databases,
    ...(telemetry ? [telemetryLayer] : []),
  ];
  const runtime = ManagedRuntime.make(
    layers.length
      ? Layer.mergeAll(...(layers as [Layer.Layer<never, any, never>]))
      : Layer.empty,
  );

  const log =
    requestLogging === false
      ? undefined
      : requestLogging === true
        ? console.log
        : (requestLogging.logger ?? console.log);
  const logger = createLogger();

  /**
   * The route's response, with the trace ids echoed and the request logged.
   * With `trace`, and `telemetry` on, the request is a span.
   */
  const serve = (
    respond: (
      ids: ReturnType<typeof requestIds>,
      web: Request,
    ) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      unknown,
      HttpServerRequest.ParsedSearchParams | HttpRouter.RouteContext
    >,
    trace?: { method: string; path: string },
  ) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const web =
        request.source instanceof Request
          ? request.source
          : yield* HttpServerRequest.toWeb(request);
      markDashboardArrival(web);
      const started = Date.now();
      const answer = (span?: Tracer.Span) =>
        Effect.gen(function* () {
          const ids = requestIds(web.headers, span?.traceId);
          let failure: ReturnType<typeof toErrorResponse> | undefined;
          const response = HttpServerResponse.setHeaders(
            yield* respond(ids, web).pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => {
                  const envelope = toErrorResponse(cause, {
                    logger,
                    requestId: ids.requestId,
                  });
                  failure = envelope;
                  return HttpServerResponse.jsonUnsafe(envelope, {
                    status: envelope.status,
                  });
                }),
              ),
            ),
            {
              "x-trace-id": ids.traceId,
              "x-request-id": ids.requestId,
              ...(span && { traceparent: traceparentOf(span) }),
            },
          );
          if (span) recordResponse(span, response, ids.traceId, failure);
          return response;
        });
      const response =
        trace && telemetry
          ? yield* Effect.flatMap(runtime.contextEffect, (context) =>
              traceRequest(web, trace.method, trace.path, answer).pipe(
                Effect.provideContext(context),
              ),
            )
          : yield* answer();
      log?.(
        `${web.method} ${new URL(web.url).pathname} → ${response.status} (${Date.now() - started}ms)`,
      );
      return response;
    });

  const actionRoutes = routes.map((route, index) => {
    const { action } = bindings[index]!;
    const wire: Wire = route.inputSource === "query" ? "query" : "json";
    return HttpRouter.route(
      route.method,
      route.path as `/${string}`,
      serve(
        ({ traceId, requestId }, web) =>
          Effect.gen(function* () {
            const input = yield* readInput(route, action);
            const context = yield* runtime.contextEffect;
            const result = yield* action
              .execute({
                input,
                wire,
                ctx: { request: web, logger, traceId, requestId },
              })
              .pipe(Effect.provideContext(context));
            return success(result);
          }),
        { method: route.method, path: route.path },
      ),
    );
  });
  const get = (
    path: `/${string}`,
    response: () => HttpServerResponse.HttpServerResponse,
  ) =>
    HttpRouter.route(
      "GET",
      path,
      serve(() => Effect.sync(response)),
    );
  const builtIns = [
    get("/_health", () =>
      HttpServerResponse.jsonUnsafe({
        status: "ok",
        uptime: process.uptime(),
        timestamp: Date.now(),
      }),
    ),
    ...(docs
      ? [
          get(OPENAPI_DEFAULTS.path, () =>
            HttpServerResponse.text(spec, {
              contentType: "application/json;charset=utf-8",
            }),
          ),
          get("/docs", () =>
            HttpServerResponse.text(
              scalarDocsHTML(OPENAPI_DEFAULTS.path, title),
              {
                contentType: "text/html; charset=utf-8",
              },
            ),
          ),
        ]
      : []),
    get("/_brick/services", () =>
      HttpServerResponse.text(architectureJson(), {
        contentType: "application/json;charset=utf-8",
      }),
    ),
    ...(localFileDirs().size
      ? [
          HttpRouter.route(
            "GET",
            LOCAL_FILES_ROUTE,
            serve((_, web) =>
              Effect.promise(() => localFilesRoute(localFileDirs())(web)).pipe(
                Effect.map(HttpServerResponse.fromWeb),
              ),
            ),
          ),
        ]
      : []),
  ];
  const notFound = HttpRouter.route(
    "*",
    "*",
    serve(() =>
      Effect.fail(
        new BrickError({ code: "NOT_FOUND", ...STANDARD_ERRORS.NOT_FOUND }),
      ),
    ),
  );

  const web = HttpRouter.toWebHandler(
    HttpRouter.addAll([...builtIns, ...actionRoutes, notFound]),
    { disableLogger: true },
  );
  const fetch: BrickApp["fetch"] = (input, init) =>
    web.handler(
      input instanceof Request && init === undefined
        ? input
        : new Request(input, init),
    );
  let server:
    | (ListeningServer & { stop(force?: boolean): unknown })
    | undefined;
  const app: BrickApp = {
    fetch,
    handle: fetch,
    listen(port) {
      server = Bun.serve({ port, fetch: (request) => fetch(request) });
      return server;
    },
    async stop() {
      await server?.stop(true);
      server = undefined;
      await web.dispose();
      await runtime.dispose();
    },
    get server() {
      return server;
    },
    async serve({ port }) {
      app.listen(port);
      return app;
    },
    shutdown: () => app.stop(),
    openApiDocument,
    referenceDocuments: async () =>
      docs ? [{ title, document: openApiDocument() }] : [],
    definition,
  };
  return app;
}
