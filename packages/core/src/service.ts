import { type Config, Context, Effect, Option } from "effect";
import type { RunCheck, UsesCheck, WorkflowRunCheck } from "./app-requirements";
import { type Handled, type Yielded } from "./handler";
import {
  createAction,
  type Action,
  type ActionConfig,
  type AnyAction,
  type AnySchema,
  type InputOf,
} from "./action";
import {
  resolveAll,
  type AnyMiddleware,
  type Needed,
  type NoneOf,
  type Provided,
  type Supplied,
} from "./middleware";
import {
  baseContext,
  provisionCall,
  type BaseContext,
  type CallContext,
} from "./context";
import { checkRecord, readRecord, type ConfigRecord } from "./config";
import { useFeature } from "./features";
import { refuseIgnored, rejectRemoved } from "./guard";
import type { DatabaseHandle, DatabaseService } from "./db";
import { carryClientRequest, type RateLimits } from "./rate-limit";
import { getGlobalRegistry } from "./registry";
import { DuplicateNameError, type ErrorClasses } from "./errors";
import { claimName, definitionSite } from "./definition-site";
import { auditTableOf, bindAuditTarget, type AuditOptions } from "./audit";
import { makeEvents, type EventRef, type EventRefs } from "./events/catalog";
import {
  makeListener,
  type ListenerConfig,
  type PayloadOf,
} from "./events/listener";
import type { EventListener } from "./events/types";
import {
  makeSchedule,
  type Schedule,
  type ScheduleConfig,
} from "./schedules/schedule";
import type { Reveal } from "./sensitive";
import { createWebhook, isWebhook, type WebhookConfig } from "./webhook";
import type { KeyValueStorage } from "./storage";
import type { AnyFiles, Files, FilesIn } from "./files";
import { defineServiceSocket } from "./socket";
import {
  defineRawSocket,
  type RawSocketConfig,
  type RawSocketHandle,
  type RawSocketMessage,
  type RegisteredRawSocket,
} from "./raw-socket";
import type {
  BrickSocketHandle,
  RegisteredSocket,
  SocketConfig,
  SocketPayloads,
  SocketSchemas,
} from "./socket-types";
import { installPlugin, type ServicePlugin } from "./plugin";
import {
  makeResource,
  type AnyResource,
  type Resource,
  type ResourceConfig,
  type ResourceIdentity,
  type ResourceTypeOptions,
} from "./resource";
import { setInternals } from "./service-internals";
import { makeTool, type AnyTool, type Tool, type ToolOptions } from "./tool";

type ConfigPart<TConfig> = [keyof TConfig] extends [never]
  ? {}
  : { config: { readonly [K in keyof TConfig]: Config.Success<TConfig[K]> } };
type DbPart<TDb> = [TDb] extends [undefined] ? {} : { db: TDb };
type DbRequirement<TDb> = [TDb] extends [undefined]
  ? never
  : DatabaseService<TDb>;

/** The `ctx` of an action: the request fields, `db` when the service has a database, and `config` when it lists one. */
export type ServiceContext<TDb, TConfig = {}> = BaseContext &
  DbPart<TDb> &
  ConfigPart<TConfig>;

/** What a listener or a schedule of a service receives beside its delivery or run: `ctx.db` and `ctx.config`, when the service has them. */
type PartContext<TCtx> = {
  readonly ctx: Pick<TCtx, keyof TCtx & ("db" | "config")>;
};

/** The payload of the events in a listener's `on`: `unknown` once one is a plain name. */
type EventPayload<TOn> = [TOn] extends [
  EventRef<any> | readonly EventRef<any>[],
]
  ? PayloadOf<TOn>
  : unknown;

type AnyKey = Context.Key<any, any>;
/** The identifiers of the listed service classes; `any` without a list. */
type UsedBy<TUses extends readonly AnyKey[]> = Context.Service.Identifier<
  TUses[number]
>;

/** The keys of the listed files' drivers. */
type FilesOf<TFiles extends readonly AnyFiles[]> =
  TFiles[number] extends infer F
    ? F extends Files<infer Name, any>
      ? FilesIn<Name>
      : never
    : never;
/** What the listed files need of the host: the drivers of those without one. */
type HostedOf<TFiles extends readonly AnyFiles[]> =
  TFiles[number] extends infer F
    ? F extends { readonly "~host"?: infer H }
      ? Exclude<H, undefined>
      : never
    : never;

