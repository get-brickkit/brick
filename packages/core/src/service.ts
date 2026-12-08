import type { ErrorClasses } from "./errors";
import { Effect } from "effect";
import { type Yielded } from "./handler";
import {
  createAction,
  type Action,
  type ActionConfig,
  type AnyAction,
  type AnySchema,
} from "./action";
import type {
  AnyMiddleware,
  Needed,
  NoneOf,
  Provided,
  Supplied,
} from "./middleware";
import {
  baseContext,
  provisionCall,
  type BaseContext,
  type CallContext,
} from "./context";
import { rejectRemoved } from "./guard";
import { resolveAll } from "./middleware";
import type { DatabaseHandle, DatabaseService } from "./db";
import { carryClientRequest } from "./rate-limit";
import { getGlobalRegistry } from "./registry";
import { bindAction, isStandalone } from "./standalone";
import { DuplicateNameError } from "./errors";
import { claimName, definitionSite } from "./definition-site";
import { auditTableOf, bindAuditTarget, type AuditOptions } from "./audit";
import { defineEvents, type EventRef, type EventRefs } from "./events/catalog";
import type { RateLimits } from "./rate-limit";
import type { Reveal } from "./sensitive";
import { createWebhook, isWebhook, type WebhookConfig } from "./webhook";
import type { KeyValueStorage } from "./storage";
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
import { installPlugin } from "./plugin";
import type { ServicePlugin } from "./plugin-types";
import {
  defineResource,
  type AnyResource,
  type Resource,
  type ResourceConfig,
  type ResourceIdentity,
  type ResourceTypeOptions,
} from "./resource";
import { setInternals } from "./service-internals";
import {
  defineTool,
  isTool,
  type AnyTool,
  type Tool,
  type ToolOptions,
} from "./tool";

type DbPart<TDb> = [TDb] extends [undefined] ? {} : { db: TDb };
type DbRequirement<TDb> = [TDb] extends [undefined]
  ? never
  : DatabaseService<TDb>;

/** The `ctx` of an action: the request fields, and `db` when the service has a database. */
export type ServiceContext<TDb> = BaseContext & DbPart<TDb>;

export interface ServiceOptions<
  TDb,
  TMiddleware extends readonly AnyMiddleware[] = readonly [],
  TEvents = {},
> {
  /** From `defineDatabase`. `ctx.db` is its database. */
  readonly database?: DatabaseHandle<TDb, any>;
  /** Where rate limits and webhook replay keep their counts, instead of the app's `storage`. From `defineStorage`. */
  readonly storage?: KeyValueStorage;
  /**
   * What runs once per call, in order, after the input is checked: each
   * resolves a value from the request, such as the caller, and provides it as a
   * service to the guard and the handler. An action skips them with
   * `public: true`. See `defineMiddleware`.
   */
  readonly middleware?: TMiddleware;
  /**
   * The service's event catalog: a payload schema per event name. Each becomes
   * `service.events.<name>`, recorded as `<service>.<name>`. With a catalog, the
   * service records only these events (and the CRUD events of its resources).
   */
  readonly events?: TEvents;
}

type InputType<S> = S extends AnySchema ? S["Type"] : undefined;

