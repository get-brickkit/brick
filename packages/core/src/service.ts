import type { TSchema } from "@sinclair/typebox";
import { installPlugin, isInstallingPlugin } from "./plugin";
import type { ServicePlugin } from "./plugin-types";
import type { BunSQLiteDatabase } from "./db/sqlite";
import type {
  Service,
  ServiceOptions,
  Action,
  Tool,
  ActionErrorDefinition,
  ServiceSchema,
  BaseContext,
  Resource,
  PreparationContribution,
} from "./types";
import { DuplicateNameError } from "./types";
import { defineTool, isTool } from "./tool";
import { defineAction } from "./action";
import { sensitivity } from "./sensitive";
import { claimName, definitionSite } from "./definition-site";
import { getGlobalRegistry } from "./registry";
import { getTableName, isDatabaseHandle, type DatabaseHandle } from "./db";
import { checkRecordAccess, defineResource } from "./resource";
import { actionMeta } from "./action-meta";
import { actionOwners } from "./routes";
import type { ServicePort } from "./service-port";
import { isOutboxTable, type OutboxTable } from "./events/outbox";
import { isScheduleTable, type ScheduleTable } from "./schedules/table";
import type { ServiceEvents } from "./events/types";
import {
  checkEvent,
  eventRefs,
  type EventCatalog,
  type EventRef,
} from "./events/catalog";
import { getActionAccess } from "./access";
import { pluginOwner } from "./plugin-tables";
import {
  baseContext,
  markResolved,
  pickContextEnvelope,
  resolvedDeps,
} from "./context";
import { freezeAsBuiltDeps, depsOverride } from "./deps";
import { hasFilesView, scopeFiles, type CallDeps } from "./file-storage";
import { checkRateLimits, rateLimitsOf } from "./rate-limit";
import {
  auditStage,
  inlineAudit,
  isAuditTable,
  recordInline,
  type AuditTable,
} from "./audit";
import { addHostHooks } from "./plugin-hooks";
import { hasIdentity } from "./identity";
import { settle } from "./effect";
import {
  checkWebhook,
  defineWebhookMeta,
  isWebhook,
  webhookOf,
} from "./webhook";
import type { NamedService } from "./rpc";
import { defineServiceSocket } from "./socket";
import {
  defineRawSocket,
  type RawSocketConfig,
  type RawSocketHandle,
  type RawSocketMessage,
  type RegisteredRawSocket,
} from "./raw-socket";
import type {
  BrickSocketConfig,
  BrickSocketHandle,
  SocketPayloads,
  SocketSchemas,
  RegisteredSocket,
} from "./socket-types";

// The public overloads of `action`, `tool` and `resource`; the class implements them once, untyped.
// Safe: the interface only adds signatures of methods the class defines.
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging
export interface ServiceImpl<
  TDb = BunSQLiteDatabase<Record<string, unknown>>,
  TServiceContext extends Record<string, any> = Record<string, any>,
> extends Pick<
  Service<TDb, TServiceContext>,
  "action" | "tool" | "resource" | "webhook"
> {}
export class ServiceImpl<
  TDb = BunSQLiteDatabase<Record<string, unknown>>,
  TServiceContext extends Record<string, any> = Record<string, any>,