export interface ServiceOptions<
  TDb,
  TMiddleware extends readonly AnyMiddleware[] = readonly [],
  TEvents = {},
  TUses = readonly AnyKey[],
  TClient = never,
  TConfig = {},
  TFiles = readonly AnyFiles[],
> {
  /** From `Brick.Database`. `ctx.db` is its database. */
  readonly database?: DatabaseHandle<TDb, any, TClient>;
  /** Where rate limits and webhook replay keep their counts, instead of the app's `storage`. From `Brick.Storage`. */
  readonly storage?: KeyValueStorage;
  /**
   * What runs once per call, in order, after the input is checked: each
   * resolves a value from the request, such as the caller, and provides it as a
   * service to the guard and the handler. An action skips them with
   * `public: true`. See `Brick.Middleware`.
   */
  readonly middleware?: TMiddleware;
  /**
   * The service's event catalog: a payload schema per event name. Each becomes
   * `service.events.<name>`, recorded as `<service>.<name>`. With a catalog, the
   * service records only these events (and the CRUD events of its resources).
   */
  readonly events?: TEvents;
  /**
   * The Effect services that the service's parts call: `uses: [Mailer, Stripe]`.
   * An action, a
   * webhook, a listener or a schedule that needs a service not listed is a type
   * error that names it, and `Brick.App({ services, layer })` checks that the layer
   * provides the listed ones. An app without a `layer` leaves them to its host: see `Brick.layer`. The database, what the middleware provides and
   * Brick's own services are not listed. Without `uses`, actions and webhooks
   * are not checked, and listeners and schedules may need nothing.
   */
  readonly uses?: TUses;
  /**
   * The configuration that the service's parts read, as Effect `Config` values:
   * `config: { stripeKey: Config.Redacted("STRIPE_KEY") }`. Handlers, guards,
   * listeners, schedules, webhooks and sockets read `ctx.config.stripeKey`, the
   * value itself. Each is read once per running app, from the `ConfigProvider`
   * of the app's `layer` or of its host: the environment, unless one says
   * otherwise. An app that starts checks them all first, and names every one
   * that is missing or wrong.
   */
  readonly config?: TConfig;
  /**
   * The files that the service's parts use, from `Brick.Files`:
   * `files: [receipts]`. An action, a webhook, a listener or a schedule that uses
   * others is a type error that names them.
   */
  readonly files?: TFiles;
}

/** The options of an action that sit beside what `ActionConfig` declares. */
export interface ActionFeatures<TInput, TOutput, TCtx> {
  /** At most `max` calls per `windowMs`, per key, counted in the service's or the app's key-value storage. A call over it fails with `RATE_LIMITED` (429). */
  readonly rateLimit?: RateLimits<InputOf<TInput>, TCtx>;
  /** Whether a call may see the output's `Sensitive` fields: `true`, or a check per field. */
  readonly reveal?: Reveal<InputOf<TInput>, TCtx>;
  /** What the audit row says of the call, or `false` for no row. */
  readonly audit?:
    | false
    | AuditOptions<
        InputOf<TInput>,
        TOutput extends AnySchema ? TOutput["Type"] : any
      >;
}

/** A named group of actions that share a database and their middleware. */
export interface Service<
  TName extends string,
  TCtx,
  TRequirement,
  TEvents extends Record<string, AnySchema> = any,
  TMiddleware extends readonly AnyMiddleware[] = any,
  TUses = any,
  TClient = never,
  TFiles = any,