/** The options of an action that sit beside what `ActionConfig` declares. */
export interface ActionFeatures<TInput, TOutput, TCtx> {
  /** At most `max` calls per `windowMs`, per key, counted in the service's or the app's key-value storage. A call over it fails with `RATE_LIMITED` (429). */
  readonly rateLimit?: RateLimits<InputType<TInput>, TCtx>;
  /** Whether a call may see the output's `Sensitive` fields: `true`, or a check per field. */
  readonly reveal?: Reveal<InputType<TInput>, TCtx>;
  /** What the audit row says of the call, or `false` for no row. */
  readonly audit?:
    | false
    | AuditOptions<
        InputType<TInput>,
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
> {
  readonly name: TName;
  /** The declared events: `service.events.<name>`, for `defineListener({ on })` and `emitEvent`. */
  readonly events: EventRefs<TEvents>;
  /** Whether it declared an event catalog, so it records only events from it. */
  readonly hasCatalog: boolean;
  readonly database: DatabaseHandle<any, any> | undefined;
  /** Its own key-value storage, if it has one; else the app's serves it. */
  readonly storage: KeyValueStorage | undefined;
  /** What runs before each of its calls, in order. */
  readonly middleware: TMiddleware;
  /** Whether it has a middleware, which resolves values from the request. */
  readonly hasContext: boolean;
  /** Whether a middleware declares an `identity`. */
  readonly hasIdentity: boolean;
  /** Register an action made elsewhere, such as a tool, to serve it over HTTP too. */
  action(action: AnyAction): this;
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
      ActionFeatures<TInput, TOutput, TCtx> & { readonly public?: false },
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
      } & NoneOf<R | RG | Effect.Services<G | GG>, Provided<TMiddleware>>,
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
      >,
  ): Action<
    TInput,
    undefined,
    TErrors,
    A,
    R | V | Effect.Services<G> | Effect.Services<VG> | TRequirement
  >;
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
   * Declare a tool: an action that AI agents call through MCP. It is not an
   * HTTP route unless `http` is set or the tool is registered with `action`.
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
  /** Register a tool made with `defineTool`. */
  tool(tool: AnyTool): this;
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

export type AnyService = Service<string, any, any, any, any>;

