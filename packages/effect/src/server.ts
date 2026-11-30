import { Effect, Layer, ManagedRuntime } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { invalid, type AnyAction, type Wire } from "./action";
import { createLogger, requestIds } from "./context";
import {
  BrickError,
  DuplicateNameError,
  STANDARD_ERRORS,
  toErrorResponse,
} from "./errors";
import { OPENAPI_DEFAULTS, generateOpenApiSpec } from "./openapi";
import { markAddressSource, type ClientIp } from "./rate-limit";
import { getPluginEndpoints, installedPlugins } from "./plugin";
import { pluginLifecycle, setupAppPlugins } from "./plugin-app";
import type { PluginInstance } from "./define-plugin";
import type { InstalledPlugin } from "./plugin-types";
import {
  DEFAULT_PREFIX,
  describeRoutes,
  isObjectSchema,
  routeKey,
  type RouteIR,
} from "./routes";
import type { AnyService } from "./service";
import {
  createEvents,
  type AppEvents,
  type EventsDefinition,
} from "./events/hub";
import type { EventsOptions } from "./events/types";
import { mountSockets, type SocketsOptions } from "./socket-server";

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
   * Listeners, schedules and delivery. Events are recorded in the same
   * transaction as the writes that cause them once a service's database holds
   * an `outboxTable()`.
   */
  events?: EventsOptions;
  /**
   * Where the client address of a request comes from, for `rateLimit` per
   * `"ip"`: the socket peer (what `listen` knows) by default. Behind a proxy,
   * read the header the proxy sets, and only after checking the request came
   * from it. It must not be async.
   *
   * @example
   * clientIp: ({ request, peer }) => request.headers.get("x-real-ip") ?? peer
   */
  clientIp?: ClientIp;
  /** Where the services' sockets deliver: a broker to reach other processes, and the secret that signs replay sequences. `listen` serves the sockets. */
  sockets?: SocketsOptions;
  /**
   * App-wide plugins from `definePlugin`, in install order: their `app` part
   * adds start/stop lifecycle and middleware. Plugins installed with
   * `service.use()` or `resource.use()` run their `app` part too.
   */
  plugins?: readonly PluginInstance<any, any>[];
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
  /**
   * Serve over HTTP with `Bun.serve`. Requests wait for the plugins to start;
   * if one fails, the failure is logged and the server stops.
   */
  listen(port: number): ListeningServer;
  /** Start the plugins, in install order, once. A failed start stops those before it and rejects. */
  start(): Promise<void>;
  /** Stop the server, then the plugins in reverse order, then release the layer and the databases. */
  stop(): Promise<void>;
  /** Drive delivery by hand: `drain()`, `start()`, `stop()`. `undefined` without the `events` option. */
  readonly events: AppEvents | undefined;
  readonly definition: {
    readonly services: readonly AnyService[];
    readonly prefix: string;
    readonly routes: readonly RouteIR[];
    readonly events?: EventsDefinition;
    readonly plugins: readonly InstalledPlugin[];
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
    : result instanceof Response
      ? HttpServerResponse.fromWeb(result)
      : typeof result === "string"
        ? HttpServerResponse.text(result)
        : HttpServerResponse.jsonUnsafe(result);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The body of a plugin endpoint's request: JSON, else text. Read from a copy, so the handler's `request` stays unread. */
const readBody = (web: Request) =>
  web.method === "GET" || web.method === "HEAD"
    ? Effect.succeed(undefined)
    : Effect.gen(function* () {
        const text = yield* Effect.promise(() => web.clone().text());
        if (!text) return undefined;
        if (!web.headers.get("content-type")?.includes("json")) return text;
        try {
          return JSON.parse(text) as unknown;
        } catch {
          return yield* invalid("endpoint", "input", [
            { path: "", message: "Body is not valid JSON" },
          ]);
        }
      });

/** The response for what a plugin endpoint or middleware returned. */
const answer = (
  result: unknown,
  set: {
    status?: number | string | undefined;
    headers: Record<string, string>;
  },
): Response =>
  result instanceof Response
    ? result
    : new Response(
        result === undefined
          ? null
          : typeof result === "string"
            ? result
            : JSON.stringify(result),
        {
          status: set.status === undefined ? 200 : Number(set.status),
          headers: {
            ...(result !== undefined &&
              typeof result !== "string" && {
                "content-type": "application/json",
              }),
            ...set.headers,
          },
        },
      );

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
  const { routes, bindings } = describeRoutes(services, prefix);
  const plugins = setupAppPlugins(
    services.flatMap((service) => installedPlugins(service)),
    options.plugins ?? [],
  );
  const spec = docs
    ? JSON.stringify(
        generateOpenApiSpec({
          title,
          version,
          description: options.description,
          prefix,
          services,
        }),
      )
    : "";

  const databases = new Set(
    services.flatMap((service) =>
      service.database ? [service.database.layer] : [],
    ),
  );
  const layers = [...(options.layer ? [options.layer] : []), ...databases];
  const base: Layer.Layer<never, any, never> = layers.length
    ? Layer.mergeAll(...(layers as [Layer.Layer<never, any, never>]))
    : Layer.empty;
  const events = options.events && createEvents(options.events, services);
  const runtime = ManagedRuntime.make(
    events
      ? (events.layer.pipe(Layer.provideMerge(base)) as unknown as Layer.Layer<
          never,
          any,
          never
        >)
      : base,
  );
  const appEvents = events?.bind(runtime);

  const log =
    requestLogging === false
      ? undefined
      : requestLogging === true
        ? console.log
        : (requestLogging.logger ?? console.log);
  const logger = createLogger();

  /** The route's response, with the trace ids echoed and the request logged. */
  const serve = (
    respond: (
      ids: ReturnType<typeof requestIds>,
      web: Request,
    ) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      unknown,
      HttpServerRequest.ParsedSearchParams | HttpRouter.RouteContext
    >,
  ) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const web =
        request.source instanceof Request
          ? request.source
          : yield* HttpServerRequest.toWeb(request);
      const ids = requestIds(web.headers);
      const started = Date.now();
      const response = HttpServerResponse.setHeaders(
        yield* respond(ids, web).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              const envelope = toErrorResponse(cause, {
                logger,
                requestId: ids.requestId,
              });
              const retry = (
                envelope.details as { retryAfterSeconds?: unknown }
              )?.retryAfterSeconds;
              return HttpServerResponse.jsonUnsafe(envelope, {
                status: envelope.status,
                ...(envelope.status === 429 &&
                  Number.isFinite(retry) && {
                    headers: {
                      "retry-after": String(
                        Math.max(1, Math.ceil(retry as number)),
                      ),
                    },
                  }),
              });
            }),
          ),
        ),
        { "x-trace-id": ids.traceId, "x-request-id": ids.requestId },
      );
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
      serve(({ traceId, requestId }, web) =>
        Effect.gen(function* () {
          const call = { request: web, logger, traceId, requestId };
          const run = action.deliver
            ? action.deliver(web, call)
            : action.execute({
                input: yield* readInput(route, action),
                wire,
                ctx: call,
              });
          const context = yield* runtime.contextEffect;
          return success(yield* run.pipe(Effect.provideContext(context)));
        }),
      ),
    );
  });
  const taken = new Set(
    routes.map((route) => routeKey(route.method, route.path)),
  );
  const endpointRoutes = services.flatMap((service) =>
    getPluginEndpoints(service, prefix).map((endpoint) => {
      const key = routeKey(endpoint.method, endpoint.path);
      if (taken.has(key))
        throw new DuplicateNameError(
          `Brick: duplicate plugin route '${endpoint.method} ${endpoint.path}'`,
        );
      taken.add(key);
      return HttpRouter.route(
        endpoint.method,
        endpoint.path as `/${string}`,
        serve(({ traceId, requestId }, web) =>
          Effect.gen(function* () {
            const set: { status?: number; headers: Record<string, string> } = {
              headers: {},
            };
            const params = Object.fromEntries(
              Object.entries(yield* HttpRouter.params).filter(
                ([, value]) => value !== undefined,
              ),
            ) as Record<string, string>;
            const result = yield* endpoint
              .handler(
                {
                  params,
                  query: Object.fromEntries(new URL(web.url).searchParams),
                  body: yield* readBody(web),
                  headers: Object.fromEntries(web.headers),
                  request: web,
                  set,
                },
                { request: web, logger, traceId, requestId },
              )
              .pipe(Effect.provideContext(yield* runtime.contextEffect));
            return HttpServerResponse.fromWeb(answer(result, set));
          }),
        ),
      );
    }),
  );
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
    HttpRouter.addAll([
      ...builtIns,
      ...actionRoutes,
      ...endpointRoutes,
      notFound,
    ]),
    { disableLogger: true },
  );
  /** What a plugin's middleware answers with, or `undefined` to let the request through. */
  const intercept = async (request: Request) => {
    for (const handler of plugins.middleware) {
      const set: { status?: number | string; headers: Record<string, string> } =
        { headers: {} };
      const answered = await runtime.runPromise(
        handler({ request, set }).pipe(
          Effect.map((result) =>
            result === undefined ? undefined : answer(result, set),
          ),
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              const envelope = toErrorResponse(cause, { logger });
              return Response.json(envelope, { status: envelope.status });
            }),
          ),
        ) as Effect.Effect<Response | undefined>,
      );
      if (answered) return answered;
    }
  };
  const fetch: BrickApp["fetch"] = async (input, init) => {
    const request =
      input instanceof Request && init === undefined
        ? input
        : new Request(input, init);
    markAddressSource(request, {
      clientIp: options.clientIp,
      server: () => server,
    });
    return (
      (plugins.middleware.length ? await intercept(request) : undefined) ??
      web.handler(request)
    );
  };
  const sockets = mountSockets({
    services,
    prefix,
    routes,
    sockets: options.sockets,
    // The layer is the app's only source of services, as for actions.
    run: (effect) =>
      runtime.runPromiseExit(effect as Effect.Effect<any, any, never>),
  });
  const plugged = pluginLifecycle(plugins.lifecycles, (effect) =>
    runtime.runPromise(effect as Effect.Effect<void, unknown>),
  );
  let server:
    | (ListeningServer & {
        stop(force?: boolean): unknown;
        requestIP(request: Request): { address: string } | null;
      })
    | undefined;
  return {
    fetch,
    handle: fetch,
    start: plugged.start,
    listen(port) {
      const ready = plugins.lifecycles.length ? plugged.start() : undefined;
      server = Bun.serve({
        port,
        fetch: async (request, bun) => {
          if (sockets?.matches(request)) return sockets.upgrade(request, bun);
          await ready;
          return fetch(request);
        },
        websocket: sockets?.websocket ?? { message() {} },
      });
      const startEvents = () =>
        appEvents
          ?.start()
          .catch((error) => console.error("[Brick events]", error));
      if (ready)
        ready.then(startEvents, (error) => {
          console.error("[Brick] A plugin failed to start:", error);
          void server?.stop(true);
        });
      else startEvents();
      return server;
    },
    async stop() {
      await server?.stop(true);
      server = undefined;
      try {
        await sockets?.dispose();
        await plugged.stop();
      } finally {
        try {
          await appEvents?.stop();
        } finally {
          await web.dispose();
          await runtime.dispose();
        }
      }
    },
    events: appEvents,
    definition: Object.freeze({
      services: Object.freeze([...services]),
      prefix,
      routes: Object.freeze(routes),
      ...(events ? { events: events.describe() } : {}),
      plugins: Object.freeze(plugins.plugins),
    }),
  };
}
