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
import { defineServiceSocket } from "./socket";
import type {
  BrickSocketHandle,
  RegisteredSocket,
  SocketConfig,
  SocketPayloads,
  SocketSchemas,
} from "./socket-types";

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
  /** Builds the `ctx` of a call: the request fields, `db`, what `context` adds, then `user`. A `ctx` this service built is returned as it is. */
  resolveContext(call?: CallContext): Effect.Effect<unknown, unknown, any>;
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
  const sockets = new Map<string, RegisteredSocket>();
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
      if (actions.has(config.name))
        throw new DuplicateNameError(
          `Brick: duplicate action "${config.name}" in service "${name}"`,
        );
      const action = createAction(service, config);
      actions.set(config.name, action);
      return action;
    },
    getAction: (actionName: string) => actions.get(actionName),
    listActions: () => [...actions.values()],
    socket(config: SocketConfig<any, any, any, any>) {
      if (sockets.has(config.name))
        throw new DuplicateNameError(
          `Brick: duplicate socket "${config.name}" in service "${name}"`,
        );
      const socket = defineServiceSocket(name, config, (request) =>
        resolveContext({ request }),
      );
      sockets.set(config.name, socket);
      return socket.handle;
    },
    listSockets: () => [...sockets.values()],
    resolveContext,
  };
  return service as any;
}