> {
  /** What the app's layer must provide for this service: its `uses`, and what its middleware needs. Only for the type. */
  readonly "~uses"?: TUses | Needed<TMiddleware>;
  /** What it needs of the host: the Postgres client of a database without a URL, and the drivers of files without one. Only for the type. */
  readonly "~client"?: TClient;
  readonly name: TName;
  /** The declared events: `service.events.<name>`, for `service.listener({ on })` and `emitEvent`. */
  readonly events: EventRefs<TEvents>;
  /** Whether it declared an event catalog, so it records only events from it. */
  readonly hasCatalog: boolean;
  readonly database: DatabaseHandle<any, any> | undefined;
  /** What its parts read from `ctx.config`, from `config`. */
  readonly config: ConfigRecord;
  /** The services its parts call, from `uses`. */
  readonly uses: readonly AnyKey[];
  /** The files its parts use, from `files`. */
  readonly files: readonly AnyFiles[];
  /** Its own key-value storage, if it has one; else the app's serves it. */
  readonly storage: KeyValueStorage | undefined;
  /** What runs before each of its calls, in order. */
  readonly middleware: TMiddleware;
  /** Whether it has a middleware, which resolves values from the request. */
  readonly hasContext: boolean;
  /** Whether a middleware declares an `identity`. */
  readonly hasIdentity: boolean;
  /**
   * Declare an action on the service. Its `input` and `output` come from the
   * schemas, its error classes from `errors`, and `ctx` from the service. It
   * runs behind the service's middleware, so it needs what they provide
   * (`yield* Actor`) and so does `run`.
   */
  action<
    TInput extends AnySchema | undefined = undefined,
    TOutput extends AnySchema | undefined = undefined,
    const TErrors extends ErrorClasses = readonly [],
    A = never,
    E = never,
    R = never,
    G extends Yielded = never,
    EG = never,
    RG = never,
    GG extends Yielded = never,
  >(
    config: ActionConfig<
      TInput,
      TOutput,
      TErrors,
      TCtx,
      A,
      E,
      R,
      G,
      EG,
      RG,
      GG
    > &
      ActionFeatures<TInput, TOutput, TCtx> & {
        readonly public?: false;
      } & {
        readonly execute: UsesCheck<
          R | RG | Effect.Services<G | GG>,
          TUses | Supplied<TMiddleware> | Needed<TMiddleware>,
          TFiles
        >;
      },
  ): Action<
    TInput,
    TOutput,
    TErrors,
    A,
    | R
    | RG
    | Effect.Services<G | GG>
    | TRequirement
    | Supplied<TMiddleware>
    | Needed<TMiddleware>
  >;
  /** A public action: it skips the middleware, so its handler and guard cannot need what the middleware provides. */
  action<
    TInput extends AnySchema | undefined = undefined,
    TOutput extends AnySchema | undefined = undefined,
    const TErrors extends ErrorClasses = readonly [],
    A = never,
    E = never,
    R = never,
    G extends Yielded = never,
    EG = never,
    RG = never,
    GG extends Yielded = never,
  >(
    config: ActionConfig<
      TInput,
      TOutput,
      TErrors,
      TCtx,
      A,
      E,
      R,
      G,
      EG,
      RG,
      GG
    > &
      ActionFeatures<TInput, TOutput, TCtx> & {
        // Optional so `Parameters<typeof service.action>[0]`, which reads the last overload, does not demand it. A config without `public` always resolves to the overload above.
        readonly public?: true;
      } & NoneOf<R | RG | Effect.Services<G | GG>, Provided<TMiddleware>> & {
        readonly execute: UsesCheck<
          R | RG | Effect.Services<G | GG>,
          TUses | Supplied<TMiddleware> | Needed<TMiddleware>,
          TFiles
        >;
      },
  ): Action<
    TInput,
    TOutput,
    TErrors,
    A,
    R | RG | Effect.Services<G | GG> | TRequirement
  >;
  /**
   * Declare a webhook: a route a provider calls. It skips the service's
   * middleware, as a public action does: `verify` is its check, and `execute`
   * provides the system actor to any action it runs. `verify` checks the raw body
   * first and nothing else runs until it accepts; then the payload is checked
   * against `input`, a delivery already handled is answered `{ duplicate: true }`,
   * and `execute` runs. Unless `replay` is `false`, the service's or the app's key-value
   * storage remembers the event ids.
   *
   * @example
   * export const push = hooks.webhook({
   *   name: "push",
   *   verify: hmacSignature({ secret, header: "x-hub-signature-256", prefix: "sha256=" }),
   *   eventId: ({ headers }) => Effect.succeed(headers.get("x-delivery") ?? undefined),
   *   input: Schema.Struct({ action: Schema.String }),
   *   execute: ({ input }) => Effect.log(input.action),
   * });
   */
  webhook<
    TInput extends AnySchema,
    const TErrors extends ErrorClasses = readonly [],
    A = never,
    E = never,
    R = never,
    G extends Yielded = never,
    V = never,
    VG extends Yielded = never,
  >(
    config: WebhookConfig<TInput, TErrors, TCtx, A, E, R, G, V, VG> &
      NoneOf<
        R | V | Effect.Services<G> | Effect.Services<VG>,
        Provided<TMiddleware>
      > & {
        readonly execute: UsesCheck<
          R | V | Effect.Services<G> | Effect.Services<VG>,
          TUses | Supplied<TMiddleware> | Needed<TMiddleware>,
          TFiles
        >;
      },
  ): Action<
    TInput,
    undefined,
    TErrors,
    A,
    R | V | Effect.Services<G> | Effect.Services<VG> | TRequirement
  >;
  /**
   * Declare a listener of the service: an Effect that runs for each event in
   * `on`, whichever service records it, after the write that caused the event is
   * committed. An app that serves the service delivers to it: there is no list to
   * add it to. `run` receives the delivery and this service's `ctx.db`. `ctx` is
   * not a request's: it has only `db` and `config`, and no `traceId`, which the delivery carries. What `run`
   * needs from the app's layer goes in the service's `uses`.
   *
   * Delivery is at least once. A listener that fails is retried later with a
   * growing delay, then parked as dead, so it can run again for the same event:
   * use `deliveryId` to make its work idempotent.
   *
   * With `workflow: true`, `run` is a durable workflow on the app's
   * `WorkflowEngine` (put `workflowEngine(database)` in the app's `layer`): it
   * receives the delivery without `attempt`, may use `Activity`, `DurableClock`
   * and `DurableDeferred`, and a restart resumes it where it stopped. A delivery
   * counts as done once its run has started, and starts one run however often it
   * is tried: the run is named after the delivery id. The workflow retries its
   * own steps, so a failure of `run` is logged and does not retry the delivery.
   *
   * A listener can declare `errors`, as an action does, and fail with them.
   * `retry(error)` then picks `"retry"` or `"dead"` from the error, which it
   * tells apart by `_tag`; anything not declared arrives as `{ _tag: "UnknownFailure", message, cause }`.
   *
   * @param config - `name` (unique in the app; it is part of each delivery's id), `on` (a
   * declared event such as `orders.events.shipped`, which types the payload, or an event
   * name, whose payload is `unknown`; or a list of either; a trailing `*` matches a prefix, as in
   * `user.*`, and `*` alone every event), `run` (an Effect, or a generator that yields them), and optionally
   * `maxAttempts`, `concurrency` (most deliveries running at once in this process),
   * `rateLimit` (`{ max, windowMs }`: most deliveries that start per window, counted in the `storage`),
   * `claimTimeout` (how long a delivery may run before it is interrupted and can
   * be claimed again; a Duration, default 60 seconds), `errors` and `retry`. A `workflow: true` listener takes no
   * `concurrency`, `rateLimit` or `claimTimeout`.
   * @example
   * export const addToReport = reports.listener({
   *   name: "add-to-report",
   *   on: orders.events.shipped,
   *   run: ({ payload, deliveryId, ctx }) =>
   *     ctx.db.insert(lines).values({ id: deliveryId, order: payload.id }).onConflictDoNothing(),
   * });
   */
  listener<
    const TOn extends
      | string
      | EventRef<any>
      | readonly (string | EventRef<any>)[],
    const TErrors extends ErrorClasses = readonly [],
    E = never,
    R = never,
    G extends Yielded = never,
  >(
    config: ListenerConfig<
      EventPayload<TOn>,
      TOn,
      TErrors,
      PartContext<TCtx>,
      Handled<void, E, R, G>,
      RunCheck<R | Effect.Services<G>, TUses, TFiles>,
      WorkflowRunCheck<R | Effect.Services<G>, TUses, TFiles>
    >,
  ): EventListener<EventPayload<TOn>>;
  listListeners(): EventListener[];
  /**
   * Declare a schedule of the service: an Effect that runs at set times, in one
   * process among all those that run the app. An app that serves the service runs
   * it: there is no list to add it to. `run` receives the run and this service's
   * `ctx.db`. What it needs from the app's layer goes in the service's `uses`.
   *
   * It runs either on a `cron` expression, at fixed wall-clock times in a time
   * zone, or `every` so long, counted from the end of the last run (a run that
   * used up its tries counts too).
   * State lives in the app's `scheduleTable()`, so a due time runs once however
   * many processes there are, and a restart or deploy carries on where it
   * stopped. A due time counts as done only once its run succeeds: a run that
   * fails is retried with a growing delay, and one whose process died is taken
   * over by another process. A run is never started while the last one is still
   * running; due times that pass in the meantime are skipped.
   *
   * @param config - `name` (unique in the app), `cron` (and `timeZone`) or `every`, `run`, and
   * optionally `catchUp`, `maxAttempts`, `backoff`, `jitter`, `enabled` and `workflow`.
   * @example
   * export const prune = reports.schedule({
   *   name: "prune-reports",
   *   cron: "0 3 * * *",
   *   run: ({ slot, ctx }) =>
   *     ctx.db.delete(lines).where(lt(lines.createdAt, dayBefore(slot))),
   * });
   */
  schedule<E = never, R = never, G extends Yielded = never>(
    config: ScheduleConfig<
      PartContext<TCtx>,
      Handled<void, E, R, G>,
      RunCheck<R | Effect.Services<G>, TUses, TFiles>,
      WorkflowRunCheck<R | Effect.Services<G>, TUses, TFiles>
    >,
  ): Schedule;
  listSchedules(): Schedule[];
  getAction(name: string): AnyAction | undefined;
  listActions(): AnyAction[];
  /**
   * Declare a WebSocket on the service, served at `/api/<service>/<socket>`
   * by `app.listen`. Its events are typed by Schemas, its handlers return Effects.
   * The result sends to rooms: `yield* live.emit("doc:1", "message", payload)`.
   */
  socket<
    const I extends SocketSchemas,
    const O extends SocketSchemas,
    const TErrors extends ErrorClasses = readonly [],
  >(
    config: SocketConfig<I, O, TCtx, TErrors>,
  ): BrickSocketHandle<SocketPayloads<O>>;
  listSockets(): RegisteredSocket[];
  /**
   * Declare a route for a third party's WebSocket client, such as a telephony
   * media stream: a plain upgrade without `brick.v1`, with frames exactly as
   * sent. Served at `/api/<service>/<name>` by `app.listen`, and shown only by
   * `app.rawSockets()`. `ctx` is resolved once at the upgrade. Callbacks return
   * Effects, `schema` is an Effect Schema.
   */
  rawSocket<
    const S extends AnySchema | undefined = undefined,
    Parsed = never,
    State = {},
  >(
    config: RawSocketConfig<
      TCtx,
      State,
      RawSocketMessage<S, Parsed>,
      S,
      Parsed
    >,
  ): RawSocketHandle;
  listRawSockets(): RegisteredRawSocket[];
  /**
   * Declare a tool: an action that AI agents call through MCP. It takes what
   * `action` takes, plus `title`, `annotations` and `http`. Its `input` is an
   * object schema, since MCP passes arguments by name. It is not an HTTP route
   * unless `http` is set.
   */
  tool<
    TInput extends AnySchema | undefined = undefined,
    TOutput extends AnySchema | undefined = undefined,
    const TErrors extends ErrorClasses = readonly [],
    A = never,
    E = never,
    R = never,
    G extends Yielded = never,
    EG = never,
    RG = never,
    GG extends Yielded = never,
  >(
    config: ActionConfig<
      TInput,
      TOutput,
      TErrors,
      TCtx,
      A,
      E,
      R,
      G,
      EG,
      RG,
      GG
    > &
      ActionFeatures<TInput, TOutput, TCtx> &
      ToolOptions & { readonly public?: false },
  ): Tool<
    TInput,
    TOutput,
    TErrors,
    A,
    | R
    | RG
    | Effect.Services<G | GG>
    | TRequirement
    | Supplied<TMiddleware>
    | Needed<TMiddleware>
  >;
  /** A public tool skips the middleware, so it cannot need what the middleware provides. */
  tool<
    TInput extends AnySchema | undefined = undefined,
    TOutput extends AnySchema | undefined = undefined,
    const TErrors extends ErrorClasses = readonly [],
    A = never,
    E = never,
    R = never,
    G extends Yielded = never,
    EG = never,
    RG = never,
    GG extends Yielded = never,
  >(
    config: ActionConfig<
      TInput,
      TOutput,
      TErrors,
      TCtx,
      A,
      E,
      R,
      G,
      EG,
      RG,
      GG
    > &
      // Optional so `Parameters<typeof service.tool>[0]`, which reads the last generic overload, does not demand it. A config without `public` always resolves to the overload above.
      ActionFeatures<TInput, TOutput, TCtx> &
      ToolOptions & { readonly public?: true } & NoneOf<
        R | RG | Effect.Services<G | GG>,
        Provided<TMiddleware>
      >,
  ): Tool<
    TInput,
    TOutput,
    TErrors,
    A,
    R | RG | Effect.Services<G | GG> | TRequirement
  >;
  getTool(name: string): AnyTool | undefined;
  listTools(): AnyTool[];
  /** Declare a resource: a table and its entity, which plugins extend with `use`. */
  resource<TTable, const O extends ResourceTypeOptions>(
    config: ResourceConfig<TTable> &
      O &
      Record<Exclude<keyof O, keyof ResourceConfig>, never>,
  ): Resource<
    TTable,
    TCtx,
    ResourceIdentity<TTable, O>,
    EventRefs<TEvents>,
    TRequirement | Supplied<TMiddleware> | Needed<TMiddleware>
  >;
  getResource(name: string): AnyResource | undefined;
  listResources(): AnyResource[];
  /** Install a plugin. It returns the API the plugin contributed. */
  use<A>(plugin: ServicePlugin<this, A>): A;
  /** Builds the `ctx` of a call: the request fields and `db`. A `ctx` this service built is returned as it is. */
  resolveContext(call?: CallContext): Effect.Effect<TCtx, unknown, any>;
  /** `resolveContext` for a request, with the service's middleware resolved from it: the callbacks that run with the `ctx` it returns (a socket's) get what the middleware provides. */
  resolveRequest(
    call: CallContext & { request: Request },
  ): Effect.Effect<TCtx, unknown, any>;
}

