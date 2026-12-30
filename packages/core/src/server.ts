import type { GLOBAL_SYMBOL } from "./client/telemetry-names";
import { asRun, markedInRequest } from "./told";
import { existsSync } from "node:fs";
import {
  Cause,
  Clock,
  ConfigProvider,
  Context,
  Effect,
  Exit,
  type Fiber,
  Layer,
  Logger,
  ManagedRuntime,
  identity,
  Option,
  Predicate,
  Result,
  Scope,
  References,
  Tracer,
} from "effect";
import {
  FindMyWay,
  HttpEffect,
  type HttpMethod,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import { invalid, type AnyAction, type Wire } from "./action";
import { handler, SkipSpans, type Yielded } from "./handler";
import { resolveAll, type AnyMiddleware } from "./middleware";
import type {
  AppCheck,
  EndpointCheck,
  EndpointsCheck,
  Infrastructure,
  LayerOut,
  StillNeeded,
} from "./app-requirements";
import {
  exportArchitecture,
  type AppSocket,
  type ArchitectureSchema,
} from "./architecture";
import { describeClientContract, type ClientContractSource } from "./contract";
import { baseContext, inCall, requestIds } from "./context";
import { corsHook, type CorsOptions } from "./cors";
import {
  keepTraceIds,
  withHeaders,
  type OnError,
  type OnResponse,
} from "./response-hooks";
import { dashboardMcpCaller, markDashboardArrival } from "./dashboard-identity";
import {
  DASHBOARD_MCP_ROUTE,
  DASHBOARD_MCP_TOOLS,
  normalizeDashboard,
  type DashboardOptions,
} from "./dashboard";
import {
  createMcpHandler,
  createMcpRegistry,
  type McpRegistry,
  type McpToolDefinition,
} from "./mcp";
import {
  scalarDocsHTML,
  swaggerDocsHTML,
  normalizeDocumentation,
  type ApiDocument,
  type DocumentationOptions,
  type OpenApiDocument,
  type ReferenceOptions,
} from "./docs";
import {
  checkBodyLimit,
  declaresOver,
  payloadTooLarge,
  readCapped,
} from "./body-limit";
import {
  checkEndpointMiddleware,
  endpointPaths,
  isGuarded,
  resolveEndpointDatabase,
  type EndpointContext,
  type EndpointDefinition,
} from "./endpoints";
import {
  BrickError,
  DuplicateNameError,
  Forbidden,
  RateLimited,
  asFailure,
  causeOf,
  isQuiet,
  toErrorResponse,
} from "./errors";
import {
  LOCAL_FILES_ROUTE,
  localFileDirs,
  localDirOf,
  localFilesRoute,
  type FileStorage,
} from "./file-storage";
import { formObject } from "./form";
import { brickLogger } from "./logger";
import {
  OPENAPI_DEFAULTS,
  generateOpenApiSpec,
  securitySchemes,
} from "./openapi";
import { getGlobalRegistry } from "./registry";
import { staticFiles, type StaticOptions } from "./static";
import { loggerOf, type RequestLoggingOptions } from "./request-logger";
import {
  AppConfig,
  BeforeSchemaChange,
  EarlyReads,
  PROVIDE_AROUND,
  checkConfigs,
  checkRecord,
  configNames,
  configsOf,
  schemaChangeCheck,
  type ConfigReaders,
  withOtherProblems,
  type AnyConfig,
  type ConfigRecord,
} from "./config";
import { isRedisBroker, settleBroker } from "./socket-redis";
import {
  Telemetry,
  instrumentFetch,
  recordResponse,
  cliListeners,
  telemetryLayerOf,
  type TelemetryOptions,
  traceparentOf,
  traceRequest,
} from "./telemetry";
import {
  AppStorage,
  isRedis,
  isUnshared,
  type KeyValueStorage,
} from "./storage";
import {
  endpointRateLimit,
  markAddressSource,
  type ClientIp,
} from "./rate-limit";
import {
  getPluginEndpoints,
  installedPlugins,
  type PluginEndpoint,
} from "./plugin";
import { pluginLifecycle, setupAppPlugins } from "./plugin-app";
import { engineSqliteFiles, useFeature, wasUsed } from "./features";
import { refuseIgnored, refuseIgnoredIn, rejectRemoved } from "./guard";
import { checkRecordAccess } from "./resource";
import {
  isSqliteFile,
  type AnyDatabaseHandle,
  type HostedDatabase,
} from "./db";
import type { EventListener } from "./events/types";
import type { DeclaredSchedule } from "./schedule-control";
import { partsOf } from "./service-internals";
import type { AnyFiles, Files } from "./files";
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
import { isForeignService } from "./service-internals";
import { brickVersion, oneCopyHelp } from "./version";
import type { AnyTool } from "./tool";
import {
  API_WITHOUT_LISTENERS,
  createEvents,
  Events,
  type AppEvents,
  type EventsDefinition,
} from "./events/hub";
import { isOutboxTable } from "./events/outbox";
import type { EventsOptions } from "./events/types";
import {
  mountSockets,
  type SocketMount,
  type SocketsOptions,
} from "./socket-server";
import {
  mountRawSockets,
  noRawSockets,
  type RawSocketStats,
} from "./raw-socket";
import { workflowRuns, type WorkflowRuns } from "./workflow-runs";
import { BackgroundScope } from "./background";
import { ProcessRole, resolveRole, type Role } from "./role";
import { WorkflowState } from "./workflows";
import { AppBroker, isLocalBroker, localBroker, socketPath } from "./socket";
import { prettyCause } from "./validation-issues";
import {
  failureLog,
  interruptAsFailure,
  tellWith,
  toolsOfLayer,
  AppEnd,
  type FailurePlace,
  type TellFailure,
} from "./failures";

export interface AppOptions<
  TActions extends readonly AnyAction[] = readonly AnyAction[],
  TLayer extends Layer.Layer<never, any, never> | undefined = Layer.Layer<
    never,
    any,
    never
  >,
  TServices extends readonly AnyService[] = readonly AnyService[],
> {
  /**
   * The services to serve, with their listeners and schedules. Default: every
   * service `Brick.Service` registered, from the global registry. The compiler
   * checks `layer` against the `uses` of each service in a literal array; a list
   * typed `AnyService[]` is not checked.
   */
  services?: TServices;
  /**
   * The actions the app runs, so the compiler checks `layer` against them: a
   * service they need that the layer does not provide is a type error that
   * names it. The databases, `ProcessRole`, `BackgroundScope`, the app's
   * `storage` and `events`, and what a service's middleware provides need no
   * layer. Nothing is checked without `actions`, and nothing changes at run
   * time: every action of `services` is served either way. Write the list as a
   * literal array (`[ship, cancel]`): a list typed `AnyAction[]`, or one action
   * whose requirements are not typed, is not checked.
   */
  actions?: TActions;
  /**
   * The Effect layer that provides the services the callbacks use. It is built
   * with the services' databases, once, when the app starts (`start()`,
   * `serve()`, `listen()`), or on the first call of an app that never started,
   * and released when the app stops. A layer that fails to build fails `start()`.
   * Work that belongs to the app, such as a poller, goes in it as `background(...)`.
   *
   * Leave it out when an Effect app of yours provides the services instead: the
   * type of the app then carries what it still needs, and `Brick.layer(app)`
   * requires it. Such an app has no `fetch`, `listen`, `serve` or `start` of its own.
   */
  layer?: TLayer;
  /**
   * The `Config` values that only a layer, a middleware or an endpoint reads:
   * `config: { resendKey }`. A platform such as Cloudflare gives them to the app,
   * and the app checks them when it starts, with those of its services, its
   * plugins and Brick's options, and names every one that is missing or wrong.
   * Nothing receives the values: the code that needs one reads it with
   * `yield* resendKey`. What a handler of a service reads goes in the `config`
   * of the service.
   */
  config?: ConfigRecord;
  /**
   * What this process does: `"api"` serves HTTP and only records events,
   * `"worker"` runs the background work and serves no HTTP, `"all"` (the
   * default) does both. `BRICK_ROLE` overrides it, and `brick start --role`
   * sets that. See `Role`.
   */
  role?: Role;
  /**
   * The file storages whose local directory (`s3({ local })`) the app serves
   * signed links from, at `/_brick/files`. Only these are served. Provide each
   * one to the callbacks as a service from `layer`.
   */
  files?: readonly FileStorage[];
  /** The route prefix of actions (default `/api`). */
  prefix?: string;
  /** `title`, `version` and `description` go in the OpenAPI document. */
  title?: string;
  version?: string;
  description?: string;
  /** Serve the OpenAPI document, Scalar and Swagger UI (default true). */
  docs?: boolean;
  /** Where the OpenAPI document is served (default `/openapi.json`). */
  openApiPath?: string;
  /** Where the Scalar page is served (default `/docs`). */
  docsPath?: string;
  /** Where the Swagger UI page is served (default `/swagger`). */
  swaggerPath?: string;
  /**
   * `true` serves a Scalar page at `/reference`. Options serve one only with a
   * `path`; `documents` adds OpenAPI documents to the dashboard's APIs view.
   */
  reference?: boolean | ReferenceOptions;
  /**
   * Developer documentation for the `brick dev` dashboard (its Docs tab): a
   * folder of `.md`/`.mdx` pages. A string is the folder. It is kept in
   * `app.definition` for the dashboard to read.
   */
  documentation?: string | DocumentationOptions;
  /** Raw endpoints (plain routes, not actions), mounted at startup. `app.endpoint()` adds more later. */
  endpoints?: readonly EndpointDefinition[];
  /**
   * Serve the files of a folder, such as a built front end, on every path that
   * no route of the app or of Brick answers: `static: { dir: "./web/dist" }`.
   */
  static?: StaticOptions;
  /**
   * CORS for browser callers on other origins. `true` allows the app's own
   * origin; a string, list or predicate names the allowed origins, compared
   * exactly. `{ origin, credentials }` adds `credentials: true` for cookies.
   * Other origins get no `Access-Control-Allow-Origin`. Preflights are answered.
   */
  cors?: false | CorsOptions;
  /**
   * Runs on every response the app sends, last, after the CORS headers: its
   * own routes, `/_health`, docs, errors, preflights and what plugin middleware
   * answers. Change `headers` to add, replace or remove a header (security
   * headers, say). A failure in it is logged and the response goes out as it was.
   *
   * @example
   * onResponse: ({ headers }) => Effect.sync(() => headers.set("x-frame-options", "DENY"))
   */
  onResponse?: OnResponse;
  /**
   * Runs when a request ends in a 5xx Brick built from a defect or a failure.
   * To report failures, use `reportFailures`, which also sees those of
   * listeners, schedules, workflows, background loops and sockets. The response keeps its hidden message; succeed with a
   * `Response` to send that one instead (it keeps `x-trace-id` and
   * `x-request-id` unless it sets them). A failure in it is logged and the
   * response goes out as it was. A 5xx a handler returned itself has no error
   * and does not run it.
   *
   * @example
   * onError: () => Effect.succeed(new Response("Try again later", { status: 503 }))
   */
  onError?: OnError;
  /** Log `METHOD /path → status (Nms)` per request (default true). */
  requestLogging?: boolean | RequestLoggingOptions;
  /**
   * How this process delivers events and runs schedules. Events
   * are recorded in the same transaction as the writes that cause them once a
   * service's database holds an `outboxTable()`. An app whose services declare
   * listeners or schedules has events without this option, with the default settings.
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
   * How long `app.drain()` waits for open raw sockets to close, before it
   * closes them with 1001 (default 30 000). `stop()` and `shutdown()` drain
   * first. Brick `brick.v1` sockets are not drained: they close when the
   * server stops.
   */
  drainTimeoutMs?: number;
  /**
   * The key-value storage of the app, from `Brick.Storage`: where `rateLimit`
   * and webhook replay count, for the services that have no `storage` of their own.
   * The app closes it when it stops.
   */
  storage?: KeyValueStorage;
  /**
   * App-wide plugins from `Brick.Plugin`, in install order: their `app` part
   * adds start/stop lifecycle and middleware. Plugins installed with
   * `service.use()` or `resource.use()` run their `app` part too.
   */
  plugins?: readonly PluginInstance<any, any>[];
  /**
   * Record a span for each request, action, outbound `fetch` and SQL
   * statement. Default: on under `brick dev` and the Vite plugin, whose
   * dashboard reads them, off otherwise. `false` turns it off there too.
   */
  telemetry?: boolean | TelemetryOptions;
  /**
   * `false`: a request to an action makes no spans while nothing records them,
   * which costs it less CPU. With `telemetry`, or a `Tracer` in the app's
   * `layer` or its host, they are made as always. Without them,
   * `Effect.currentSpan` fails in a handler, a `Tracer` that a handler provides
   * hears nothing, and a logged error does not name the handlers it passed
   * through. Default `true`.
   */
  unrecordedSpans?: boolean;
  /**
   * Monitoring dashboard for `brick start`, on a port of its own and behind
   * `auth`. Setting it turns on `telemetry`. See `DashboardOptions`.
   */
  dashboard?: DashboardOptions;
}

export interface ListeningServer {
  readonly port: number | undefined;
  readonly url: URL;
}

/** What Bun passes to a server's `fetch` after the request. */
interface BunServer {
  requestIP(request: Request): { address: string } | null;
}

type Fetch = (
  input: Request | string | URL,
  init?: RequestInit | BunServer,
) => Promise<Response>;

/** What an app that needs nothing more can do by itself. One that does has no such method, and the compiler names what it needs. */
type Standalone<TNeeds, F> = [TNeeds] extends [never]
  ? F
  : {
      readonly "the app needs these services: provide them in its `layer`, or run it with Brick.layer(app)": TNeeds;
    };

/**
 * The app `Brick.App` returns: a fetch handler, a server, and a description of
 * what it serves. It is a value: nothing connects or starts until it runs, so
 * the CLI and an Effect app of yours can both take it. `TNeeds` is what it still
 * needs of that Effect app, which `Brick.layer(app)` requires.
 */
export interface App<ROut = any, TNeeds = never> {
  /** Only for the type. */
  readonly "~needs"?: TNeeds;
  /** A plain fetch handler: `Bun.serve({ fetch: app.fetch })`. */
  readonly fetch: Standalone<TNeeds, Fetch>;
  /** `fetch` under the name 0.16's app had. */
  readonly handle: Standalone<TNeeds, Fetch>;
  /** What this process does: the `role` option, or `BRICK_ROLE`. */
  readonly role: Role;
  /**
   * Serve over HTTP with `Bun.serve`. Requests wait for the app to start (its
   * layer, then its plugins), and then event delivery and schedules start
   * where the role allows them, as `serve` does; if that fails, the failure is
   * logged and the server stops.
   *
   * @throws In the `worker` role, which serves no HTTP: use `serve`.
   */
  readonly listen: Standalone<TNeeds, (port: number) => ListeningServer>;
  /**
   * Build the app's layer, so its `background` work starts, then start the
   * plugins in install order, once. A layer that fails, or a plugin that fails
   * (which stops those before it), rejects.
   */
  readonly start: Standalone<TNeeds, () => Promise<void>>;
  /**
   * Drain, then stop the server, then the plugins in reverse order, then
   * release the layer and the databases. `force` skips the drain and closes
   * every connection at once. Shared: later calls return the first one's
   * promise.
   */
  stop(force?: boolean): Promise<void>;
  /**
   * Stop accepting raw socket upgrades (503) and wait until the open ones close,
   * then close what is left with 1001. Other routes keep serving. Resolves at
   * once without raw sockets. Shared: later calls return the first one's
   * promise. `stop()` and `shutdown()` call it unless `force` is true.
   * `timeoutMs` defaults to `drainTimeoutMs`.
   */
  drain(timeoutMs?: number): Promise<void>;
  /** The raw socket routes of this app: connections open now and whether it is draining. */
  rawSockets(): RawSocketStats;
  /** Drive delivery by hand: `drain()`, `start()`, `stop()`. `undefined` without the `events` option, or listeners or schedules of a service. */
  readonly events: AppEvents | undefined;
  /**
   * Run `effect` in the app's runtime, with the services its layer, databases,
   * events and storage provide: for code that runs outside a request, such as
   * a callback a library calls. Inside it `emitEvent` finds the app's events,
   * and `runInTransaction` opens a transaction that `emitEvent` joins. Works as
   * soon as the app is built, as `fetch` does, and rejects after `stop()`.
   * The effect may need only what the app's layer provides (and what Brick
   * does): anything else is a type error.
   * @example
   * const queueEmail = (to: string) =>
   *   app.runPromise(emitEvent("email.queued", { to }));
   */
  runPromise<A, E>(
    effect: Effect.Effect<A, E, ROut | Infrastructure>,
  ): Promise<A>;
  /** `runPromise` for a fiber you control: interrupt it, or join it later. Throws after `stop()`. */
  runFork<A, E>(
    effect: Effect.Effect<A, E, ROut | Infrastructure>,
  ): Fiber.Fiber<A, E>;
  /** The server `listen` or `serve` opened, until the app stops. */
  readonly server: ListeningServer | undefined;
  /**
   * Start the app, then serve on `port` (not in the `worker` role, which
   * starts delivering events and running schedules instead): what `brick start`
   * calls.
   */
  readonly serve: Standalone<
    TNeeds,
    (options: { port: number }) => Promise<App>
  >;
  /** Stop for good: what the CLI calls at SIGINT and SIGTERM. `force` is passed to `stop()`. */
  shutdown(force?: boolean): Promise<void>;
  /** The OpenAPI document `/openapi.json` serves (also when `docs` is false). */
  openApiDocument(): Record<string, any>;
  /** The OpenAPI documents the dashboard's APIs view shows: the app's own, when `docs` is on, and `reference.documents`. */
  referenceDocuments(): Promise<ApiDocument[]>;
  /** Register a raw endpoint (a plain route, not an action). One that a built-in route, an action or an earlier endpoint already holds is listed but not served. */
  endpoint<
    R = never,
    G extends Yielded = never,
    const M extends readonly AnyMiddleware[] = readonly AnyMiddleware[],
  >(
    def: EndpointDefinition<any, R, G> & {
      middleware?: M;
    } & EndpointCheck<R | Effect.Services<G>, M, ROut, TNeeds>,
  ): void;
  /** Every endpoint registered, plugins' first, in declaration order. */
  listEndpoints(): EndpointDefinition[];
  /** The architecture `/_brick/services` serves: what the CLI's dashboard and `brick info` read. */
  architecture(): ArchitectureSchema;
  /** What the CLI generates the client contract from: each route and socket with the JSON Schemas of what travels. */
  clientContract(): ClientContractSource;
  /**
   * The runs of the app's `workflowEngine`, which the dashboard's Workflows
   * view reads. `undefined` when the app's layer has no engine. It builds the
   * app's layer if nothing has yet.
   */
  workflowRuns(): Promise<WorkflowRuns | undefined>;
  readonly definition: {
    readonly services: readonly AnyService[];
    readonly prefix: string;
    readonly routes: readonly RouteIR[];
    readonly documentation?: DocumentationOptions;
    /** The sockets the services declare, each at the path `listen` serves it on. */
    readonly sockets: readonly AppSocket[];
    readonly events?: EventsDefinition;
    readonly plugins: readonly InstalledPlugin[];
    /** Whether spans are recorded: `telemetry`, or a `dashboard`. */
    readonly telemetry: boolean;
    readonly dashboard: DashboardOptions | undefined;
  };
}

/** What Effect's own server keeps for a request while it is answered. */
interface RequestState {
  preResponseHandler: HttpEffect.PreResponseHandler | undefined;
  redactedUrlParamNames: readonly (string | RegExp)[];
  redactedHeaderNames: readonly (string | RegExp)[];
}
/** Where `HttpEffect.appendPreResponseHandler` leaves its handler. Effect does not export the key, so `direct-route.test.ts` checks that it is still this one. */
const RequestState = Context.Service<RequestState>(
  "effect/http/HttpEffect/CurrentRequestState",
);

/** An answer of text or of nothing, as almost every one is: sent as it is, or as Effect's response where its router sends it. */
interface Plain {
  readonly status: number;
  readonly headers: Record<string, string>;
  /** `undefined` for no body. */
  readonly text: string | undefined;
}
type Answer = Plain | HttpServerResponse.HttpServerResponse;

const plain = (text: string, type: string, status: number): Plain => ({
  status,
  headers: {
    "content-type": type,
    "content-length": String(Buffer.byteLength(text)),
  },
  text,
});
const isPlain = (answer: Answer): answer is Plain =>
  !HttpServerResponse.isHttpServerResponse(answer);

/** Whether a `Response` can be made with this status: not with the 0 of `Response.error()`, and with a 101 on Bun but not on Node. */
const canAnswer = (status: number) => {
  if (status >= 200 && status <= 599) return true;
  try {
    new Response(null, { status });
    return true;
  } catch {
    return false;
  }
};

/** The defect of a reply that `canAnswer` refuses. */
const unanswerable = (status: number) =>
  Cause.die(new Error(`Brick: no response can have the status ${status}`));

/** A `Response` the action returns is answered as it is, whatever `status` says. */
const success = (result: unknown, status = 200): Answer =>
  result instanceof Response
    ? HttpServerResponse.fromWeb(result)
    : result === undefined || status === 204 || status === 205
      ? { status, headers: {}, text: undefined }
      : typeof result === "string"
        ? plain(result, "text/plain", status)
        : plain(JSON.stringify(result) ?? "", "application/json", status);

const toHttp = (answer: Answer) =>
  !isPlain(answer)
    ? answer
    : answer.text === undefined
      ? HttpServerResponse.empty(answer)
      : HttpServerResponse.text(answer.text, {
          status: answer.status,
          headers: answer.headers,
        });

/**
 * How long a `streamBody` request may stay idle under `app.listen`. Bun's 10 s also counts while the handler reads
 * nothing, as `putStream` does when a slow S3 holds its parts. Not 0: a client that sends nothing must be cut.
 */
const STREAM_IDLE_SECONDS = 60;

const isBunServer = (value: unknown): value is BunServer =>
  typeof (value as BunServer | undefined)?.requestIP === "function";

/** The body of a plugin endpoint's request: JSON, else text, read up to `limit` bytes. Read from a copy, so the handler's `request` stays unread. */
const readBody = (web: Request, limit: number | undefined) =>
  web.method === "GET" || web.method === "HEAD"
    ? Effect.succeed(undefined)
    : Effect.gen(function* () {
        let text: string;
        if (limit === undefined)
          text = yield* Effect.promise(() => web.clone().text());
        else {
          const bytes = yield* Effect.promise(() =>
            readCapped(web.clone(), limit),
          );
          if (bytes === undefined) return yield* payloadTooLarge(limit);
          text = new TextDecoder().decode(bytes);
        }
        if (!text) return undefined;
        if (!web.headers.get("content-type")?.toLowerCase().includes("json"))
          return text;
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

/** `error`, or for a port that something else listens on, one that says what to do. */
const portTaken = (error: unknown, port: number | string): unknown =>
  (error as { code?: unknown } | undefined)?.code === "EADDRINUSE"
    ? Object.assign(
        new Error(
          `Brick: port ${port} is already in use. Stop what listens on it, or use another one: set PORT, or pass --port to the brick command.`,
          { cause: error },
        ),
        { code: "EADDRINUSE" },
      )
    : error;

/** The path parameters of a matched route, without the optional ones it did not have. */
const definedParams = (params: Readonly<Record<string, string | undefined>>) =>
  Object.fromEntries(
    Object.entries(params).filter(([, value]) => value !== undefined),
  ) as Record<string, string>;

/** The path parameters of the matched route, decoded. */
const pathParams = Effect.map(HttpRouter.params, definedParams);

const utf8 = new TextDecoder();
/**
 * What `request.text` gives, for less: the text of `web`, without a byte order
 * mark. A body is read once, so `request` keeps the bytes for a handler that
 * asks it for its body too.
 */
const bodyText = (web: Request, request: HttpServerRequest.HttpServerRequest) =>
  Effect.map(
    Effect.tryPromise({
      try: () => web.arrayBuffer(),
      catch: (cause) =>
        new HttpServerError.HttpServerError({
          reason: new HttpServerError.RequestParseError({ request, cause }),
        }),
    }),
    (bytes) => {
      Object.defineProperty(request, "arrayBuffer", {
        value: Effect.succeed(bytes),
      });
      return utf8.decode(bytes);
    },
  );
/** What a request brings beside its `Request`: what the router read from its URL, and its body as text. */
interface Matched {
  readonly params: Record<string, string>;
  readonly search: Readonly<Record<string, string | readonly string[]>>;
  readonly text: () => Effect.Effect<string, unknown>;
}

/**
 * The action's input and how it arrived: the query string, a multipart form, or
 * the JSON body, with the path parameters on top.
 */
const readInput = (
  route: RouteIR,
  action: AnyAction,
  web: Request,
  matched: Matched,
) => {
  const { bodyLimit } = route;
  // A body over what the action's files can fill is refused before it is read.
  if (bodyLimit !== undefined && declaresOver(web, bodyLimit))
    return Effect.fail(payloadTooLarge(bodyLimit));
  if (!action.config.input)
    return Effect.succeed({ input: undefined, wire: "json" as Wire });
  if (route.inputSource === "query")
    return Effect.succeed({
      input: { ...matched.search, ...matched.params },
      wire: "query" as Wire,
    });
  return readActionBody(route, action, web, matched);
};

const readActionBody = (
  { bodyLimit }: RouteIR,
  action: AnyAction,
  web: Request,
  { params, text: readText }: Matched,
) =>
  Effect.gen(function* () {
    // A body with no Content-Length is counted as it is read.
    const bounded =
      bodyLimit !== undefined && web.body
        ? yield* Effect.promise(() => readCapped(web, bodyLimit))
        : undefined;
    if (bodyLimit !== undefined && web.body && !bounded)
      return yield* payloadTooLarge(bodyLimit);
    const contentType = web.headers.get("content-type") ?? "";
    const type = contentType.toLowerCase();
    if (type.startsWith("multipart/form-data")) {
      const form = yield* Effect.tryPromise({
        try: () =>
          (bounded
            ? new Response(bounded, {
                headers: { "content-type": contentType },
              })
            : web
          ).formData(),
        catch: () =>
          invalid(action.name, "input", [
            { path: "", message: "Body is not valid multipart/form-data" },
          ]),
      });
      return {
        input: { ...formObject(form), ...params },
        wire: "form" as Wire,
      };
    }
    const text = bounded
      ? new TextDecoder().decode(bounded)
      : yield* readText();
    let body: unknown;
    // As 0.16 read it: JSON only when the content type says so and there is text, a form as its fields, a text type as the text itself, and any other type or no type as no body.
    if (type.includes("json"))
      try {
        body = text ? (JSON.parse(text) ?? undefined) : undefined;
      } catch {
        return yield* invalid(action.name, "input", [
          { path: "", message: "Body is not valid JSON" },
        ]);
      }
    else if (type.startsWith("application/x-www-form-urlencoded"))
      body = text ? formObject(new URLSearchParams(text)) : undefined;
    else body = type.startsWith("text/") ? text || undefined : undefined;
    const merged =
      Object.keys(params).length &&
      (body === undefined || Predicate.isObject(body))
        ? { ...body, ...params }
        : body === undefined && isObjectSchema(action.config.input)
          ? {}
          : body;
    return { input: merged, wire: "json" as Wire };
  });

/** The error an endpoint's handler failed with, as a 4xx, the way a thrown `{ status }` was in 0.16. */
const httpStatusError = (error: unknown): unknown =>
  !asFailure(error) &&
  error !== null &&
  typeof error === "object" &&
  "status" in error &&
  typeof error.status === "number" &&
  Number.isInteger(error.status) &&
  error.status >= 400 &&
  error.status < 500
    ? new BrickError({
        code: "HTTP_ERROR",
        message:
          "message" in error && typeof error.message === "string"
            ? error.message
            : "Endpoint error",
        status: error.status,
      })
    : error;

/** The JSON of `build`, kept until the registry (or the endpoints) change. */
function cachedJson(
  build: () => unknown,
  revision: () => readonly [unknown, number],
): () => string {
  let seen: readonly [unknown, number] | undefined;
  let json = "";
  return () => {
    const current = revision();
    if (!seen || seen[0] !== current[0] || seen[1] !== current[1]) {
      json = JSON.stringify(build());
      seen = current;
    }
    return json;
  };
}

/** What `layer()` gives the app it runs: the Effect app around it. */
export interface Host {
  /** The host's services, without the scope they were built in. */
  readonly context: Context.Context<never>;
  /** Where the host's layers are built, so the app finds the ones they share. */
  readonly memoMap: Layer.MemoMap | undefined;
  /** Sends more routes of the host's router to the app: those of an endpoint that `app.endpoint()` adds. */
  readonly mount: (routes: HostedApp["mounts"]) => void;
}

/** An app as `layer()` mounts it. */
export interface HostedApp {
  readonly app: App<never>;
  /** The routes the host's router must send to `answer`. Its other paths stay the host's. */
  readonly mounts: readonly {
    readonly method: HttpMethod.HttpMethod | "*";
    readonly path: HttpRouter.PathInput;
  }[];
  /** Answers the request of the current fiber, with that fiber's services. */
  readonly answer: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    never,
    HttpServerRequest.HttpServerRequest | Scope.Scope
  >;
  /** The app's services, over those of the current fiber. */
  readonly services: Effect.Effect<Context.Context<never>>;
}

/** What a platform adapter reads of an app: see `@brickkit/core/host`. */
export interface Hosting {
  readonly needs: AppNeeds;
  readonly sockets: SocketMount | undefined;
}

/** What an app uses that a platform has to give it. */
export interface AppNeeds {
  /** Every `Config` that the app was given. One that code reads and the app does not list is not here. */
  readonly configs: readonly AnyConfig[];
  /** Its databases without a URL. */
  readonly databases: readonly HostedDatabase<string, any>[];
  /** Its files without a driver. */
  readonly files: readonly Files<string, any>[];
  readonly listeners: readonly EventListener[];
  readonly schedules: readonly DeclaredSchedule[];
  /** Whether it has sockets, raw ones included. */
  readonly sockets: boolean;
  /** Whether a rate limit or a webhook keeps its keys in the app's `storage`, and the app has none. */
  readonly storage: boolean;
  /** The names of its databases that are SQLite in a file. */
  readonly sqliteFiles: readonly string[];
  /** Its other databases with their own connection, by name: SQLite in memory, or Postgres with a URL. */
  readonly ownConnections: readonly string[];
  /** Whether it has typed sockets and a `localBroker()`, the default, so an emit stays in its process. */
  readonly localBroker: boolean;
  /** Whether the rate limit or webhook of a request keeps its keys in a storage that processes do not share, such as `memory()`. */
  readonly memoryStorage: boolean;
  /** The same of a listener's rate limit, which only the process that delivers counts. */
  readonly memoryListeners: boolean;
  /** Whether `storage` is missing for listeners alone. */
  readonly listenerStorage: boolean;
  /** Whether such a storage holds no rate limit and no replay check, only the app's own values. */
  readonly memoryValues: boolean;
  /** Whether one of its storages is `redis()`. */
  readonly redisStorage: boolean;
  /** Whether its typed sockets use `redisBroker()`. */
  readonly redisBroker: boolean;
  /** Its file storages that write to a local directory. `name` is that of `Brick.Files`. */
  readonly localFiles: readonly {
    readonly name?: string;
    readonly dir: string;
  }[];
  /** Whether this process made a `background()` loop. It may be another app's. */
  readonly background: boolean;
  /** Whether this process made a workflow engine or a workflow. It may be another app's. */
  readonly workflows: boolean;
}

/** The host that `brick build` was told, set by its output. */
const BUILT_HOST = Symbol.for(
  "brickkit.core.built-host" satisfies typeof GLOBAL_SYMBOL.builtHost,
);

/** The `Hosting` of each app. Shared by name with another copy of the package. */
const HOSTING = Symbol.for("brickkit.core.app.hosting");

export function hostingOf(app: App<any, any>): Hosting {
  const hosting = (app as { [HOSTING]?: Hosting })[HOSTING];
  if (!hosting)
    throw new Error("Brick: this is not an app made with Brick.App().");
  return hosting;
}

/** What each app was made from, so `layer()` can run it in a host. Shared by name with another copy of the package. */
const DEFINED = Symbol.for("brickkit.core.app.defined");

/** The options of an app, with the endpoints it was given since. */
export function definedBy(app: App<any, any>): AppOptions {
  const options = (app as { [DEFINED]?: () => AppOptions })[DEFINED];
  if (!options)
    throw new Error(
      "Brick.layer takes an app made with Brick.App(): Brick.layer(Brick.App({ services: [orders] })).",
    );
  return options();
}

/** Services that Brick provides only when an option or a part asks for them, so `uses` may name one that is not there. */
const OWN_SERVICES: readonly string[] = [
  Events.key,
  AppStorage.key,
  Telemetry.key,
];

/**
 * Create the app: a value that serves every service's actions, plus
 * `/_health`, an OpenAPI document at `/openapi.json` and Scalar at `/docs`.
 * Routes, success bodies and error JSON are the ones 0.16 answered, so
 * `@brickkit/core/client` works against it.
 *
 * It opens no connection and starts no work: `brick dev`, `brick start`, `serve`
 * and `listen` run it, and so does `Brick.layer(app)` in an Effect app of yours.
 *
 * @throws When two services share a name, or two actions share a URL segment.
 * @example
 * export const app = Brick.App({ services: [pages], layer: Mailer.layer });
 */
export function App<
  const TActions extends readonly AnyAction[] = readonly AnyAction[],
  TLayer extends Layer.Layer<never, any, never> | undefined = undefined,
  const TServices extends readonly AnyService[] = readonly AnyService[],
  TEndpoint extends EndpointDefinition = EndpointDefinition,
>(
  options: AppOptions<TActions, TLayer, TServices> & {
    endpoints?: readonly TEndpoint[];
  } & AppCheck<TServices, TActions, TLayer> &
    EndpointsCheck<TEndpoint, TLayer> = {} as never,
): App<LayerOut<TLayer>, StillNeeded<TServices, TActions, TLayer>> {
  return createApp(options as AppOptions).app as never;
}

/**
 * The app's own layer, built before anything reads the app's config, as it may
 * provide the `ConfigProvider`. What reads a `Config` while it is built, such as
 * a workflow engine that opens its database, sees the provider around it and not
 * one beside it, so an answer from the wrong one stops the start.
 */
const ownLayer = (
  layer: Layer.Layer<never, any, never>,
  infrastructure: Layer.Layer<never, any, never>,
  configs: () => readonly AnyConfig[],
  beforeSchemaChange: Layer.Layer<never>,
): Layer.Layer<never, any, never> => {
  const reads: NonNullable<Context.Service.Shape<typeof EarlyReads>> = [];
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const provider = yield* ConfigProvider.ConfigProvider;
      const other = reads.filter((read) => read.provider !== provider);
      if (other.length)
        yield* Effect.fail(
          new Error(
            `Brick: ${[...new Set(other.flatMap(({ config }) => configNames(config)))].join(", ")} was read before the app's ConfigProvider was in place. A ConfigProvider in the app's \`layer\` has to be provided ${PROVIDE_AROUND}`,
          ),
        );
    }),
  ).pipe(
    Layer.provideMerge(layer),
    // Every problem at once, and not the first that a layer met.
    Layer.catchCause((cause) =>
      Layer.effectDiscard(
        Effect.flatMap(
          withOtherProblems(
            Cause.squash(cause),
            configs(),
            `. If a ConfigProvider in the app's \`layer\` has the value, provide it ${PROVIDE_AROUND}`,
          ),
          (problem) =>
            problem ? Effect.fail(problem) : Effect.failCause(cause),
        ),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        infrastructure,
        Layer.succeed(EarlyReads)(reads),
        beforeSchemaChange,
      ),
    ),
  );
};

