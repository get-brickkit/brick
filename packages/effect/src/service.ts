import { Effect } from "effect";
import { handler, type Handled, type Yielded } from "./handler";
import {
  createAction,
  type Action,
  type ActionConfig,
  type AnyAction,
  type AnySchema,
  type AuthorizedActionConfig,
  type ErrorDefinitions,
} from "./action";
import { baseContext, type BaseContext, type CallContext } from "./context";
import type { DatabaseHandle, DatabaseService } from "./db";
import { depsOverride, ownDeps, withOverride } from "./deps";
import { scopeFiles, type CallDeps, type RawDeps } from "./file-storage";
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

/** What `TUser` is when a service has no `identity` hook. */
export interface NoIdentity {
  readonly "~brick/noIdentity": true;
}
type UserOf<TExtra, TUser> = [TUser] extends [NoIdentity]
  ? TExtra extends { user: infer U }
    ? U
    : null
  : NonNullable<TUser> | null;

type DepsPart<D> = [keyof D] extends [never] ? {} : { deps: D };

/** The `ctx` of an action: the request fields, `db` when the service has a database, `deps` when it declares some, what `context` adds, and `user`. */
export type ServiceContext<TDb, TExtra, TUser, TDeps = {}> = BaseContext &
  DbPart<TDb> &
  DepsPart<CallDeps<TDeps>> &
  Omit<TExtra, "user"> & { user: UserOf<TExtra, TUser> };

export interface ServiceOptions<
  TDb,
  TExtra,
  RC,
  TUser,
  RI,
  TDeps = {},
  TEvents = {},
  GC extends Yielded = never,
  GI extends Yielded = never,