export type AnyService = Service<string, any, any, any, any, any, any, any>;

/**
 * Declare a service. Its name is its segment of every action route
 * (`/api/<name>/<action>`).
 *
 * @example
 * const pages = Brick.Service("pages", { database, middleware: [Authenticated] });
 * export const getPage = pages.action({
 *   name: "get",
 *   method: "GET",
 *   input: Schema.Struct({ id: Schema.String }),
 *   output: Page,
 *   execute: function* ({ input, ctx }) {
 *     const [page] = yield* ctx.db.select().from(tables.pages).where(eq(tables.pages.id, input.id));
 *     return page ?? (yield* new NotFound({ message: "No such page" }));
 *   },
 * });
 */
export function Service<
  const TName extends string,
  TDb = undefined,
  const TMiddleware extends readonly AnyMiddleware[] = readonly [],
  const TEvents extends Record<string, AnySchema> = {},
  const TUses extends readonly AnyKey[] = readonly AnyKey[],
  TClient = never,
  TConfig extends ConfigRecord = {},
  const TFiles extends readonly AnyFiles[] = readonly [],
>(
  name: TName,
  options: ServiceOptions<
    TDb,
    TMiddleware,
    TEvents,
    TUses,
    TClient,
    TConfig,
    TFiles
  > = {},
): Service<
  TName,
  ServiceContext<TDb, TConfig>,
  DbRequirement<TDb>,
  TEvents,
  TMiddleware,
  UsedBy<TUses>,
  TClient | HostedOf<TFiles>,
  FilesOf<TFiles>
