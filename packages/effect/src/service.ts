import { Effect } from "effect";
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
import { DuplicateNameError } from "./errors";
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
  bindTool,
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
interface NoIdentity {
  readonly "~brick/noIdentity": true;
}
type UserOf<TExtra, TUser> = [TUser] extends [NoIdentity]
  ? TExtra extends { user: infer U }
    ? U
    : null
  : NonNullable<TUser> | null;

/** The `ctx` of an action: the request fields, `db` when the service has a database, what `context` adds, and `user`. */
export type ServiceContext<TDb, TExtra, TUser> = BaseContext &
  DbPart<TDb> &
  Omit<TExtra, "user"> & { user: UserOf<TExtra, TUser> };

export interface ServiceOptions<TDb, TExtra, RC, TUser, RI> {
  /** From `defineDatabase`. `ctx.db` is its database. */
  readonly database?: DatabaseHandle<TDb, any>;
  /** Adds fields, such as the request's session, to the `ctx` of every action. It sees the request and `db`. */
  readonly context?: (
    ctx: BaseContext & DbPart<TDb>,
  ) => Effect.Effect<TExtra, any, RC>;
  /** Who the caller is: the user, or `null`. It becomes `ctx.user`. It sees what `context` added. */
  readonly identity?: (
    ctx: BaseContext & DbPart<TDb> & TExtra,
  ) => Effect.Effect<TUser, any, RI>;
}

/** A named group of actions that share a database, a context and an identity. */
export interface Service<TName extends string, TCtx, TRequirement> {
  readonly name: TName;
  readonly database: DatabaseHandle<any, any> | undefined;
  /** Whether it has a `context` hook. */
  readonly hasContext: boolean;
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
  >(
    config: AuthorizedActionConfig<TInput, TOutput, TErrors, TCtx, A, E, R, RA>,
  ): Action<TInput, TOutput, TErrors, A, R | RA | TRequirement>;
  action<
    TInput extends AnySchema | undefined = undefined,
    TOutput extends AnySchema | undefined = undefined,
    const TErrors extends ErrorDefinitions = {},
    A = never,
    E = never,
    R = never,
  >(
    config: ActionConfig<TInput, TOutput, TErrors, TCtx, A, E, R>,
  ): Action<TInput, TOutput, TErrors, A, R | TRequirement>;
  getAction(name: string): AnyAction | undefined;
  listActions(): AnyAction[];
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
  >(
    config: AuthorizedActionConfig<
      TInput,
      TOutput,
      TErrors,
      TCtx,
      A,
      E,
      R,
      RA
    > &
      ToolOptions,
  ): Tool<TInput, TOutput, TErrors, A, R | RA | TRequirement>;
  tool<
    TInput extends AnySchema | undefined = undefined,
    TOutput extends AnySchema | undefined = undefined,
    const TErrors extends ErrorDefinitions = {},
    A = never,
    E = never,
    R = never,
  >(
    config: ActionConfig<TInput, TOutput, TErrors, TCtx, A, E, R> & ToolOptions,
  ): Tool<TInput, TOutput, TErrors, A, R | TRequirement>;
  /** Register a tool made with `defineTool`. */
  tool(tool: AnyTool): this;
  getTool(name: string): AnyTool | undefined;
  listTools(): AnyTool[];
  /** Declare a resource: a table and its entity, which plugins extend with `use`. */
  resource<TTable, const O extends ResourceTypeOptions>(
    config: ResourceConfig<TTable> &
      O &
      Record<Exclude<keyof O, keyof ResourceConfig>, never>,
  ): Resource<TTable, TCtx, ResourceIdentity<TTable, O>>;
  getResource(name: string): AnyResource | undefined;
  listResources(): AnyResource[];
  /** Install a plugin. It returns the API the plugin contributed. */
  use<A>(plugin: ServicePlugin<this, A>): A;
  /** Builds the `ctx` of a call: the request fields, `db`, what `context` adds, then `user`. A `ctx` this service built is returned as it is. */
  resolveContext(call?: CallContext): Effect.Effect<TCtx, unknown, any>;
}

export type AnyService = Service<string, any, any>;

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
>(
  name: TName,
  options: ServiceOptions<TDb, TExtra, RC, TUser, RI> = {},
): Service<
  TName,
  ServiceContext<TDb, TExtra, TUser>,
  DbRequirement<TDb> | RC | RI
> {
  const actions = new Map<string, AnyAction>();
  const tools = new Map<string, AnyTool>();
  const resources = new Map<string, AnyResource>();
  const resolved = new WeakSet<object>();
  const { database, context, identity } = options;
  const resolveContext = (call?: CallContext) =>
    call && resolved.has(call)
      ? Effect.succeed(call)
      : Effect.gen(function* () {
          const db = database && (yield* database.Database);
          const ctx: Record<string, any> = {
            ...baseContext(call),
            ...(database && { db }),
            user: call?.user ?? null,
          };
          if (context) Object.assign(ctx, yield* context(ctx as any));
          if (identity) ctx.user = (yield* identity(ctx as any)) ?? null;
          resolved.add(ctx);
          return ctx;
        });
  const service = {
    name,
    database,
    hasContext: context !== undefined,
    action(config: any) {
      const existing = typeof config.run === "function";
      const previous = actions.get(config.name);
      if (previous && !(existing && previous === config))
        throw new DuplicateNameError(
          `Brick: duplicate action "${config.name}" in service "${name}"`,
        );
      const action = existing ? config : createAction(service, config);
      if (isTool(action)) bindTool(action, service);
      actions.set(config.name, action);
      return existing ? service : action;
    },
    getAction: (actionName: string) => actions.get(actionName),
    listActions: () => [...actions.values()],
    tool(config: any) {
      const existing = isTool(config);
      const tool: AnyTool = existing ? config : defineTool(config);
      const previous = tools.get(tool.name);
      if (previous && previous !== tool)
        throw new DuplicateNameError(
          `Brick: duplicate tool "${tool.name}" in service "${name}"`,
        );
      bindTool(tool, service);
      if (tool.config.http) service.action(tool);
      tools.set(tool.name, tool);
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
      return resource;
    },
    getResource: (resourceName: string) => resources.get(resourceName),
    listResources: () => [...resources.values()],
    use: (plugin: ServicePlugin<any, any>) =>
      installPlugin(service as any, undefined, plugin),
    resolveContext,
  };
  setInternals(service, {
    snapshot() {
      const maps = [actions, tools, resources] as Map<unknown, unknown>[];
      const saved = maps.map((map) => new Map(map));
      const tables = database && new Set(Object.keys(database.tables));
      const properties = new Map(
        [...resources.values()].map((item) => [
          item,
          Object.getOwnPropertyDescriptors(item),
        ]),
      );
      return () => {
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
      };
    },
  });
  return service as any;
}