> implements ServicePort<TDb, TServiceContext> {
  readonly name: string;
  readonly options: ServiceOptions<TServiceContext, TDb>;
  private readonly actions = new Map<string, Action<any, any, any, any>>();
  private readonly tools = new Map<string, Tool<any, any, any, any>>();
  readonly tables = new Map<string, any>();
  private readonly sockets = new Map<string, RegisteredSocket>();
  private readonly rawSockets = new Map<string, RegisteredRawSocket>();
  private readonly resources = new Map<
    string,
    Resource<any, BaseContext<TDb> & TServiceContext>
  >();
  private readonly preparations = new Map<string, PreparationContribution>();
  /** Where each `kind:name` was defined, to reject duplicates from another file. */
  private readonly sites = new Map<string, string | undefined>();
  private database?: DatabaseHandle<TDb>;
  private auditTable?: AuditTable;
  private auditHooked = false;
  private _isBuilt = false;
  private _events: Readonly<Record<string, EventRef>>;
  /** What a write needs to record events. Set by `brick({ events })`. */
  recorder?: ServiceEvents;
  readonly deps: Readonly<Record<string, unknown>>;

  constructor(
    name: string,
    options: ServiceOptions<TServiceContext, TDb> = {},
  ) {
    this.name = name;
    this.options = options;
    this.deps = ownDeps(name, options.deps);
    this._events = eventRefs(name, options.events);
    for (const key of Object.keys(this._events)) this.claim("event", key);
    if (options.database !== undefined && !isDatabaseHandle(options.database)) {
      throw new Error("Service database must be created with defineDatabase()");
    }
    this.database = options.database;
    this.watchAudit();
  }

  private watchAudit(): void {
    this.auditTable = Object.values(this.database?.tables ?? {}).find(
      isAuditTable,
    );
    if (!this.auditTable || this.auditHooked) return;
    this.auditHooked = true;
    const record = (
      operation: "create" | "update" | "delete",
      { ctx, tx, resource, row, id }: any,
    ) => {
      const audit = inlineAudit();
      return (
        audit &&
        recordInline(audit, tx, ctx, {
          action: `${resource.name}.${operation}`,
          resource: resource.name,
          recordId: row ? row[resource.idField] : id,
        })
      );
    };
    addHostHooks(this, {
      afterCreate: [(args) => record("create", args)],
      afterUpdate: [(args) => record("update", args)],
      afterDelete: [(args) => record("delete", args)],
    });
  }

  /** The declared events: `service.events.<name>`. */
  get events(): Readonly<Record<string, EventRef>> {
    return this._events;
  }

  use<A>(plugin: ServicePlugin<this, A>): A {
    return installPlugin(this, undefined, plugin) as A;
  }

  get db(): TDb | undefined {
    return this.getDb();
  }

  get isBuilt(): boolean {
    return this._isBuilt;
  }

  /** Every definition change passes here, so cached architecture and OpenAPI are rebuilt. */
  touch(): void {
    getGlobalRegistry().touch();
  }

  snapshot(): () => void {
    const maps = [
      this.actions,
      this.tools,
      this.tables,
      this.sockets,
      this.rawSockets,
      this.resources,
      this.preparations,
      this.sites,
    ] as Map<unknown, unknown>[];
    const saved = maps.map((map) => new Map(map));
    const events = this._events;
    const properties = new Map(
      [...this.resources.values()].map((item) => [
        item,
        Object.getOwnPropertyDescriptors(item),
      ]),
    );
    return () => {
      maps.forEach((map, index) => {
        map.clear();
        for (const [key, value] of saved[index]!) map.set(key, value);
      });
      this._events = events;
      for (const [item, own] of properties) {
        for (const key of Reflect.ownKeys(item))
          if (!Object.hasOwn(own, key)) Reflect.deleteProperty(item, key);
        Object.defineProperties(item, own);
      }
      this.touch();
    };
  }

  addEvents(refs: Readonly<Record<string, EventRef>>): void {
    this._events = Object.freeze({ ...this._events, ...refs });
    this.touch();
  }

  /**
   * Closes declarations after plugins have registered their actions and preparations.
   */
  build(): this {
    if (isInstallingPlugin(this))
      throw new Error("Cannot build a service during plugin setup");
    if (this._isBuilt) return this;
    for (const action of this.actions.values()) {
      const info = actionMeta(action).resourceAction;
      const resource = info?.record && this.resources.get(info.resource);
      if (resource) checkRecordAccess(resource, info);
    }
    for (const action of [...this.actions.values(), ...this.tools.values()]) {
      const deps = actionMeta(action).deps?.values ?? this.deps;
      if (webhookOf(action)) checkWebhook(this, action, deps);
      else checkRateLimits(this, action, deps);
    }
    if (this.auditTable && !hasIdentity(this))
      throw new Error(
        `Service "${this.name}": its database holds an audit table, but the service declares no identity, so the log would not say who. Add identity: (ctx) => ctx.user && { id: ctx.user.id } to defineService("${this.name}", { ... }).`,
      );
    this._isBuilt = true;
    return this;
  }

  private claim(kind: string, name: string): void {
    claimName(
      this.sites,
      `${kind} "${name}" in service "${this.name}"`,
      `${kind}:${name}`,
      definitionSite(),
    );
  }

  contributePreparation(contribution: PreparationContribution): void {
    if (this._isBuilt)
      throw new Error("Preparations must be registered before service build");
    if (this.preparations.has(contribution.name))
      throw new Error(`Duplicate preparation '${contribution.name}'`);
    this.preparations.set(contribution.name, contribution);
    this.touch();
  }

  listPreparations(): PreparationContribution[] {
    return [...this.preparations.values()];
  }
  prepareContributions(): void {
    for (const contribution of this.preparations.values())
      contribution.prepare();
  }

  registerTable(table: any): this {
    this.tables.set(getTableName(table), table);
    this.touch();
    return this;
  }

  resource(config: any): any {
    if (this._isBuilt)
      throw new Error("Resources must be registered before service build");
    this.claim("resource", config.name);
    const resourceInstance = defineResource(this, config);
    this.resources.set(resourceInstance.name, resourceInstance as any);
    this.touch();
    return resourceInstance;
  }

  getResource(
    name: string,
  ): Resource<any, BaseContext<TDb> & TServiceContext> | undefined {
    return this.resources.get(name);
  }

  listResources(): Resource<any, BaseContext<TDb> & TServiceContext>[] {
    return Array.from(this.resources.values());
  }

  action(actionOrConfig: any): any {
    const isActionFunction =
      typeof actionOrConfig === "function" && "config" in actionOrConfig;
    if (!isActionFunction) sensitivity(actionOrConfig, this.name);
    const actionInstance: Action<any, any, any, any> = isActionFunction
      ? actionOrConfig
      : defineAction(actionOrConfig);

    const previous = this.actions.get(actionInstance.name);
    if (previous !== actionInstance) this.claim("action", actionInstance.name);
    if (previous && isWebhook(previous) !== isWebhook(actionInstance))
      throw new DuplicateNameError(
        `Service '${this.name}': "${actionInstance.name}" is defined both as a webhook and as an action. Give one of them another name: an action of the same name would answer in place of the webhook, without its check.`,
      );
    if (isTool(actionInstance)) actionInstance.config.http = true;
    actionInstance.serviceName = this.name;
    actionMeta(actionInstance).service = this;
    this.actions.set(actionInstance.name, actionInstance);
    this.touch();
    return isActionFunction ? this : actionInstance;
  }

  webhook(config: any): any {
    const webhook = defineWebhookMeta(this.name, config);
    const {
      verify: _verify,
      eventId: _eventId,
      replay: _replay,
      maxBodyBytes: _maxBodyBytes,
      ...action
    } = config;
    const instance = defineAction({
      ...action,
      method: config.method ?? "POST",
    });
    actionMeta(instance).webhook = webhook;
    this.action(instance);
    return instance;
  }

  tool(toolOrConfig: any): any {
    const existing = isTool(toolOrConfig);
    if (!existing) sensitivity(toolOrConfig, this.name);
    const tool = existing ? toolOrConfig : defineTool(toolOrConfig);
    this.claim("tool", tool.name);
    tool.serviceName = this.name;
    actionMeta(tool).service = this;
    this.tools.set(tool.name, tool);
    if (tool.config.http) this.action(tool);
    this.touch();
    return existing ? this : tool;
  }

  getTool(name: string): Tool<any, any, any, any> | undefined {
    return this.tools.get(name);
  }

  socket<
    const I extends SocketSchemas,
    const O extends SocketSchemas,
    const E extends Record<string, ActionErrorDefinition> = {},
  >(
    config: BrickSocketConfig<I, O, BaseContext<TDb> & TServiceContext, E>,
  ): BrickSocketHandle<SocketPayloads<O>> {
    if (this._isBuilt)
      throw new Error("Sockets must be declared before service build");
    this.claim("socket", config.name);
    const socket: RegisteredSocket = defineServiceSocket(
      this.name,
      config,
      (request) => resolveServiceContext(this, { request }, socket.deps),
    );
    this.sockets.set(config.name, socket);
    this.touch();
    return socket.handle;
  }

  listSockets(): RegisteredSocket[] {
    return [...this.sockets.values()];
  }

  rawSocket<
    const Schema extends TSchema | undefined = undefined,
    Parsed = never,
    State = {},
  >(
    config: RawSocketConfig<
      BaseContext<TDb> & TServiceContext,
      State,
      RawSocketMessage<Schema, Parsed>,
      Schema,
      Parsed
    >,
  ): RawSocketHandle {
    if (this._isBuilt)
      throw new Error("Sockets must be declared before service build");
    this.claim("socket", config.name);
    const socket: RegisteredRawSocket = defineRawSocket(config, (request) =>
      resolveServiceContext(this, { request }, socket.deps),
    );
    this.rawSockets.set(config.name, socket);
    this.touch();
    return socket.handle;
  }

  listRawSockets(): RegisteredRawSocket[] {
    return [...this.rawSockets.values()];
  }

  listTools(): Tool<any, any, any, any>[] {
    return Array.from(this.tools.values());
  }

  getAction(name: string): Action<any, any, any, any> | undefined {
    return this.actions.get(name);
  }

  listActions(): Action<any, any, any, any>[] {
    return Array.from(new Set(this.actions.values()));
  }

  getDb(): TDb | undefined {
    return this.database?.getDb();
  }

  /** The handle from `defineDatabase`, without connecting. */
  getDatabaseHandle(): DatabaseHandle<TDb> | undefined {
    return this.database;
  }

  getOutbox(): OutboxTable | undefined {
    return Object.values(this.database?.tables ?? {}).find(isOutboxTable);
  }

  getScheduleTable(): ScheduleTable | undefined {
    return Object.values(this.database?.tables ?? {}).find(isScheduleTable);
  }

  getAuditTable(): AuditTable | undefined {
    return this.auditTable;
  }

  setRecorder(recorder: ServiceEvents | undefined): void {
    this.recorder = recorder;
  }

  get hasCatalog(): boolean {
    return this.options.events !== undefined;
  }

  /** @throws When the event is not in the catalog or its payload does not match. */
  checkEvent(name: string, payload: unknown): void {
    checkEvent(this, name, payload);
  }

  setDb(database: DatabaseHandle<TDb>): void {
    if (!isDatabaseHandle(database))
      throw new Error("Use defineDatabase() to set a service database");
    this.database = database;
    this.watchAudit();
    this.touch();
  }

  /**
   * Resolves the complete service execution context once per incoming request.
   * Merges framework BaseContext with the service's custom context hook.
   * Always rebuilds context for this service to prevent caller context from overriding.
   */
  resolveContext(
    callCtx?: Partial<BaseContext<TDb> & TServiceContext>,
    pluginDeps?: Readonly<Record<string, unknown>>,
  ): Promise<BaseContext<TDb> & TServiceContext> {
    return resolveServiceContext(this, callCtx, pluginDeps);
  }

  introspect(): ServiceSchema {
    const databaseConfig = this.database
      ? {
          name: this.database.name,
          engine: this.database.engine,
          tables: Object.keys(this.database.tables),
          ...pluginTables(this.database.tables),
        }
      : undefined;
    // The schema is data. A function among the options (such as `context`)
    // cannot cross to the dev dashboard: structured clone
    // refuses the whole architecture. JSON keeps the data and drops the rest.
    const {
      database: _database,
      events: _events,
      deps: _deps,
      ...config
    } = this.options;
    const options: ServiceSchema["options"] = JSON.parse(
      JSON.stringify(config),
    );
    return {
      name: this.name,
      options,
      hasDatabase: Boolean(this.database),
      sockets: this.listSockets().map((socket) => socket.schema),
      databaseConfig,
      actions: this.listActions().map((act) => {
        const access = getActionAccess(act);
        return {
          name: act.name,
          serviceName: this.name,
          ...actionOwners(act),
          description: act.config.description,
          inputSchema: act.config.input,
          outputSchema: act.config.output,
          hasAuthorize: access.hasAuthorize,
          hasScope: access.hasScope,
          accessPolicy: access.policy,
          errors: act.config.errors,
          ...(auditStage(this as ServicePort<any, any>, act) && {
            audited: true,
          }),
          ...(rateLimitsOf(act.config) && {
            rateLimit: rateLimitsOf(act.config)!.map(({ max, windowMs }) => ({
              max,
              windowMs,
            })),
          }),
          ...(webhookOf(act) && { webhook: true as const }),
          emits: act.config.emits,
          tags: act.config.tags,
        };
      }),
      tools: this.listTools().map((tool) => ({ name: tool.name })),
      ...(this.hasCatalog || Object.keys(this.events).length
        ? {
            events: Object.values(this.events).map((ref) => ({
              name: ref.name,
              schema: JSON.parse(JSON.stringify(ref.schema)),
              ...(ref.plugin ? { plugin: ref.plugin } : {}),
            })),
          }
        : {}),
      resources: this.listResources().map((res) => ({
        name: res.name,
      })),
    };
  }
}