> {
  const actions = new Map<string, AnyAction>();
  const sockets = new Map<string, RegisteredSocket>();
  const rawSockets = new Map<string, RegisteredRawSocket>();
  const tools = new Map<string, AnyTool>();
  const resources = new Map<string, AnyResource>();
  const listeners = new Map<string, EventListener>();
  const schedules = new Map<string, Schedule>();
  const resolved = new WeakSet<object>();
  rejectRemoved(`Service "${name}"`, options, ["context", "identity"]);
  refuseIgnored("service", `Service "${name}"`, options);
  // Its layer may need the host's client: `~client` says so, and nothing in a service builds it.
  const database = options.database as DatabaseHandle<TDb, any> | undefined;
  const config: ConfigRecord = options.config ?? {};
  checkRecord(`Service "${name}"`, config);
  const hasConfig = Object.keys(config).length > 0;
  const middleware = options.middleware ?? ([] as unknown as TMiddleware);
  const hasIdentity = middleware.some(({ identity }) => identity !== undefined);
  const touch = () => getGlobalRegistry().touch();
  let events: Readonly<Record<string, EventRef>> = makeEvents(
    name,
    options.events ?? {},
  );
  const auditTable = auditTableOf(database);
  if (auditTable && !hasIdentity)
    throw new Error(
      `Service "${name}": its database holds an audit table, but no middleware of the service declares an identity, so the log would not say who. Add identity: (actor) => ({ id: actor.id }) to the middleware in Brick.Service("${name}", { middleware: [...] }).`,
    );
  const contextOf = (call: CallContext | undefined, parts: object) => {
    const ctx: Record<string, any> = { ...baseContext(call), ...parts };
    carryClientRequest(ctx, call);
    resolved.add(ctx);
    if (auditTable) bindAuditTarget(ctx, name, auditTable);
    return ctx;
  };
  const databaseAndConfig = Effect.gen(function* () {
    return {
      ...(database && { db: yield* database.Database }),
      ...(hasConfig && { config: yield* readRecord(config) }),
    };
  });
  const resolveContext = (
    call?: CallContext,
  ): Effect.Effect<unknown, unknown, any> =>
    call && resolved.has(call)
      ? Effect.succeed(call)
      : hasConfig
        ? Effect.map(databaseAndConfig, (parts) => contextOf(call, parts))
        : Effect.withFiber((fiber) =>
            Effect.succeed(
              contextOf(
                call,
                database
                  ? { db: Context.getUnsafe(fiber.context, database.Database) }
                  : {},
              ),
            ),
          );
  const contextNow = (call: CallContext, services: Context.Context<any>) => {
    if (hasConfig) return undefined;
    if (!database) return contextOf(call, {}) as BaseContext;
    const db = Context.getOption(services, database.Database);
    return Option.isSome(db)
      ? (contextOf(call, { db: db.value }) as BaseContext)
      : undefined;
  };
  // A socket's callbacks run long after the upgrade: they run with what the middleware provided then.
  const resolveRequest = (call: CallContext & { request: Request }) =>
    Effect.gen(function* () {
      const ctx = yield* resolveContext(call);
      provisionCall(
        ctx as object,
        yield* resolveAll(name, middleware, call.request, true),
      );
      return ctx;
    });
  // Where each action was defined: the same file again replaces it (a dev reload), another file throws.
  const sites = new Map<string, string | undefined>();
  const keep = <T extends AnyAction>(action: T): T => {
    const previous = actions.get(action.name);
    if (previous && isWebhook(previous) !== isWebhook(action))
      throw new DuplicateNameError(
        `Brick: duplicate action "${action.name}" in service "${name}": it is defined both as a webhook and as an action. Give one of them another name: an action of the same name would answer in place of the webhook, without its check.`,
      );
    claimName(
      sites,
      `action "${action.name}" in service "${name}"`,
      action.name,
      definitionSite(),
    );
    actions.set(action.name, action);
    touch();
    return action;
  };
  /** 0.17 also took an action or a tool made elsewhere, whose checks would now run twice, or not at all. */
  const refuseMade = (kind: "action" | "tool", config: any) => {
    if (typeof config?.run === "function")
      throw new Error(
        `Service "${name}": service.${kind} takes a config, not ${config.name ? `'${config.name}', which` : "something that"} is made already. Declare it here: service.${kind}({ name, input, execute }).`,
      );
  };
  // As `sites`: a listener, a schedule and an action may share a name.
  const listenerSites: typeof sites = new Map();
  const scheduleSites: typeof sites = new Map();
  /** Keeps a listener or a schedule, made to run with the service's `ctx`. */
  const attach = <
    T extends {
      readonly name: string;
      readonly run: (given: any) => Effect.Effect<void, unknown, any>;
    },
  >(
    kind: "listener" | "schedule",
    parts: Map<string, T>,
    partSites: typeof sites,
    made: T,
  ): T => {
    claimName(
      partSites,
      `${kind} "${made.name}" in service "${name}"`,
      made.name,
      definitionSite(),
    );
    const part = Object.freeze({
      ...made,
      run: (given: object) =>
        Effect.flatMap(databaseAndConfig, (ctx) => made.run({ ...given, ctx })),
    });
    parts.set(part.name, part);
    touch();
    return part;
  };
  /** Checks a socket's config, and returns what builds its `ctx`. */
  const admitSocket = (
    kind: "socket" | "rawSocket",
    config: { name: string; public?: boolean },
  ) => {
    // A raw and a Brick socket share one name and one route namespace.
    if (sockets.has(config.name) || rawSockets.has(config.name))
      throw new DuplicateNameError(
        `Brick: duplicate socket "${config.name}" in service "${name}"`,
      );
    refuseIgnored(kind, `Service "${name}" socket '${config.name}'`, config);
    // A public socket skips the middleware, so it opens with no actor and its guard decides.
    const resolve = config.public ? resolveContext : resolveRequest;
    return (request: Request) => resolve({ request });
  };
  const service = {
    name,
    database,
    config,
    uses: options.uses ?? [],
    files: options.files ?? [],
    storage: options.storage,
    middleware,
    hasContext: middleware.length > 0,
    hasIdentity,
    get events() {
      return events;
    },
    hasCatalog: options.events !== undefined,
    action(config: any) {
      refuseMade("action", config);
      return keep(createAction(service, config));
    },
    webhook: (config: any) => {
      useFeature("webhooks");
      return typeof BRICK_WITHOUT_WEBHOOKS !== "undefined"
        ? (undefined as never)
        : keep(createWebhook(service, config));
    },
    listener: (config: any) =>
      attach("listener", listeners, listenerSites, makeListener(config)),
    listListeners: () => [...listeners.values()],
    schedule: (config: any) =>
      attach("schedule", schedules, scheduleSites, makeSchedule(config)),
    listSchedules: () => [...schedules.values()],
    getAction: (actionName: string) => actions.get(actionName),
    listActions: () => [...actions.values()],
    socket(config: SocketConfig<any, any, any, any>) {
      useFeature("sockets");
      const socket =
        typeof BRICK_WITHOUT_SOCKETS !== "undefined"
          ? (undefined as never)
          : defineServiceSocket(
              name,
              config,
              admitSocket("socket", config),
              !config.public && middleware.length > 0,
            );
      sockets.set(config.name, socket);
      touch();
      return socket.handle;
    },
    listSockets: () => [...sockets.values()],
    rawSocket(config: RawSocketConfig<any, any, any, any, any>) {
      useFeature("sockets");
      const socket: RegisteredRawSocket =
        typeof BRICK_WITHOUT_SOCKETS !== "undefined"
          ? (undefined as never)
          : defineRawSocket(name, config, admitSocket("rawSocket", config));
      rawSockets.set(config.name, socket);
      touch();
      return socket.handle;
    },
    listRawSockets: () => [...rawSockets.values()],
    tool(config: any) {
      refuseMade("tool", config);
      const tool = makeTool(service, config);
      if (tools.has(tool.name))
        throw new DuplicateNameError(
          `Brick: duplicate tool "${tool.name}" in service "${name}"`,
        );
      if (tool.config.http) keep(tool);
      tools.set(tool.name, tool);
      touch();
      return tool;
    },
    getTool: (toolName: string) => tools.get(toolName),
    listTools: () => [...tools.values()],
    resource(config: any) {
      if (resources.has(config.name))
        throw new DuplicateNameError(
          `Brick: duplicate resource "${config.name}" in service "${name}". Declare it once. To add actions beside a crud of the same name, declare the resource before the crud.`,
        );
      const resource = makeResource(service, config);
      resources.set(config.name, resource);
      touch();
      return resource;
    },
    getResource: (resourceName: string) => resources.get(resourceName),
    listResources: () => [...resources.values()],
    use: (plugin: ServicePlugin<any, any>) => {
      useFeature("plugins");
      return typeof BRICK_WITHOUT_PLUGINS !== "undefined"
        ? (undefined as never)
        : installPlugin(service, undefined, plugin);
    },
    resolveContext,
    resolveRequest,
    contextNow,
  };
  setInternals(service, {
    addEvents(refs) {
      events = Object.freeze({ ...events, ...refs });
    },
    snapshot() {
      const savedEvents = events;
      const maps = [
        actions,
        sockets,
        rawSockets,
        tools,
        resources,
        listeners,
        schedules,
        sites,
        listenerSites,
        scheduleSites,
      ] as Map<unknown, unknown>[];
      const saved = maps.map((map) => new Map(map));
      const tables = database && new Set(Object.keys(database.tables));
      const properties = new Map(
        [...resources.values()].map((item) => [
          item,
          Object.getOwnPropertyDescriptors(item),
        ]),
      );
      return () => {
        events = savedEvents;
        maps.forEach((map, index) => {
          map.clear();
          for (const [key, value] of saved[index]!) map.set(key, value);
        });
        for (const key of Object.keys(database?.tables ?? {}))
          if (!tables!.has(key))
            delete (database!.tables as Record<string, unknown>)[key];
        for (const [item, own] of properties) {
          for (const key of Reflect.ownKeys(item))
            if (!Object.hasOwn(own, key)) Reflect.deleteProperty(item, key);
          Object.defineProperties(item, own);
        }
        touch();
      };
    },
  });
  getGlobalRegistry().register(service);
  return service as any;
}