/** The app behind `Brick.App()`. In a `host` it is the running one that `layer()` mounts; `test` leaves out what a test need not have. */
export function createApp(
  options: AppOptions,
  { host, test = false }: { host?: Host; test?: boolean } = {},
): HostedApp {
  const {
    prefix = DEFAULT_PREFIX,
    title = OPENAPI_DEFAULTS.title,
    version = OPENAPI_DEFAULTS.version,
    docs = true,
    openApiPath = OPENAPI_DEFAULTS.path,
    docsPath = "/docs",
    swaggerPath = "/swagger",
    requestLogging = true,
  } = options;
  rejectRemoved("Brick.App()", options, ["secrets"]);
  refuseIgnored("app", "Brick.App()", options);
  refuseIgnoredIn("pages", "Brick.App()", {
    static: options.static,
    reference: options.reference,
  });
  checkRecord("Brick.App()", options.config ?? {});
  const services: readonly AnyService[] =
    options.services ?? getGlobalRegistry().list();
  const foreign = services.filter(isForeignService);
  if (foreign.length)
    console.warn(
      `[Brick] Two copies of @brickkit/core are installed. This app runs ${brickVersion() || "one copy"}, and another copy made ${foreign.length === 1 ? "the service" : "the services"} ${foreign.map(({ name }) => `"${name}"`).join(", ")}. Storage, rate limits, webhooks and audit can fail between them. ${oneCopyHelp}`,
    );
  const role = resolveRole(options.role);
  const dashboard = normalizeDashboard(options.dashboard);
  // A dashboard shows what is traced, so having one, or a dev dashboard listening, means tracing.
  const telemetry =
    Boolean(options.telemetry ?? cliListeners()?.size) ||
    dashboard !== undefined;
  if (telemetry) {
    useFeature("telemetry");
    if (typeof BRICK_WITHOUT_TELEMETRY === "undefined") instrumentFetch();
  }
  const cors = options.cors ? corsHook(options.cors) : undefined;
  const documentation = normalizeDocumentation(options.documentation);
  for (const service of services) checkRecordAccess(service);
  const described = describeRoutes(services, prefix);
  if (options.plugins?.length) useFeature("plugins");
  const plugins: ReturnType<typeof setupAppPlugins> =
    typeof BRICK_WITHOUT_PLUGINS !== "undefined"
      ? { plugins: [], configs: [], lifecycles: [], middleware: [] }
      : setupAppPlugins(
          services.flatMap((service) => installedPlugins(service)),
          options.plugins ?? [],
        );
  const files = new Map<string, AnyFiles>();
  for (const service of services)
    for (const named of service.files) {
      const other = files.get(named.name);
      if (other && other !== named)
        throw new DuplicateNameError(
          `Brick: two files are named "${named.name}". Give each Brick.Files(name) its own, or share one between the services.`,
        );
      files.set(named.name, named);
    }
  const placed = [...files.values()].filter(({ driver }) => driver);
  if (options.files?.length) useFeature("files");
  if (options.sockets) useFeature("sockets");
  const localDirs =
    typeof BRICK_WITHOUT_FILES !== "undefined"
      ? new Set<string>()
      : localFileDirs([...(options.files ?? []), ...placed]);

  // Routes the app serves, by key; `true` marks a plugin's. Built-ins first, so nothing shadows them.
  const claimed = new Map<string, boolean>();
  const webhookRoutes = new Map<string, string>();
  const claim = (
    method: string,
    path: string,
    plugin = false,
    webhook?: string,
  ) => {
    const key = routeKey(method, path);
    if (
      isCatchAll(path) &&
      claimed.has(routeKey(method, path === "*" ? "/*" : "*"))
    )
      throw new DuplicateNameError(
        `Brick: '${method} *' and '${method} /*' are one route. Remove one of them.`,
      );
    if (!claimed.has(key)) {
      claimed.set(key, plugin);
      if (webhook) webhookRoutes.set(key, webhook);
      return true;
    }
    const other = webhook ?? webhookRoutes.get(key);
    if (other)
      throw new DuplicateNameError(
        `Brick: route '${method} ${path}' is claimed by webhook '${other}' and by another route; a webhook cannot share its route`,
      );
    if (plugin || claimed.get(key))
      throw new DuplicateNameError(
        `Brick: duplicate plugin route '${method} ${path}'`,
      );
    return false;
  };
  const builtIn = (path: string) => void claim("GET", path);
  builtIn("/_health");
  const reference = options.reference ?? false;
  const referenceOptions: ReferenceOptions =
    typeof reference === "object" ? reference : {};
  const referencePath =
    reference === true ? "/reference" : referenceOptions.path;
  if (docs || referencePath !== undefined) useFeature("openapi");
  if (referencePath !== undefined) builtIn(referencePath);
  if (docs)
    for (const path of [openApiPath, docsPath, swaggerPath]) builtIn(path);
  builtIn("/_brick/services");
  if (localDirs.size) builtIn(LOCAL_FILES_ROUTE);

  const serveFile = options.static && staticFiles(options.static, prefix);
  const endpointDefs: EndpointDefinition[] = [];
  /** The endpoints a route serves: a refused one is not described in OpenAPI. */
  const served = new Set<EndpointDefinition>();
  const pluginEndpoint = (endpoint: PluginEndpoint): EndpointDefinition => ({
    ...endpoint,
    handler: ({ params, query, body, headers, request, set, ...call }) =>
      endpoint.handler(
        { params, query, body, headers, request, set },
        { request, ...call },
      ),
  });
  // Endpoints beat actions to a route: they are claimed first.
  const mountEndpoint = (def: EndpointDefinition, plugin = false) => {
    refuseIgnored("endpoint", `Endpoint '${def.method} ${def.path}'`, def);
    checkEndpointMiddleware(def);
    checkBodyLimit(`Endpoint '${def.method} ${def.path}'`, def.maxBodyBytes);
    if (def.streamBody && def.maxBodyBytes !== undefined)
      throw new Error(
        `Endpoint '${def.method} ${def.path}' sets streamBody and maxBodyBytes, but Brick does not read the body it would cap. Remove maxBodyBytes and cap the stream in the handler, as putStream does with maxBytes.`,
      );
    endpointRateLimit(def, undefined);
    if (def.onRateLimited && !def.rateLimit)
      throw new Error(
        `Endpoint '${def.method} ${def.path}' sets onRateLimited but no rateLimit, so nothing would ever call it. Add rateLimit, or remove onRateLimited.`,
      );
    if (serveFile && def.method === "GET" && isCatchAll(def.path))
      throw new Error(
        `Brick: static and the endpoint 'GET ${def.path}' both answer every path. Remove one of them.`,
      );
    const mounted = claim(def.method, def.path, plugin);
    endpointDefs.push(def);
    if (mounted) served.add(def);
    return mounted;
  };
  for (const service of services)
    for (const endpoint of getPluginEndpoints(service, prefix))
      mountEndpoint(pluginEndpoint(endpoint), true);
  for (const def of options.endpoints ?? []) mountEndpoint(def);

  // A webhook at an absolutePath may not sit on, or under, a route Brick serves itself, whatever the method.
  const reserved = [
    "/_health",
    "/_brick",
    openApiPath,
    docsPath,
    swaggerPath,
    ...(referencePath === undefined ? [] : [referencePath]),
  ];
  for (const [index, route] of described.routes.entries()) {
    const own = reserved.find(
      (path) => route.path === path || route.path.startsWith(`${path}/`),
    );
    if (described.bindings[index]!.action.webhook?.absolutePath && own)
      throw new DuplicateNameError(
        `Brick: webhook '${route.service}.${route.action}' has absolutePath '${route.path}', which is Brick's own route '${own}' or under it. Choose another path.`,
      );
  }

  const routes: RouteIR[] = [];
  const bindings: typeof described.bindings = [];
  for (const [index, route] of described.routes.entries())
    if (
      claim(
        route.method,
        route.path,
        Boolean(route.plugin),
        route.kind === "webhook"
          ? `${route.service}.${route.action}`
          : undefined,
      )
    ) {
      routes.push(route);
      bindings.push(described.bindings[index]!);
    }

  let architecture: string | undefined;
  let architectureAt: readonly [unknown, number] | undefined;
  const architectureJson = () => {
    const registry = getGlobalRegistry();
    if (
      !architecture ||
      architectureAt?.[0] !== registry ||
      architectureAt[1] !== registry.revision
    ) {
      architecture = JSON.stringify(exportArchitecture(definition));
      architectureAt = [registry, registry.revision];
    }
    return architecture;
  };
  const openApiDocument = () => {
    useFeature("openapi");
    const spec =
      typeof BRICK_WITHOUT_OPENAPI !== "undefined"
        ? (undefined as never)
        : generateOpenApiSpec({
            title,
            version,
            description: options.description,
            prefix,
            services,
          });
    const paths: Record<string, any> = { ...spec.paths };
    const defs = [...served];
    for (const [path, operations] of Object.entries(endpointPaths(defs)))
      paths[path] = { ...paths[path], ...operations };
    return {
      ...spec,
      paths,
      ...(defs.some(isGuarded) && {
        components: { ...spec.components, securitySchemes },
      }),
    };
  };
  const specJson = cachedJson(openApiDocument, () => {
    const registry = getGlobalRegistry();
    return [registry, registry.revision + endpointDefs.length];
  });

  // The app's databases: its services', and those the endpoints given at startup name.
  const handles = new Map<string, AnyDatabaseHandle>();
  for (const { database } of [...services, ...(options.endpoints ?? [])]) {
    if (!database) continue;
    const other = handles.get(database.name);
    if (other && other !== database)
      throw new DuplicateNameError(
        `Brick: two databases are named "${database.name}". The name is the folder of a database's migrations, so give each Brick.Database(name, { ... }) its own, or share one between the services.`,
      );
    handles.set(database.name, database);
  }
  const databases = new Set(
    [...handles.values()].map((database) => database.layer),
  );
  const hosted = [...handles.values()].filter(
    (database) => "Client" in database,
  ) as HostedDatabase<string, any>[];
  const storages = new Set([
    ...(options.storage ? [options.storage] : []),
    ...services.flatMap((service) =>
      service.storage ? [service.storage] : [],
    ),
  ]);
  const backgroundScope = Scope.makeUnsafe();
  const end = { over: false };
  const broker = options.sockets?.broker ?? localBroker();
  // A logger the app's own layer provides replaces this one.
  const loggerLayer = Logger.layer([brickLogger]);
  // These open after the app's layer: a host or that layer provides the client of the one, and the `ConfigProvider` of the other.
  const waiting = [...handles.values()].filter(
    (database) => "Client" in database || configsOf(database).length > 0,
  );
  /** Every `Config` the app was given, for the check at start. */
  const configs = (): AnyConfig[] => [
    ...services.flatMap((service) => [
      ...Object.values(service.config),
      ...service.listActions().flatMap(configsOf),
    ]),
    ...Object.values(options.config ?? {}),
    ...plugins.configs,
    ...[
      ...handles.values(),
      ...storages,
      ...(options.files ?? []),
      ...placed,
      broker,
    ].flatMap(configsOf),
  ];
  const infrastructure: Layer.Layer<never, any, never>[] = [
    Layer.succeed(ProcessRole)(role),
    Layer.succeed(AppEnd)(end),
    Layer.succeed(BackgroundScope)(backgroundScope),
    Layer.succeed(AppBroker)(broker),
    ...[...databases].filter(
      (layer) => !waiting.some((database) => database.layer === layer),
    ),
    ...[...storages].map((storage) => storage.layer),
    ...(options.storage ? [Layer.succeed(AppStorage)(options.storage)] : []),
    ...placed.map(({ Driver, driver }) => Layer.succeed(Driver)(driver!)),
    ...(typeof BRICK_WITHOUT_TELEMETRY === "undefined" && telemetry
      ? [
          telemetryLayerOf(
            typeof options.telemetry === "object"
              ? options.telemetry.otlp
              : undefined,
          ),
        ]
      : []),
  ];
  // A host's logs go where the host sends them.
  const logs = host ? Layer.empty : loggerLayer;
  const infrastructureLayer = Layer.mergeAll(logs, ...infrastructure);
  const tools = toolsOfLayer(host?.context as Context.Context<never>);
  let checking = false;
  const readers: ConfigReaders = new WeakMap();
  const appConfig = AppConfig.layer(readers);
  const checkAtStart = Effect.suspend(() =>
    checking ? checkConfigs(configs()) : Effect.void,
  );
  // The app's layer is built with the logger, tracer, role and databases in reach, so a `background` layer in it logs and traces like a request does. Merged between the logger and the rest: it may replace the logger, and never the services Brick provides.
  const provided: Layer.Layer<never, any, never> = options.layer
    ? Layer.mergeAll(
        logs,
        ownLayer(
          options.layer,
          Layer.mergeAll(infrastructureLayer, tools.layer),
          configs,
          Layer.effect(BeforeSchemaChange)(
            schemaChangeCheck(() => (checking ? configs() : []), readers),
          ),
        ),
        ...infrastructure,
      )
    : // No layer can bring a `ConfigProvider`, so the check comes before a database opens.
      infrastructureLayer.pipe(
        Layer.provideMerge(
          Layer.effectDiscard(checkAtStart).pipe(Layer.provideMerge(appConfig)),
        ),
      );
  /** What the services say they need, and `context` does not have. */
  const missingFrom = (context: Context.Context<never>): string[] => {
    const has = (key: Context.Key<any, any>) =>
      Option.isSome(Context.getOption(context, key as never));
    const users = new Map<string, string[]>();
    for (const service of services)
      for (const key of service.uses)
        if (!OWN_SERVICES.includes(key.key) && !has(key))
          users.set(key.key, [...(users.get(key.key) ?? []), service.name]);
    return [
      ...[...users].map(
        ([key, names]) => `${key} (in the \`uses\` of ${names.join(", ")})`,
      ),
      ...hosted
        .filter((database) => !has(database.Client))
        .map(({ name }) => `the Postgres client of the database "${name}"`),
      ...[...files.values()]
        .filter(({ driver, Driver }) => !driver && !has(Driver))
        .map(({ name }) => `the driver of the files "${name}"`),
    ];
  };
  const refuseMissing = (missing: readonly string[]) => {
    if (missing.length)
      throw new Error(
        `Brick: the app cannot run, as nothing provides ${missing.join(", ")}. ${
          host
            ? "Provide it to Brick.layer(app) with Layer.provide."
            : "Give Brick.App a `layer` that does, or run the app with Brick.layer(app) in an Effect app that does."
        }`,
      );
  };
  // Without a layer or a host, what is missing now stays missing: say so before the first request, not with a 500 on it.
  const missing =
    host || options.layer || test ? [] : missingFrom(Context.empty());
  const checked = Layer.effectDiscard(
    Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      if (!test)
        yield* Effect.try({
          try: () => refuseMissing(missingFrom(context)),
          catch: (error) => error,
        });
      yield* checkAtStart;
      yield* Effect.catch(settleBroker(broker), (problem) =>
        Effect.sync(() =>
          console.warn(
            `[Brick] The Redis socket broker cannot connect, so events stay in this process: ${problem.message}`,
          ),
        ),
      );
    }),
  ).pipe(Layer.provideMerge(appConfig), Layer.provideMerge(provided));
  const base: Layer.Layer<never, any, never> = Layer.mergeAll(
    Layer.empty,
    ...waiting.map((database) => database.layer),
  ).pipe(Layer.provideMerge(checked));
  if (options.events)
    rejectRemoved("Brick.App({ events })", options.events, [
      "listeners",
      "schedules",
    ]);
  const listeners = services.flatMap((service) => service.listListeners());
  const parts = partsOf(services);
  const schedules = parts.flatMap((part) => part.schedules ?? []);
  const eventsOptions =
    options.events || listeners.length || parts.length
      ? { ...options.events, listeners, parts }
      : undefined;
  const events =
    eventsOptions && createEvents(eventsOptions, services, telemetry, role);
  if (!events && role === "api")
    for (const service of services) {
      const ref = Object.values(service.events).find((event) => event.plugin);
      if (ref)
        throw new Error(
          `${ref.plugin} emits events on service "${service.name}", but ${API_WITHOUT_LISTENERS}.`,
        );
    }
  // With an outbox and nothing to deliver, `emitEvent` still checks the event, and records nothing as no listener wants it.
  // Internal: `app.events` stays undefined, and nothing polls a table that may not exist yet.
  // Not with the role `api`: there `emitEvent` fails, see API_WITHOUT_LISTENERS.
  const eventsLayer =
    events?.layer ??
    (role !== "api" &&
    services.some((service) =>
      Object.values(service.database?.tables ?? {}).some(isOutboxTable),
    )
      ? createEvents({ dispatch: false, checksOnly: true }, services).layer
      : undefined);
  const definition = Object.freeze({
    services: Object.freeze([...services]),
    prefix,
    routes: Object.freeze(routes),
    ...(documentation ? { documentation } : {}),
    sockets: Object.freeze(
      services.flatMap((service) =>
        service.listSockets().map((socket) => ({
          ...socket.schema,
          service: service.name,
          path: socketPath(prefix, service.name, socket),
        })),
      ),
    ),
    ...(events ? { events: events.describe() } : {}),
    plugins: Object.freeze(plugins.plugins),
    telemetry,
    dashboard,
  });
  const appLayer: Layer.Layer<never, any, never> = eventsLayer
    ? eventsLayer.pipe(Layer.provideMerge(base))
    : base;
  // What the app itself provides, which the services of a host never replace.
  let own: Context.Context<never> = Context.empty();
  const finished = Layer.tap(appLayer, (built) =>
    Effect.sync(() => {
      if (host) own = built;
      tools.built(host ? Context.merge(host.context, built) : built);
    }),
  );
  const runtime = ManagedRuntime.make(
    host
      ? Layer.provideMerge(finished, Layer.succeedContext(host.context))
      : finished,
    host?.memoMap && { memoMap: host.memoMap },
  );
  /** What a callback runs with: the app's services, and in a host those of the current fiber over the ones the host was built with. */
  const callServices: Effect.Effect<Context.Context<never>, any> = host
    ? Effect.suspend(() => runtime.contextEffect).pipe(
        Effect.flatMap((built) =>
          Effect.contextWith((fiber: Context.Context<never>) =>
            Effect.succeed(Context.mergeAll(built, fiber, own)),
          ),
        ),
      )
    : Effect.suspend(() => runtime.contextEffect);
  const inApp = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(callServices, (services) =>
      Effect.provideContext(effect as Effect.Effect<A, E>, services),
    );
  /** The services an action runs with: without spans when the app says so and nothing records them. */
  const actionServices = <R>(services: Context.Context<R>) =>
    options.unrecordedSpans === false &&
    !telemetry &&
    !services.mapUnsafe.has(Tracer.Tracer.key)
      ? services.pipe(
          Context.add(References.TracerEnabled, false),
          Context.add(SkipSpans, true),
        )
      : services;
  const appEvents = events?.bind(runtime);

  /** The app's services once it has them, for what happens outside its fibers. */
  const servicesNow = () =>
    runtime.cachedContext as Context.Context<never> | undefined;
  const tellNow: TellFailure = (message, cause, where) =>
    tellWith(servicesNow(), message, cause, where);
  /** The error for which a request's answer was lost, once it is told of. */
  const lost = new WeakMap<Request, unknown>();
  const unsent = (
    web: Request,
    cause: Cause.Cause<unknown>,
    where: FailurePlace,
  ) => {
    const error = Cause.squash(cause);
    // `exchange` tells of it first, and what it throws comes by here again.
    if (lost.has(web) && lost.get(web) === error) return;
    lost.set(web, error);
    tellNow("[Brick] A response could not be sent", cause, where);
  };
  const placeOf = (index: number): FailurePlace => {
    const { action } = bindings[index]!;
    return {
      place: action.deliver ? "webhook" : "action",
      service: action.serviceName,
      name: action.name,
    };
  };
  const log = loggerOf(requestLogging);
  // The error behind each 5xx answer, for `onError`.
  const failures = new WeakMap<Request, unknown>();
  const noteFailure = (
    request: Request,
    cause: Cause.Cause<unknown>,
    envelope: { status: number },
  ) => {
    if (envelope.status < 500) return;
    const error = Cause.squash(cause);
    if (isQuiet(error)) return;
    // A failure keeps the error it stands for as `cause`.
    const source = asFailure(error) && causeOf(error);
    failures.set(request, source === undefined ? error : source);
  };

  /** What `respond` answers, as `toAnswer` makes it, or the error JSON of its failure, with the trace ids echoed. */
  const exchange = <A, R>(
    web: Request,
    respond: (
      ids: ReturnType<typeof requestIds>,
      web: Request,
    ) => Effect.Effect<A, unknown, R>,
    toAnswer: (result: A) => Answer,
    where: () => FailurePlace,
    span?: Tracer.Span,
  ): Effect.Effect<Answer, never, R> => {
    const ids = requestIds(web.headers, span?.traceId);
    const answered = (
      answer: Answer,
      failure?: ReturnType<typeof toErrorResponse>,
    ): Answer => {
      // Effect's router never answers a request whose response it cannot make.
      if (!canAnswer(answer.status)) return failed(unanswerable(answer.status));
      const echoed = {
        "x-trace-id": ids.traceId,
        "x-request-id": ids.requestId,
        ...(span && { traceparent: traceparentOf(span) }),
      };
      if (span) recordResponse(span, answer, ids.traceId, failure);
      if (!isPlain(answer))
        return HttpServerResponse.setHeaders(answer, echoed);
      Object.assign(answer.headers, echoed);
      return answer;
    };
    const failed = (cause: Cause.Cause<unknown>): Answer => {
      const envelope = toErrorResponse(cause, {
        logger: failureLog({ ...where(), ...ids }, servicesNow),
        requestId: ids.requestId,
      });
      noteFailure(web, cause, envelope);
      const { status, details } = envelope;
      const retry = (details as { retryAfterSeconds?: unknown })
        ?.retryAfterSeconds;
      let json: string;
      try {
        json = JSON.stringify(envelope);
      } catch (error) {
        // Details that JSON cannot hold, such as a BigInt.
        unsent(web, Cause.die(error), { ...where(), ...ids });
        throw error;
      }
      const answer = plain(json, "application/json", status);
      if ((status === 429 || status === 503) && Number.isFinite(retry))
        answer.headers["retry-after"] = String(
          Math.max(1, Math.ceil(retry as number)),
        );
      return answered(answer, envelope);
    };
    let run: Effect.Effect<A, unknown, R>;
    try {
      run = respond(ids, web);
    } catch (error) {
      run = Effect.die(error);
    }
    return Effect.matchCause(run, {
      onSuccess: (result) => {
        try {
          return answered(toAnswer(result));
        } catch (error) {
          // A result that cannot be sent, such as a BigInt without an output schema.
          return failed(Cause.die(error));
        }
      },
      onFailure: (cause) => failed(markedInRequest(cause)),
    });
  };
  const logRequest = (web: Request, status: number, started: number) =>
    log?.(
      `${web.method} ${new URL(web.url).pathname} → ${status} (${Date.now() - started}ms)`,
    );

  /**
   * The route's response, with the trace ids echoed and the request logged.
   * With `trace`, and `telemetry` on, the request is a span.
   */
  const serve = <A>(
    respond: (
      ids: ReturnType<typeof requestIds>,
      web: Request,
    ) => Effect.Effect<
      A,
      unknown,
      | HttpServerRequest.HttpServerRequest
      | HttpServerRequest.ParsedSearchParams
      | HttpRouter.RouteContext
    >,
    toAnswer: (result: A) => Answer,
    where: () => FailurePlace = () => ({ place: "endpoint" }),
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
      const response =
        typeof BRICK_WITHOUT_TELEMETRY === "undefined" && trace && telemetry
          ? yield* inApp(
              traceRequest(web, trace.method, trace.path, (span) =>
                exchange(web, respond, toAnswer, where, span),
              ),
            )
          : yield* exchange(web, respond, toAnswer, where);
      try {
        logRequest(web, response.status, started);
        return toHttp(response);
      } catch (error) {
        unsent(web, Cause.die(error), {
          ...where(),
          requestId: response.headers["x-request-id"],
          traceId: response.headers["x-trace-id"],
        });
        throw error;
      }
    });

  /** Runs an action for a request. What it needs of the app is for the caller to provide. */
  const callAction = (
    index: number,
    { traceId, requestId }: ReturnType<typeof requestIds>,
    web: Request,
    matched: Matched,
  ) => {
    const route = routes[index]!;
    const { action } = bindings[index]!;
    const call = { request: web, traceId, requestId };
    return action.deliver
      ? action.deliver(web, call, matched.params)
      : Effect.flatMapEager(
          readInput(route, action, web, matched),
          ({ input, wire }) => action.execute({ input, wire, ctx: call }),
        );
  };
  const answerOf = (index: number) => {
    const { status } = bindings[index]!.action.config;
    return (result: unknown) => success(result, status);
  };
  const actionRoutes = routes.map((route, index) =>
    HttpRouter.route(
      route.method,
      route.path as `/${string}`,
      serve(
        (ids, web) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            return yield* inApp(
              Effect.updateContext(
                callAction(index, ids, web, {
                  params: yield* pathParams,
                  search: yield* HttpServerRequest.ParsedSearchParams,
                  text: () => request.text,
                }),
                actionServices,
              ),
            );
          }),
        answerOf(index),
        () => placeOf(index),
        { method: route.method, path: route.path },
      ),
    ),
  );

  const brokenLimitHooks = new Set<EndpointDefinition>();
  /** What `onRateLimited` answers, or `undefined`, after one log line per endpoint, when it does not return a `Response` at once: the request then gets the 429 error. */
  const answerLimited = (
    def: EndpointDefinition,
    context: Parameters<NonNullable<EndpointDefinition["onRateLimited"]>>[0],
  ): Response | undefined => {
    let result: unknown;
    let problem: unknown;
    try {
      result = def.onRateLimited!(context);
    } catch (error) {
      problem = error;
    }
    if (result instanceof Response) return result;
    // A promise that rejects later must not become an unhandled rejection.
    if (typeof (result as { then?: unknown } | null)?.then === "function")
      Promise.resolve(result).catch(() => {});
    if (!brokenLimitHooks.has(def)) {
      brokenLimitHooks.add(def);
      failureLog({ place: "endpoint" }, servicesNow).error(
        `Endpoint '${def.method} ${def.path}': onRateLimited must return a Response at once, not a promise or anything else, and must not throw; answering the 429 error instead. This is logged once.`,
        { requestId: context.requestId },
        problem ??
          `it returned ${result === undefined ? "undefined" : typeof result}`,
      );
    }
    return undefined;
  };

  const storageOfEndpoint = (def: EndpointDefinition) =>
    (typeof def.service === "string"
      ? services.find((item) => item.name === def.service)
      : def.service
    )?.storage;
  const endpointRoute = (def: EndpointDefinition) => {
    // A generator handler runs as `Effect.fn("endpoint <METHOD> <path>")`.
    const run = handler(`endpoint ${def.method} ${def.path}`, def.handler);
    const database =
      def.database ?? resolveEndpointDatabase(def.service, services);
    const limit = endpointRateLimit(def, storageOfEndpoint(def));
    const { middleware = [] } = def;
    return HttpRouter.route(
      def.method,
      def.path as `/${string}`,
      serve(
        ({ traceId, requestId }, web) =>
          Effect.gen(function* () {
            const set: EndpointContext["set"] = { headers: {} };
            const params = yield* pathParams;
            const query = Object.fromEntries(new URL(web.url).searchParams);
            if (limit) {
              const retryAfterSeconds = yield* limit({
                input: { params, query },
                ctx: { request: web },
              }).pipe(inApp);
              if (retryAfterSeconds !== undefined) {
                const custom =
                  def.onRateLimited &&
                  answerLimited(def, {
                    params,
                    query,
                    request: web,
                    retryAfterSeconds,
                    traceId,
                    requestId,
                  });
                if (custom) return HttpServerResponse.fromWeb(custom);
                return yield* new RateLimited({
                  message: `Too many requests to '${def.method} ${def.path}'; retry in ${retryAfterSeconds} s`,
                  details: { retryAfterSeconds },
                });
              }
            }
            // Before the body, so a caller it refuses sends none.
            const provided = middleware.length
              ? yield* inCall(
                  baseContext({ request: web, traceId, requestId }),
                  resolveAll(
                    `endpoint ${def.method} ${def.path}`,
                    middleware,
                    web,
                    true,
                  ),
                ).pipe(inApp)
              : Context.empty();
            // Only for a caller that got this far: the others keep Bun's 10 s.
            if (def.streamBody) server?.timeout(web, STREAM_IDLE_SECONDS);
            const body = def.streamBody
              ? undefined
              : yield* readBody(web, def.maxBodyBytes);
            const result = yield* Effect.gen(function* () {
              const db = database && (yield* database.Database);
              return yield* run({
                params,
                query,
                body,
                headers: Object.fromEntries(web.headers),
                request: web,
                set,
                db,
                traceId,
                requestId,
              });
            }).pipe(
              // A thrown `{ status }` is a defect here.
              Effect.catchCause((cause) => {
                const thrown = Cause.findDefect(cause);
                const failure = Result.isSuccess(thrown)
                  ? httpStatusError(thrown.success)
                  : thrown;
                return failure instanceof BrickError
                  ? Effect.fail(failure)
                  : Effect.failCause(cause);
              }),
              Effect.mapError(httpStatusError),
              Effect.provideContext(provided),
              inApp,
            );
            return HttpServerResponse.fromWeb(answer(result, set));
          }),
        identity,
        () => ({ place: "endpoint", name: `${def.method} ${def.path}` }),
        { method: def.method, path: def.path },
      ),
    );
  };
  const endpointRoutes = [...served].map(endpointRoute);

  const dashboardTools = new Map<string, { tool: AnyTool; service: string }>();
  for (const service of services)
    for (const tool of service.listTools()) {
      if (tool.config.dashboard !== true) continue;
      if ((DASHBOARD_MCP_TOOLS as readonly string[]).includes(tool.name))
        throw new DuplicateNameError(
          `Brick: the tool '${tool.name}' is marked dashboard: true, but the dashboard's MCP endpoint has a tool of that name. Rename yours.`,
        );
      const other = dashboardTools.get(tool.name);
      if (other)
        throw new DuplicateNameError(
          `Brick: the services '${other.service}' and '${service.name}' both have a tool '${tool.name}' marked dashboard: true. The dashboard's MCP endpoint needs one name per tool, so rename one of them.`,
        );
      dashboardTools.set(tool.name, { tool, service: service.name });
    }
  const mcpKey = routeKey("POST", DASHBOARD_MCP_ROUTE);
  const mcpRouteTaken = () =>
    new DuplicateNameError(
      `Brick: 'POST ${DASHBOARD_MCP_ROUTE}' is the dashboard's MCP endpoint`,
    );
  if (claimed.has(mcpKey)) throw mcpRouteTaken();
  const toolRegistry = createMcpRegistry({
    tools: [...dashboardTools.values()].map(({ tool }) => tool),
  });
  const readsOnly = (tool: McpToolDefinition) =>
    tool.annotations.readOnlyHint === true;
  // A tool that can change data is for a signed-in user: a token only reads.
  const forCaller = (write: boolean): McpRegistry => ({
    listTools: () =>
      toolRegistry.listTools().filter((tool) => write || readsOnly(tool)),
    callTool(name, args, ctx) {
      const tool = toolRegistry.listTools().find((item) => item.name === name);
      return tool && !write && !readsOnly(tool)
        ? Effect.fail(
            new Forbidden({
              message: `${name} can change data, so only a signed-in user may call it: dashboard.auth.authorize must return { user }. A token, or authorize returning true, can only read.`,
            }),
          )
        : toolRegistry.callTool(name, args, ctx);
    },
  });
  const mcpHandlers = [false, true].map((write) =>
    createMcpHandler({
      registry: forCaller(write),
      serverInfo: { name: title, version },
    }),
  );
  const get = (
    path: `/${string}`,
    response: () => HttpServerResponse.HttpServerResponse,
  ) =>
    HttpRouter.route(
      "GET",
      path,
      serve(() => Effect.sync(response), identity),
    );
  const page = (path: string, html: string) =>
    get(path as `/${string}`, () =>
      HttpServerResponse.text(html, {
        contentType: "text/html; charset=utf-8",
      }),
    );
  const builtIns = [
    get("/_health", () =>
      HttpServerResponse.jsonUnsafe({
        status: "ok",
        uptime: process.uptime(),
        timestamp: Date.now(),
      }),
    ),
    ...(typeof BRICK_WITHOUT_OPENAPI === "undefined" &&
    referencePath !== undefined
      ? [
          page(
            referencePath,
            scalarDocsHTML(
              referenceOptions.specUrl ?? openApiPath,
              referenceOptions.title ?? title,
            ),
          ),
        ]
      : []),
    ...(typeof BRICK_WITHOUT_OPENAPI === "undefined" && docs
      ? [
          get(openApiPath as `/${string}`, () =>
            HttpServerResponse.text(specJson(), {
              contentType: "application/json;charset=utf-8",
            }),
          ),
          page(docsPath, scalarDocsHTML(openApiPath, title)),
          page(swaggerPath, swaggerDocsHTML(openApiPath, title)),
        ]
      : []),
    get("/_brick/services", () =>
      HttpServerResponse.text(architectureJson(), {
        contentType: "application/json;charset=utf-8",
      }),
    ),
    HttpRouter.route(
      "POST",
      DASHBOARD_MCP_ROUTE,
      serve(
        (_, web) =>
          Effect.gen(function* () {
            const caller = dashboardMcpCaller(web);
            if (!caller)
              return HttpServerResponse.text("Unauthorized", { status: 401 });
            const response = yield* mcpHandlers[caller.write ? 1 : 0]!(web, {
              dashboard: caller.user ? { user: caller.user } : {},
            }).pipe(inApp);
            return HttpServerResponse.fromWeb(response);
          }),
        identity,
      ),
    ),
    ...(typeof BRICK_WITHOUT_FILES === "undefined" && localDirs.size
      ? [
          HttpRouter.route(
            "GET",
            LOCAL_FILES_ROUTE,
            serve(
              (_, web) =>
                Effect.gen(function* () {
                  // The app's own clock, which a test replaces with a `TestClock`.
                  const now = yield* inApp(Clock.currentTimeMillis);
                  return HttpServerResponse.fromWeb(
                    yield* Effect.promise(() =>
                      localFilesRoute(localDirs)(web, now),
                    ),
                  );
                }),
              identity,
            ),
          ),
        ]
      : []),
  ];
  // 0.16's Elysia answered an unmatched route with its own problem+json and no Brick headers.
  const notFound = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    log?.(
      `${request.method} ${new URL(request.url, "http://x").pathname} → 404 (0ms)`,
    );
    return HttpServerResponse.text(
      JSON.stringify({
        type: "not-found",
        code: "not-found",
        status: 404,
        title: "Not Found",
      }),
      { status: 404, contentType: "application/problem+json" },
    );
  });
  const staticRoutes = serveFile
    ? (["GET", "HEAD"] as const).map((method) =>
        HttpRouter.route(
          method,
          "/*",
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const web = yield* HttpServerRequest.toWeb(request);
            // A path of the app has no answer to HEAD, with or without files.
            const found =
              method === "HEAD" && matcher().find("GET", request.url)
                ? Exit.succeed(undefined)
                : yield* Effect.exit(
                    Effect.promise(() => serveFile(web, request.url)),
                  );
            return yield* Exit.isSuccess(found) && !found.value
              ? notFound
              : serve(
                  () => found as Exit.Exit<Response>,
                  (file) => HttpServerResponse.fromWeb(file),
                );
          }),
        ),
      )
    : [];

  // Endpoints added after startup need the router built again; the old one is kept until `stop`, for requests in flight.
  const lateRoutes: ReturnType<typeof endpointRoute>[] = [];
  const ownRoutes = () => [
    ...builtIns,
    ...actionRoutes,
    ...endpointRoutes,
    ...lateRoutes,
    ...staticRoutes,
  ];
  /**
   * What answers a path that no route has: the app's own route on every path,
   * for its method, or Brick's 404. The router has only this one route for it,
   * so a route on every path cannot change which of the others a request gets.
   */
  const unmatched = (
    last: ReadonlyMap<string, ReturnType<typeof ownRoutes>[number]>,
  ) =>
    HttpRouter.route(
      "*",
      "*",
      last.size
        ? Effect.gen(function* () {
            const { method } = yield* HttpServerRequest.HttpServerRequest;
            const params = yield* HttpRouter.params;
            const path = params["*"]!.replace(/^\/+/, "");
            const route = last.get(method);
            return yield* route && !/^_brick(\/|$)/i.test(path)
              ? Effect.provideService(route.handler, HttpRouter.RouteContext, {
                  route,
                  params: { "*": path },
                })
              : notFound;
          })
        : notFound,
    );
  const allRoutes = () => {
    const own = ownRoutes();
    return [
      ...own.filter(({ path }) => !isCatchAll(path)),
      unmatched(
        new Map(
          own
            .filter(({ path }) => isCatchAll(path))
            .map((route) => [route.method, route]),
        ),
      ),
    ];
  };
  const buildWeb = () =>
    HttpRouter.toWebHandler(HttpRouter.addAll(allRoutes()), {
      disableLogger: true,
    });
  let web = buildWeb();
  const retired: (typeof web)[] = [];
  let stale = false;
  const router = () => {
    if (stale) {
      retired.push(web);
      web = buildWeb();
      stale = false;
    }
    return web;
  };
  /** What Effect's own server answers when a request ends without an answer: 499 when the client left. */
  const unanswered = (cause: Cause.Cause<unknown>) =>
    Effect.runSync(HttpServerError.causeResponse(cause))[0];
  let matching: FindMyWay.Router<number> | undefined;
  /** Which of `allRoutes` a request is for: the index of an action's route, or -1 for one that `router` serves. Effect's own matcher, so both read a path alike. */
  const matcher = () => {
    if (matching) return matching;
    const made = FindMyWay.make<number>();
    const others = [...builtIns, ...endpointRoutes, ...lateRoutes];
    for (const [index, { method, path }] of routes.entries())
      made.on(method, path as `/${string}`, index);
    for (const { method, path } of others)
      if (method === "*") made.all(path as `/${string}`, -1);
      else made.on(method, path as `/${string}`, -1);
    // The router serves the bare prefix of a wildcard too. Whether that is this wildcard, another or neither, it decides.
    const methods = new Set(routes.map(({ method }) => method));
    for (const { method, path } of [...routes, ...others]) {
      if (!path.endsWith("/*")) continue;
      const bare = (path.slice(0, -2) || "/") as `/${string}`;
      for (const one of method === "*" ? methods : [method])
        try {
          made.on(one, bare, -1);
        } catch {
          // It has a route of its own.
        }
    }
    matching = made;
    return matching;
  };
  /**
   * Answers a request for an action in one fiber that has the app's services,
   * with plain code around it: the router, its request scope and its runtime
   * entry cost more than a small action does. `undefined` for anything else,
   * and until the app's layer is built: `router` answers those.
   */
  const direct = (web: Request): Response | Promise<Response> | undefined => {
    const services = runtime.cachedContext;
    if (!services) return undefined;
    const request = HttpServerRequest.fromWeb(web);
    const found = matcher().find(request.method, request.url);
    if (!found || found.handler < 0) return undefined;
    const route = routes[found.handler]!;
    markDashboardArrival(web);
    const started = Date.now();
    const scope = Scope.makeUnsafe();
    const state: RequestState = {
      preResponseHandler: undefined,
      redactedUrlParamNames: [],
      redactedHeaderNames: [],
    };
    const context = actionServices(services).pipe(
      Context.add(HttpServerRequest.HttpServerRequest, request),
      Context.add(HttpServerRequest.ParsedSearchParams, found.searchParams),
      Context.add(HttpRouter.RouteContext, {
        route: actionRoutes[found.handler]!,
        params: found.params,
      }),
      Context.add(Scope.Scope, scope),
      Context.add(RequestState, state),
    );
    /** The ids of the call, which a traced one gets with its span. */
    let called: ReturnType<typeof requestIds> | undefined;
    const respond = (ids: ReturnType<typeof requestIds>) => {
      called = ids;
      return callAction(found.handler, ids, web, {
        params: definedParams(found.params),
        search: found.searchParams,
        text: () => bodyText(web, request),
      });
    };
    const toAnswer = answerOf(found.handler);
    const where = () => placeOf(found.handler);
    const answered =
      typeof BRICK_WITHOUT_TELEMETRY === "undefined" && telemetry
        ? traceRequest(web, route.method, route.path, (span) =>
            exchange(web, respond, toAnswer, where, span),
          )
        : exchange(web, respond, toAnswer, where);
    const fiber = Effect.runForkWith(context)(
      Effect.flatMap(answered, (answer) =>
        state.preResponseHandler
          ? state.preResponseHandler(request, toHttp(answer))
          : Effect.succeed(answer),
      ),
    );
    const finish = (exit: Exit.Exit<Answer, unknown>) => {
      let ended: Exit.Exit<unknown, unknown> | undefined = exit;
      // Every failure of the call is an answer by now, so this one is of the answer. Nobody waits for it when the client left.
      if (Exit.isFailure(exit) && !web.signal.aborted)
        unsent(web, exit.cause, { ...where(), ...called });
      try {
        const answer = Exit.isSuccess(exit)
          ? exit.value
          : unanswered(exit.cause);
        if (Exit.isSuccess(exit)) logRequest(web, answer.status, started);
        if (isPlain(answer))
          return new Response(answer.text, {
            status: answer.status,
            headers: answer.headers,
          });
        if (answer.body._tag !== "Stream")
          return HttpServerResponse.toWeb(answer);
        const streamed = HttpServerResponse.toWeb(
          Effect.runSyncWith(context)(
            Effect.sync(() => HttpEffect.scopeTransferToStream(answer)),
          ),
          { context, signal: web.signal },
        );
        // The body outlives the call, and closes the scope when it ends.
        ended = undefined;
        return streamed;
      } catch (error) {
        // A request logger that throws, or a status no response can have.
        ended = Exit.die(error);
        unsent(web, Cause.die(error), { ...where(), ...called });
        return HttpServerResponse.toWeb(unanswered(Cause.die(error)));
      } finally {
        const closing = ended && Scope.closeUnsafe(scope, ended);
        if (closing) Effect.runFork(closing);
      }
    };
    const exit = fiber.pollUnsafe();
    if (exit) return finish(exit);
    return new Promise((resolve) => {
      const { signal } = web;
      const leave = () =>
        fiber.interruptUnsafe(
          undefined,
          HttpServerError.ClientAbort.annotation,
        );
      fiber.addObserver((ended) => {
        signal.removeEventListener("abort", leave);
        resolve(finish(ended));
      });
      if (signal.aborted) leave();
      else signal.addEventListener("abort", leave, { once: true });
    });
  };
  const answerRoute = (request: Request) =>
    direct(request) ?? router().handler(request);
  /** What a plugin's middleware answers with, or `undefined` to let the request through. `carried` collects the headers each one set, for the response either way. */
  const intercept = (request: Request, carried: Record<string, string>) => {
    const failed = (cause: Cause.Cause<unknown>): Response => {
      const envelope = toErrorResponse(cause, {
        logger: failureLog({ place: "plugin" }, servicesNow),
      });
      if (!canAnswer(envelope.status))
        return failed(unanswerable(envelope.status));
      noteFailure(request, cause, envelope);
      try {
        return Response.json(envelope, { status: envelope.status });
      } catch (error) {
        // Details that JSON cannot hold. The answer to this has none.
        return failed(Cause.die(error));
      }
    };
    return Effect.gen(function* () {
      for (const handler of plugins.middleware) {
        const set: {
          status?: number | string;
          headers: Record<string, string>;
        } = { headers: {} };
        const answered = yield* asRun(handler({ request, set })).pipe(
          Effect.map((result) => {
            if (result === undefined) return undefined;
            const response = answer(result, set);
            return canAnswer(response.status)
              ? response
              : failed(unanswerable(response.status));
          }),
          Effect.catchCause((cause) => Effect.sync(() => failed(cause))),
          inApp,
        );
        Object.assign(carried, set.headers);
        if (answered) return answered;
      }
      return undefined;
    });
  };
  /** Run an app hook: its result, or `undefined` after logging a failure of it, which is never the request's. */
  const runHook = <A>(
    name: string,
    hook: () => Effect.Effect<A, unknown, any>,
  ): Effect.Effect<{ value: A } | undefined> =>
    asRun(inApp(Effect.suspend(hook))).pipe(
      Effect.map((value) => ({ value })),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          tellNow(`The ${name} hook failed`, interruptAsFailure(cause), {
            place: "hook",
            name,
          });
          return undefined;
        }),
      ),
    );
  // A generator hook runs as `Effect.fn("onError")`.
  const onError = options.onError && handler("onError", options.onError);
  const onResponse =
    options.onResponse && handler("onResponse", options.onResponse);
  /** `onError`, then `onResponse`, on what the app is about to send. */
  const replaced = (request: Request, response: Response) =>
    Effect.gen(function* () {
      if (!onError || response.status < 500 || !failures.has(request))
        return response;
      // Made inside the hook's run, so a replacement that cannot be sent is a failure of the hook.
      const replacement = yield* runHook("onError", () =>
        Effect.map(
          onError({ error: failures.get(request), request, response }),
          (value) =>
            value instanceof Response
              ? keepTraceIds(value, response)
              : undefined,
        ),
      );
      return replacement?.value ?? response;
    });
  const hooked = (request: Request, response: Response) =>
    Effect.gen(function* () {
      if (!onResponse) return response;
      const { status } = response;
      const headers = new Headers(response.headers);
      const done = yield* runHook("onResponse", () =>
        onResponse({ request, status, headers }),
      );
      // A hook that failed may have left `headers` half changed.
      return done ? withHeaders(response, headers) : response;
    });
  /** Everything around a route: CORS, the plugins' middleware and the hooks. `routed` answers from the routes. */
  const respond = <E, R>(
    request: Request,
    peer: Parameters<typeof markAddressSource>[1]["server"],
    routed: Effect.Effect<Response, E, R>,
  ) =>
    Effect.gen(function* () {
      markAddressSource(request, { clientIp: options.clientIp, server: peer });
      // CORS first, so a preflight is answered and its headers reach what plugins' middleware answers too.
      const policy = cors?.(request);
      if (policy?.preflight) return yield* hooked(request, policy.preflight);
      const carried: Record<string, string> = {};
      let response =
        (plugins.middleware.length
          ? yield* intercept(request, carried)
          : undefined) ?? (yield* routed);
      response = yield* replaced(request, response);
      const corsHeaders = policy?.headers ?? {};
      if (Object.keys(carried).length || Object.keys(corsHeaders).length) {
        const headers = new Headers(response.headers);
        // Headers a middleware set, under the response's own; CORS over both.
        for (const [name, value] of Object.entries(carried))
          if (!headers.has(name)) headers.set(name, value);
        // A file varies by its encoding too, and a cache must know both.
        const vary = serveFile && headers.get("vary");
        for (const [name, value] of Object.entries(corsHeaders))
          headers.set(name, value);
        if (vary && corsHeaders.vary)
          headers.set("vary", mergeVary(vary, corsHeaders.vary));
        response = withHeaders(response, headers);
      }
      return yield* hooked(request, response);
    });
  /** The Bun server that `app.fetch` was given to, which knows where a request came from. */
  let mountedOn: BunServer | undefined;
  const peer = () => server ?? mountedOn;
  const source = { clientIp: options.clientIp, server: peer };
  // With nothing around the routes there is no Effect to run around them either.
  const bare =
    !cors && !plugins.middleware.length && !onError && !options.onResponse;
  const respondTo = (request: Request): Response | Promise<Response> => {
    if (!bare)
      return Effect.runPromise(
        respond(
          request,
          peer,
          Effect.promise(async () => answerRoute(request)),
        ),
      );
    markAddressSource(request, source);
    return answerRoute(request);
  };
  const fetch: Fetch = async (input, init) => {
    if (!isBunServer(init))
      return respondTo(
        input instanceof Request && init === undefined
          ? input
          : new Request(input, init),
      );
    // `Bun.serve({ fetch: app.fetch })` passes the server after the request. It is no options: its `url` is not the request's.
    mountedOn = init;
    return respondTo(input instanceof Request ? input : new Request(input));
  };

  // In a host the routes run in the request's own fiber, so they keep its scope and services.
  let hostRoutes: ReturnType<HttpRouter.HttpRouter["asHttpEffect"]> | undefined;
  const routedInFiber = Effect.suspend(
    () =>
      (hostRoutes ??= Effect.runSync(
        Effect.tap(HttpRouter.make, (router) =>
          router.addAll(allRoutes()),
        ) as Effect.Effect<HttpRouter.HttpRouter>,
      ).asHttpEffect()),
  );
  const answerInFiber: HostedApp["answer"] = Effect.gen(function* () {
    const incoming = yield* HttpServerRequest.HttpServerRequest;
    const web = yield* HttpServerRequest.toWeb(incoming);
    const address = Option.getOrUndefined(incoming.remoteAddress);
    // One `Request` for the whole call, with the path as the host's router left it.
    const request =
      incoming.source === web
        ? incoming
        : HttpServerRequest.fromWeb(web).modify({
            url: incoming.url,
            remoteAddress: incoming.remoteAddress,
          });
    const response = yield* respond(
      web,
      () => ({
        requestIP: () => (address === undefined ? null : { address }),
      }),
      Effect.contextWith((context: Context.Context<never>) =>
        Effect.map(
          Effect.provideService(
            routedInFiber,
            HttpServerRequest.HttpServerRequest,
            request,
          ),
          (routed) => HttpServerResponse.toWeb(routed, { context }),
        ),
      ),
    );
    return HttpServerResponse.fromWeb(response);
  }).pipe(
    Effect.catch((error) =>
      HttpServerRespondable.toResponseOrElse(
        error,
        HttpServerResponse.empty({ status: 500 }),
      ),
    ),
  );
  // The layer is the app's only source of services, as for actions. A callback of a socket answers no request of the
  // host, so there it has a scope of its own, as a listener has: a client that opens per scope needs one.
  const run = (effect: Effect.Effect<any, any, any>) =>
    runtime.runPromiseExit(
      (host ? Effect.scoped(effect) : effect) as Effect.Effect<any, any, never>,
    );
  const raw =
    typeof BRICK_WITHOUT_SOCKETS !== "undefined"
      ? noRawSockets()
      : mountRawSockets({
          services,
          prefix,
          run,
          tell: tellNow,
          telemetry,
          drainTimeoutMs: options.drainTimeoutMs ?? 30_000,
        });
  const sockets =
    typeof BRICK_WITHOUT_SOCKETS !== "undefined"
      ? undefined
      : mountSockets({
          services,
          prefix,
          routes: [...routes, ...endpointDefs],
          sockets: options.sockets,
          broker,
          raw,
          run,
          tell: tellNow,
        });
  const plugged = pluginLifecycle(plugins.lifecycles, (effect) =>
    runtime.runPromise(effect as Effect.Effect<void, unknown>),
  );
  let stopped = false;
  let stopping: Promise<void> | undefined;
  const live = () => {
    if (stopped)
      throw new Error(
        "Brick: the app has stopped, so it cannot run an effect in its runtime",
      );
    return runtime;
  };
  let server:
    | (ListeningServer & {
        stop(force?: boolean): unknown;
        requestIP(request: Request): { address: string } | null;
        timeout(request: Request, seconds: number): void;
      })
    | undefined;
  // Delivery and schedules start once; a failure is for the caller, who may try again.
  let eventsStarting: Promise<void> | undefined;
  const startEvents = () =>
    (eventsStarting ??= appEvents?.start().catch((error) => {
      eventsStarting = undefined;
      throw error;
    }));
  let hostTold = false;
  /** Once: what a Vercel Function does not run, for an app that no build checked. It only guesses, so it only warns. */
  const tellHost = () => {
    if (hostTold) return;
    hostTold = true;
    try {
      if (
        !process.env.VERCEL ||
        (globalThis as Record<symbol, unknown>)[BUILT_HOST] !== undefined ||
        role !== "all" ||
        !delivers
      )
        return;
      const idle = services.flatMap((service) => {
        const told = (kind: string, part: EventListener | DeclaredSchedule) =>
          `the ${part.workflow ? "workflow" : kind} '${part.name.startsWith(`${service.name}.`) ? part.name : `${service.name}.${part.name}`}'`;
        return [
          ...schedules
            .filter(
              (schedule) =>
                schedule.enabled && schedule.service === service.name,
            )
            .map((schedule) => told("schedule", schedule)),
          ...service
            .listListeners()
            .map((listener) => told("listener", listener)),
        ];
      });
      if (idle.length)
        console.warn(
          `[Brick] This app runs on Vercel, where these do not run by themselves: ${idle.join(", ")}. Run a worker on this database with BRICK_ROLE=worker, and set BRICK_ROLE=api here.`,
        );
    } catch {
      // A warning never fails a start or a request.
    }
  };
  // The layer first, so the app's background work starts at boot, then the plugins, and in a worker, which has no server to start for, event delivery.
  // The config is checked at start, not in Brick.App(): a test imports the app and calls it without the production values.
  let starting: Promise<void> | undefined;
  const start = () =>
    (starting ??= (async () => {
      tellHost();
      refuseMissing(missing);
      if (
        options.static &&
        role !== "worker" &&
        !existsSync(options.static.dir)
      )
        console.warn(
          `[Brick] static: the folder '${options.static.dir}' does not exist, so its paths answer 404. Build the front end, or start the server in the folder that the path is relative to: it is ${process.cwd()} now.`,
        );
      checking = !test;
      await runtime.context();
      // A call before the start built the layer without the check.
      if (checking) await runtime.runPromise(checkConfigs(configs()));
      await plugged.start();
      if (role === "worker") await startEvents();
    })().catch((error) => {
      starting = undefined;
      throw error;
    }));
  // Mounted through `app.fetch` alone, nothing starts what runs beside requests: say so once.
  const delivers = appEvents?.describe().dispatch === true;
  const unstarted = [
    ...(delivers ? ["event delivery and schedules"] : []),
    ...(plugins.lifecycles.length ? ["plugin start hooks"] : []),
  ];
  let warned = !unstarted.length;
  const mounted: Fetch = async (input, init) => {
    tellHost();
    refuseMissing(missing);
    if (!warned && !starting) {
      warned = true;
      console.warn(
        `[Brick] app.fetch serves requests, but nothing started the app, so ${unstarted.join(" and ")} do not run. Call \`await app.start()\`${delivers ? " and `await app.events.start()`" : ""} before serving.`,
      );
    }
    return fetch(input, init);
  };
  const added: EndpointDefinition[] = [];
  const app: App<never> = {
    fetch: mounted,
    handle: mounted,
    role,
    start,
    listen(port) {
      if (role === "worker")
        throw new Error(
          "Brick: the 'worker' role serves no HTTP, so listen() is not available: use serve() or start().",
        );
      refuseMissing(missing);
      const ready = start();
      let isReady = false;
      const handle = (request: Request, bun: Bun.Server<any>) =>
        sockets?.matches(request)
          ? sockets.upgrade(request, bun)
          : respondTo(request);
      void server?.stop(true);
      try {
        server = Bun.serve({
          port,
          fetch: (request, bun) =>
            isReady
              ? handle(request, bun)
              : ready.then(() => {
                  isReady = true;
                  return handle(request, bun);
                }),
          websocket: sockets?.websocket ?? { message() {} },
        });
      } catch (error) {
        throw portTaken(error, port);
      }
      ready.then(startEvents).catch((error) => {
        console.error(
          `[Brick] The app failed to start: ${prettyCause(Cause.fail(error))}`,
        );
        app
          .stop()
          .catch((stopError) =>
            console.error(
              "[Brick] Stopping after a failed start failed:",
              stopError,
            ),
          );
      });
      return server;
    },
    // Shared: a second stop, such as the one a failed start runs in the background,
    // would otherwise stop the plugins and events on a runtime the first disposed.
    stop: (force) =>
      (stopping ??= (async () => {
        // Before the server closes every connection.
        if (force !== true) await raw.drain();
        // First, so a poller never runs against a plugin that has stopped.
        await Effect.runPromise(Scope.close(backgroundScope, Exit.void));
        await server?.stop(true);
        server = undefined;
        try {
          try {
            await sockets?.dispose();
          } finally {
            await plugged.stop();
          }
        } finally {
          try {
            await appEvents?.stop();
          } finally {
            for (const handler of [web, ...retired.splice(0)])
              await handler.dispose();
            stopped = true;
            // In a host too, whose scope stops the app.
            await runtime.dispose().finally(() => (end.over = true));
          }
        }
      })()),
    runPromise: (effect) =>
      Promise.resolve().then(() =>
        live().runPromise(effect as Effect.Effect<any, any, never>),
      ),
    runFork: (effect) =>
      live().runFork(effect as Effect.Effect<any, any, never>) as Fiber.Fiber<
        any,
        any
      >,
    events: appEvents,
    get server() {
      return server;
    },
    async serve({ port }) {
      await start();
      if (role !== "worker") {
        app.listen(port);
        await startEvents();
      }
      return app;
    },
    shutdown: (force) => app.stop(force),
    drain: raw.drain,
    rawSockets: raw.stats,
    openApiDocument,
    architecture: () => JSON.parse(architectureJson()) as ArchitectureSchema,
    clientContract: () => describeClientContract(services, routes, prefix),
    workflowRuns:
      typeof BRICK_WITHOUT_WORKFLOWS !== "undefined"
        ? async () => undefined
        : async () => {
            const state = Option.getOrUndefined(
              await runtime.runPromise(Effect.serviceOption(WorkflowState)),
            );
            return (
              state &&
              workflowRuns(state, (effect) => runtime.runPromise(effect))
            );
          },
    referenceDocuments: async () => {
      const documents: ApiDocument[] = docs
        ? [{ title, document: openApiDocument() as OpenApiDocument }]
        : [];
      for (const extra of referenceOptions.documents ?? [])
        try {
          documents.push({
            title: extra.title,
            document:
              typeof extra.document === "function"
                ? await extra.document()
                : extra.document,
          });
        } catch (error) {
          console.warn(
            `[Brick] Skipping the "${extra.title}" API document: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      return documents;
    },
    endpoint(def) {
      // Served by the app itself, and not in `claimed`: a second handler breaks the router.
      if (routeKey(def.method, def.path) === mcpKey) throw mcpRouteTaken();
      if (def.database && !databases.has(def.database.layer))
        throw new Error(
          `Brick: the endpoint '${def.method} ${def.path}' names a database the app does not hold: give it to a service, or pass the endpoint in Brick.App({ endpoints }).`,
        );
      if (
        def.method === "GET" &&
        (definition.sockets.some((socket) => socket.path === def.path) ||
          raw.paths.includes(def.path))
      )
        throw new DuplicateNameError(
          `Brick: route '${def.method} ${def.path}' conflicts with a socket`,
        );
      const served = mountEndpoint(def);
      added.push(def);
      if (served) {
        const route = endpointRoute(def);
        lateRoutes.push(route);
        stale = true;
        matching = undefined;
        hostRoutes = undefined;
        if (role !== "worker") host?.mount(mounts.alone([route]));
      }
    },
    listEndpoints: () => [...endpointDefs],
    definition,
  };
  Object.defineProperty(app, DEFINED, {
    value: (): AppOptions => ({
      ...options,
      endpoints: [...(options.endpoints ?? []), ...added],
    }),
  });
  /** Where each rate limit and webhook replay check counts: `undefined` where there is no storage. */
  const counters = () => ({
    requests: [
      ...services
        .filter((service) =>
          // A tool without `http` is not among the actions.
          [...service.listActions(), ...service.listTools()].some(
            ({ config, webhook }: Partial<AnyAction>) =>
              Boolean(config?.rateLimit || webhook?.replay),
          ),
        )
        .map((service) => service.storage ?? options.storage),
      ...endpointDefs
        .filter((def) => def.rateLimit)
        .map((def) => storageOfEndpoint(def) ?? options.storage),
    ],
    listeners: services
      .filter((service) =>
        service.listListeners().some(({ rateLimit }) => rateLimit),
      )
      .map((service) => service.storage ?? options.storage),
  });
  const localFiles = (): AppNeeds["localFiles"] =>
    typeof BRICK_WITHOUT_FILES !== "undefined"
      ? []
      : [...placed, ...(options.files ?? [])].flatMap((storage) => {
          const dir = localDirOf(storage);
          if (!dir) return [];
          return "name" in storage
            ? [{ name: storage.name as string, dir }]
            : [{ dir }];
        });
  Object.defineProperty(app, HOSTING, {
    get: (): Hosting => {
      const { requests, listeners: delivering } = counters();
      const counting = [...requests, ...delivering];
      const unshared = (storage: KeyValueStorage | undefined) =>
        storage !== undefined && isUnshared(storage);
      return {
        needs: {
          configs: configs(),
          databases: hosted,
          files: [...files.values()].filter(({ driver }) => !driver),
          listeners,
          schedules,
          sockets: definition.sockets.length + raw.paths.length > 0,
          storage: counting.some((storage) => !storage),
          sqliteFiles: [
            ...new Set([
              ...[...handles.values()]
                .filter(isSqliteFile)
                .map(({ name }) => name),
              // An engine sits in the app's layer. It may be another app's.
              ...(options.layer ? engineSqliteFiles : []),
            ]),
          ],
          ownConnections: [...handles.values()]
            .filter(
              (database) => !("Client" in database) && !isSqliteFile(database),
            )
            .map(({ name }) => name),
          localBroker: definition.sockets.length > 0 && isLocalBroker(broker),
          memoryStorage: requests.some(unshared),
          memoryListeners: delivering.some(unshared),
          listenerStorage:
            requests.every(Boolean) && delivering.some((storage) => !storage),
          memoryValues: [...storages].some(
            (storage) => unshared(storage) && !counting.includes(storage),
          ),
          redisStorage: [...storages].some(isRedis),
          redisBroker: definition.sockets.length > 0 && isRedisBroker(broker),
          localFiles: localFiles(),
          background: wasUsed("background"),
          workflows: wasUsed("workflows"),
        },
        sockets,
      };
    },
  });
  const mounts = hostMounts(prefix, !!cors);
  return {
    app,
    answer: answerInFiber,
    services: Effect.orDie(callServices),
    mounts:
      role === "worker" ? [] : [...mounts.roots, ...mounts.alone(ownRoutes())],
  };
}

/** `vary` with the header `name` in it, once. */
const mergeVary = (vary: string, name: string) =>
  vary
    .split(",")
    .some((item) =>
      ["*", name.toLowerCase()].includes(item.trim().toLowerCase()),
    )
    ? vary
    : `${vary}, ${name}`;

/** Whether a route is on every path. */
const isCatchAll = (path: string) => path === "/*" || path === "*";

/**
 * The routes a host's router needs for the app: everything under the prefix and
 * `/_brick` (`roots`), whatever the method, so a preflight and a wrong path there
 * get Brick's answer, and each route that lies elsewhere by itself (`alone`).
 */
function hostMounts(prefix: string, preflights: boolean) {
  // A prefix of "/" would take every path of the host.
  const roots = [prefix.replace(/\/$/, ""), "/_brick"].filter(Boolean);
  const preflighted = new Set<string>();
  return {
    roots: roots.map((root) => ({
      method: "*" as const,
      path: `${root}/*` as HttpRouter.PathInput,
    })),
    alone: (
      routes: readonly Pick<HttpRouter.Route, "method" | "path">[],
    ): HostedApp["mounts"] =>
      routes
        // A host's router asks the route of GET for a HEAD, after the host's own.
        .filter(
          ({ method, path }) =>
            method !== "HEAD" &&
            !roots.some((root) => path.startsWith(`${root}/`)),
        )
        .flatMap(({ method, path: own }) => {
          const path = own === "*" ? "/*" : own;
          if (!preflights || preflighted.has(path)) return [{ method, path }];
          preflighted.add(path);
          return [
            { method, path },
            { method: "OPTIONS" as const, path },
          ];
        }),
  };
}