/**
 * Declare a service. Its name is its segment of every action route
 * (`/api/<name>/<action>`).
 *
 * @example
 * const pages = defineService("pages", { database, middleware: [Authenticated] });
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
export function defineService<
  const TName extends string,
  TDb = undefined,
  const TMiddleware extends readonly AnyMiddleware[] = readonly [],
  const TEvents extends Record<string, AnySchema> = {},
>(
  name: TName,
  options: ServiceOptions<TDb, TMiddleware, TEvents> = {},
): Service<
  TName,
  ServiceContext<TDb>,
  DbRequirement<TDb>,
  TEvents,
  TMiddleware
> {
  const actions = new Map<string, AnyAction>();
  const sockets = new Map<string, RegisteredSocket>();
  const rawSockets = new Map<string, RegisteredRawSocket>();
  const tools = new Map<string, AnyTool>();
  const resources = new Map<string, AnyResource>();
  const resolved = new WeakSet<object>();
  rejectRemoved(`Service "${name}"`, options, ["context", "identity"]);
  const { database } = options;
  const middleware = options.middleware ?? ([] as unknown as TMiddleware);
  const hasIdentity = middleware.some(({ identity }) => identity !== undefined);
  const touch = () => getGlobalRegistry().touch();
  let events: Readonly<Record<string, EventRef>> = defineEvents(
    name,
    options.events ?? {},
  );
  const auditTable = auditTableOf(database);
  if (auditTable && !hasIdentity)
    throw new Error(
      `Service "${name}": its database holds an audit table, but no middleware of the service declares an identity, so the log would not say who. Add identity: (actor) => ({ id: actor.id }) to the middleware in defineService("${name}", { middleware: [...] }).`,
    );
  const resolveContext = (call?: CallContext) =>
    call && resolved.has(call)
      ? Effect.succeed(call)
      : Effect.gen(function* () {
          const db = database && (yield* database.Database);
          const ctx: Record<string, any> = {
            ...baseContext(call),
            ...(database && { db }),
          };
          carryClientRequest(ctx, call);
          resolved.add(ctx);
          if (auditTable) bindAuditTarget(ctx, name, auditTable);
          return ctx;
        });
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
  // Where each action was defined: the same file again replaces it (a dev reload), another file throws, as in core.
  const sites = new Map<string, string | undefined>();
  const place = (action: AnyAction, site: string | undefined) => {
    const previous = actions.get(action.name);
    if (previous === action) return;
    if (previous && isWebhook(previous) !== isWebhook(action))
      throw new DuplicateNameError(
        `Brick: duplicate action "${action.name}" in service "${name}": it is defined both as a webhook and as an action. Give one of them another name: an action of the same name would answer in place of the webhook, without its check.`,
      );
    claimName(
      sites,
      `action "${action.name}" in service "${name}"`,
      action.name,
      site,
    );
  };
  const register = (
    config: { name: string },
    create: (host: any, config: any) => AnyAction,
  ) => {
    const site = definitionSite();
    const action = create(service, config);
    place(action, site);
    actions.set(config.name, action);
    touch();
    return action;
  };
  const service = {
    name,
    database,
    storage: options.storage,
    middleware,
    hasContext: middleware.length > 0,
    hasIdentity,
    get events() {
      return events;
    },
    hasCatalog: options.events !== undefined,
    action(config: any) {
      const existing = typeof config.run === "function";
      const site = definitionSite();
      const action = existing ? config : createAction(service, config);
      // Bind first: an action another service holds must not leave its name claimed here.
      if (isStandalone(action))
        bindAction(action, service, isTool(action) ? "Tool" : "Action");
      place(action, site);
      actions.set(config.name, action);
      touch();
      return existing ? service : action;
    },
    webhook: (config: any) => register(config, createWebhook),
    getAction: (actionName: string) => actions.get(actionName),
    listActions: () => [...actions.values()],
    socket(config: SocketConfig<any, any, any, any>) {
      if (sockets.has(config.name) || rawSockets.has(config.name))
        throw new DuplicateNameError(
          `Brick: duplicate socket "${config.name}" in service "${name}"`,
        );
      rejectRemoved(`Service "${name}" socket '${config.name}'`, config, [
        "authorize",
      ]);
      // A public socket skips the middleware, so it opens with no actor and its guard decides.
      const socket = defineServiceSocket(
        name,
        config,
        (request) =>
          config.public
            ? resolveContext({ request })
            : resolveRequest({ request }),
        !config.public && middleware.length > 0,
      );
      sockets.set(config.name, socket);
      touch();
      return socket.handle;
    },
    listSockets: () => [...sockets.values()],
    rawSocket(config: RawSocketConfig<any, any, any, any, any>) {
      // A raw and a Brick socket share one name and one route namespace.
      if (sockets.has(config.name) || rawSockets.has(config.name))
        throw new DuplicateNameError(
          `Brick: duplicate socket "${config.name}" in service "${name}"`,
        );
      rejectRemoved(`Service "${name}" socket '${config.name}'`, config, [
        "authorize",
      ]);
      const socket: RegisteredRawSocket = defineRawSocket(
        name,
        config,
        (request) =>
          config.public
            ? resolveContext({ request })
            : resolveRequest({ request }),
      );
      rawSockets.set(config.name, socket);
      touch();
      return socket.handle;
    },
    listRawSockets: () => [...rawSockets.values()],
    tool(config: any) {
      const existing = isTool(config);
      const tool: AnyTool = existing ? config : defineTool(config);
      const previous = tools.get(tool.name);
      if (previous && previous !== tool)
        throw new DuplicateNameError(
          `Brick: duplicate tool "${tool.name}" in service "${name}"`,
        );
      bindAction(tool, service, "Tool");
      if (tool.config.http) service.action(tool);
      tools.set(tool.name, tool);
      touch();
      return existing ? service : tool;
    },
    getTool: (toolName: string) => tools.get(toolName),
    listTools: () => [...tools.values()],
    resource(config: any) {
      if (resources.has(config.name))
        throw new DuplicateNameError(
          `Brick: duplicate resource "${config.name}" in service "${name}"`,
        );
      const resource = defineResource(service as any, config);
      resources.set(config.name, resource);
      touch();
      return resource;
    },
    getResource: (resourceName: string) => resources.get(resourceName),
    listResources: () => [...resources.values()],
    use: (plugin: ServicePlugin<any, any>) =>
      installPlugin(service as any, undefined, plugin),
    resolveContext,
    resolveRequest,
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
        sites,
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
  getGlobalRegistry().register(service as any);
  return service as any;
}