/** `plugins`: which plugin owns each table it contributed, by table key. */
function pluginTables(tables: Record<string, unknown>) {
  const owners = Object.entries(tables).flatMap(([key, table]) => {
    const plugin = pluginOwner(table);
    return plugin ? [[key, plugin] as const] : [];
  });
  return owners.length ? { plugins: Object.fromEntries(owners) } : {};
}

function isPlainObject(value: unknown): value is object {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownDeps(service: string, deps: unknown = {}) {
  if (!isPlainObject(deps))
    throw new Error(
      `Service "${service}": deps must be a plain object of values by name, such as { carrier: createCarrier() }`,
    );
  const snapshot: Record<string, unknown> = { ...deps };
  for (const [name, value] of Object.entries(snapshot))
    if (value === undefined)
      throw new Error(
        `Service "${service}": dep "${name}" is undefined; pass a value or leave it out`,
      );
  return freezeAsBuiltDeps(snapshot);
}

function withOverride(
  deps: Readonly<Record<string, unknown>>,
  override: Record<string, unknown> | undefined,
) {
  return freezeAsBuiltDeps({ ...deps, ...override });
}

function frameworkDeps(
  service: { deps: Readonly<Record<string, unknown>> },
  override: Record<string, unknown> | undefined,
  pluginDeps: Readonly<Record<string, unknown>> | undefined,
) {
  return override && !pluginDeps
    ? withOverride(service.deps, override)
    : service.deps;
}

const alreadyHoldsDeps = (ctx: { deps?: unknown }, deps: object) =>
  ctx.deps === deps || hasFilesView(ctx, deps);

/**
 * The context of a call to one of the service's actions or sockets. The one
 * rule for which deps it sees: those of the plugin install that created the
 * action or socket (`pluginDeps`), else the service's own. The service's
 * `context` hook always sees the service's own.
 */
async function resolveServiceContext<
  TDb,
  TServiceContext extends Record<string, any>,
>(
  service: ServiceImpl<TDb, TServiceContext>,
  callCtx?: Partial<BaseContext<TDb>> & { user?: unknown },
  pluginDeps?: Readonly<Record<string, unknown>>,
): Promise<BaseContext<TDb> & TServiceContext> {
  // Only a context this service resolved itself is accepted as it is.
  const ownDeps = resolvedDeps(callCtx, service);
  if (ownDeps) {
    const deps = pluginDeps ?? ownDeps;
    if (alreadyHoldsDeps(callCtx as { deps?: unknown }, deps))
      return callCtx as BaseContext<TDb> & TServiceContext;
    const ctx: any = { ...callCtx };
    ctx.deps = scopeFiles(deps, ctx);
    return ctx;
  }
  const override = depsOverride(callCtx);
  const framework = baseContext({
    request: callCtx?.request,
    // Always this service's own database, never the caller's.
    db: service.getDb(),
    logger: callCtx?.logger,
    traceId: callCtx?.traceId,
    requestId: callCtx?.requestId,
    services: callCtx?.services,
    metadata: callCtx?.metadata,
    dashboard: callCtx?.dashboard,
    deps: frameworkDeps(service, override, pluginDeps),
  });
  const fullBaseCtx = {
    ...framework,
    ...pickContextEnvelope(callCtx),
  };

  const resolvedExtra = service.options.context
    ? await settle(service.options.context(fullBaseCtx), true)
    : {};
  const finalCtx: any = {
    ...fullBaseCtx,
    ...resolvedExtra,
    deps: pluginDeps
      ? override
        ? withOverride(pluginDeps, override)
        : pluginDeps
      : framework.deps,
  };
  markResolved(finalCtx, service, framework.deps);
  finalCtx.deps = scopeFiles(finalCtx.deps, finalCtx);
  return finalCtx;
}

/**
 * Declare a service: a named group of actions, tools, and resources with its own
 * database and request context. It is registered globally, so `brick()`, the
 * OpenAPI generator, and `useService` find it by name.
 *
 * Add actions with `service.action(...)`, tools with `service.tool(...)`,
 * resources with `service.resource(...)`, and plugins with `service.use(...)`.
 *
 * @param name - Unique name. It is the service's segment of every action route
 * (`/api/<name>/<action>`) and appears in OpenAPI and the dashboard. Defining it
 * again from the same file (a dev reload) replaces it; from another file throws.
 * @param options - `database` (a handle from `defineDatabase`), `deps` (the
 * values the service's code uses, such as clients, read as `ctx.deps`),
 * `context` (adds fields such as the signed-in user to every action's `ctx`),
 * `identity` (who the caller is and their tenant, from that `ctx`, for the
 * features that need it),
 * `events` (the event catalog: a payload schema per event name, recorded as
 * `<service>.<name>` and offered as `service.events.<name>`).
 * @returns The service.
 * @example
 * import { defineDatabase, defineService, t } from "@brickkit/core";
 *
 * const database = defineDatabase({ tables: { pages } });
 *
 * export const pagesService = defineService("pages", {
 *   database,
 *   // Added to `ctx` in every action of this service.
 *   context: async ({ request }) => ({ user: await readUser(request) }),
 * });
 *
 * pagesService.action({
 *   name: "list",
 *   input: t.Object({ limit: t.Optional(t.Number()) }),
 *   output: t.Array(t.Object({ id: t.String(), title: t.String() })),
 *   execute: ({ input, ctx }) =>
 *     ctx.db.select().from(pages).limit(input.limit ?? 20),
 * });
 */
export function defineService<
  TDb = BunSQLiteDatabase<Record<string, unknown>>,
  TServiceContext extends Record<string, any> = Record<string, any>,
  const TEvents extends EventCatalog = {},
  const TName extends string = string,
  TDeps extends object = {},
>(
  name: TName,
  options?: ServiceOptions<TServiceContext, TDb, TDeps> & {
    events?: TEvents;
  },
): Service<
  TDb,
  [keyof TDeps] extends [never]
    ? TServiceContext
    : TServiceContext & { deps: CallDeps<TDeps> },
  TEvents
> &
  NamedService<TName> {
  const service = new ServiceImpl<TDb, TServiceContext>(
    name,
    options as ServiceOptions<TServiceContext, TDb>,
  );
  getGlobalRegistry().register(service as any);
  return service as any;
}