> {
  /** From `defineDatabase`. `ctx.db` is its database. */
  readonly database?: DatabaseHandle<TDb, any>;
  /**
   * The values the service's code uses, such as clients: `{ carrier: createCarrier() }`,
   * as a plain object. Actions read them as `ctx.deps`, typed from this object.
   * A `defineStorage({ driver: s3() })` file storage in it is scoped to the
   * caller's tenant (the service needs an `identity` that returns one), and is
   * the only file storage `/_brick/files` serves for the app. They are created
   * when the module is imported, so a dep should connect on first use.
   */
  readonly deps?: TDeps;
  /** Where rate limits and webhook replay keep their counts, instead of the app's `storage`. From `defineStorage`. */
  readonly storage?: KeyValueStorage;
  /** Adds fields, such as the request's session, to the `ctx` of every action. It sees the request and `db`. */
  readonly context?: (
    ctx: BaseContext & DbPart<TDb> & DepsPart<RawDeps<TDeps>>,
  ) => Handled<TExtra, any, RC, GC>;
  /** Who the caller is: the user, or `null`. It becomes `ctx.user`. It sees what `context` added. */
  readonly identity?: (
    ctx: BaseContext & DbPart<TDb> & DepsPart<RawDeps<TDeps>> & TExtra,
  ) => Handled<TUser, any, RI, GI>;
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

/** A named group of actions that share a database, a context and an identity. */
export interface Service<
  TName extends string,
  TCtx,
  TRequirement,
  TDeps = {},
  TEvents extends Record<string, AnySchema> = any,
> {
  readonly name: TName;
  /** The declared events: `service.events.<name>`, for `defineListener({ on })` and `emitEvent`. */
  readonly events: EventRefs<TEvents>;
  /** Whether it declared an event catalog, so it records only events from it. */
  readonly hasCatalog: boolean;
  readonly database: DatabaseHandle<any, any> | undefined;
  /** The values the service declared as `deps`, as they were: a file storage is not yet scoped to a tenant. `useDeps(service)` returns them. */
  readonly deps: Readonly<RawDeps<TDeps>>;
  /** Its own key-value storage, if it has one; else the app's serves it. */
  readonly storage: KeyValueStorage | undefined;
  /** Whether it has a `context` hook. */
  readonly hasContext: boolean;
  /** Whether it has an `identity` hook. */
  readonly hasIdentity: boolean;
  /** Register an action made elsewhere, such as a tool, to serve it over HTTP too. */
  action(action: AnyAction): this;
  /**
   * Declare an action on the service. Its `input` and `output` come from the
   * schemas, its error codes from `errors`, and `ctx` from the service.
   */
  action<
    TInput extends AnySchema | undefined = undefined,
    TOutput extends AnySchema | undefined = undefined,
    const TErrors extends ErrorDefinitions = {},
    A = never,
    E = never,
    R = never,
    RA = never,
    G extends Yielded = never,
    GA extends Yielded = never,
  >(
    config: AuthorizedActionConfig<
      TInput,
      TOutput,
      TErrors,
      TCtx,
      A,
      E,
      R,
      RA,
      G,
      GA
    > &
      ActionFeatures<TInput, TOutput, TCtx>,
  ): Action<
    TInput,
    TOutput,
    TErrors,
    A,
    R | RA | Effect.Services<G | GA> | TRequirement
  >;
  action<
    TInput extends AnySchema | undefined = undefined,
    TOutput extends AnySchema | undefined = undefined,
    const TErrors extends ErrorDefinitions = {},
    A = never,
    E = never,
    R = never,
    G extends Yielded = never,
  >(
    config: ActionConfig<TInput, TOutput, TErrors, TCtx, A, E, R, G> &
      ActionFeatures<TInput, TOutput, TCtx>,
  ): Action<TInput, TOutput, TErrors, A, R | Effect.Services<G> | TRequirement>;
  /**
   * Declare a webhook: a route a provider calls. `verify` checks the raw body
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
    const TErrors extends ErrorDefinitions = {},
    A = never,
    E = never,
    R = never,
    G extends Yielded = never,
  >(
    config: WebhookConfig<TInput, TErrors, TCtx, A, E, R, G>,
  ): Action<
    TInput,
    undefined,
    TErrors,
    A,
    R | Effect.Services<G> | TRequirement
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
    const TErrors extends ErrorDefinitions = {},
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
    const TErrors extends ErrorDefinitions = {},
    A = never,
    E = never,
    R = never,
    RA = never,
    G extends Yielded = never,
    GA extends Yielded = never,
  >(
    config: AuthorizedActionConfig<
      TInput,
      TOutput,
      TErrors,
      TCtx,
      A,
      E,
      R,
      RA,
      G,
      GA
    > &
      ToolOptions,
  ): Tool<
    TInput,
    TOutput,
    TErrors,
    A,
    R | RA | Effect.Services<G | GA> | TRequirement
  >;
  tool<
    TInput extends AnySchema | undefined = undefined,
    TOutput extends AnySchema | undefined = undefined,
    const TErrors extends ErrorDefinitions = {},
    A = never,
    E = never,
    R = never,
    G extends Yielded = never,
  >(
    config: ActionConfig<TInput, TOutput, TErrors, TCtx, A, E, R, G> &
      ToolOptions,
  ): Tool<TInput, TOutput, TErrors, A, R | Effect.Services<G> | TRequirement>;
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
    TRequirement
  >;
  getResource(name: string): AnyResource | undefined;
  listResources(): AnyResource[];
  /** Install a plugin. It returns the API the plugin contributed. */
  use<A>(plugin: ServicePlugin<this, A>): A;
  /** Builds the `ctx` of a call: the request fields, `db`, what `context` adds, then `user`. A `ctx` this service built is returned as it is. */
  resolveContext(call?: CallContext): Effect.Effect<TCtx, unknown, any>;
}

export type AnyService = Service<string, any, any, any>;

/**
 * Declare a service. Its name is its segment of every action route
 * (`/api/<name>/<action>`).
 *
 * @example
 * const pages = defineService("pages", {
 *   database,
 *   identity: ({ request }) => readUser(request),
 * });
 * export const getPage = pages.action({
 *   name: "get",
 *   method: "GET",
 *   input: Schema.Struct({ id: Schema.String }),
 *   output: Page,
 *   execute: ({ input, ctx, error }) =>
 *     Effect.gen(function* () {
 *       const [page] = yield* ctx.db.select().from(tables.pages).where(eq(tables.pages.id, input.id));
 *       return page ?? (yield* error.NOT_FOUND());
 *     }),
 * });
 */
export function defineService<
  const TName extends string,
  TDb = undefined,
  TExtra extends object = {},
  RC = never,
  TUser = NoIdentity,
  RI = never,
  TDeps extends object = {},
  const TEvents extends Record<string, AnySchema> = {},
  GC extends Yielded = never,
  GI extends Yielded = never,
>(
  name: TName,
  options: ServiceOptions<
    TDb,
    TExtra,
    RC,
    TUser,
    RI,
    TDeps,
    TEvents,
    GC,
    GI
  > = {},
): Service<
  TName,
  ServiceContext<TDb, TExtra, TUser, TDeps>,
  DbRequirement<TDb> | RC | RI | Effect.Services<GC | GI>,
  TDeps,
  TEvents
> {
  const actions = new Map<string, AnyAction>();
  const sockets = new Map<string, RegisteredSocket>();
  const rawSockets = new Map<string, RegisteredRawSocket>();
  const tools = new Map<string, AnyTool>();
  const resources = new Map<string, AnyResource>();
  const resolved = new WeakSet<object>();
  const { database } = options;
  // A generator hook runs as `Effect.fn("<service>.context")`.
  const context =
    options.context && handler(`${name}.context`, options.context);
  const identity =
    options.identity && handler(`${name}.identity`, options.identity);
  const deps = ownDeps(name, options.deps);
  const touch = () => getGlobalRegistry().touch();
  let events: Readonly<Record<string, EventRef>> = defineEvents(
    name,
    options.events ?? {},
  );
  const auditTable = auditTableOf(database);
  if (auditTable && !identity)
    throw new Error(
      `Service "${name}": its database holds an audit table, but the service declares no identity, so the log would not say who. Add identity: ({ request }) => Effect.succeed(user && { id: user.id }) to defineService("${name}", { ... }).`,
    );
  const resolveContext = (
    call?: CallContext,
    pluginDeps?: Readonly<Record<string, unknown>>,
  ) =>
    call && resolved.has(call)
      ? Effect.succeed(call)
      : Effect.gen(function* () {
          const db = database && (yield* database.Database);
          // Always this service's own deps, never the caller's; a test may replace some.
          const own = withOverride(pluginDeps ?? deps, depsOverride(call));
          const ctx: Record<string, any> = {
            ...baseContext(call),
            ...(database && { db }),
            deps: own,
            user: call?.user ?? null,
          };
          carryClientRequest(ctx, call);
          if (context) Object.assign(ctx, yield* context(ctx as any));
          if (identity) ctx.user = (yield* identity(ctx as any)) ?? null;
          // The hooks saw the deps as declared; the action sees files scoped to the caller's tenant.
          ctx.deps = scopeFiles(own, ctx, name);
          resolved.add(ctx);
          if (auditTable) bindAuditTarget(ctx, name, auditTable);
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
    deps,
    storage: options.storage,
    hasContext: context !== undefined,
    hasIdentity: identity !== undefined,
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
      const socket = defineServiceSocket(name, config, (request) =>
        resolveContext({ request }),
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
      const socket: RegisteredRawSocket = defineRawSocket(
        name,
        config,
        (request) => resolveContext({ request }, socket.deps),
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
