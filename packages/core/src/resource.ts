import {
  refuseIgnored,
  refuseIgnoredIn,
  refuseInherited,
  type Guarded,
  type Ignored,
} from "./guard";
import type { ErrorCheck, ErrorClasses, StandardError } from "./errors";
import {
  and,
  eq,
  getTableColumns,
  inArray,
  type Column,
  type SQL,
  type Table,
} from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import {
  type Action,
  type AnyAction,
  type AnySchema,
  type HttpMethod,
  type InputOf,
  type ResultOf,
} from "./action";
import { actionMeta } from "./action-meta";
import {
  handler,
  type AnyHandled,
  type Handled,
  type Yielded,
} from "./handler";
import {
  inlineAuditOptions,
  isAuditTable,
  isInlineAudit,
  recordInline,
} from "./audit";
import type { AuditOptions } from "./audit";
import { encodePayload, type EventRef } from "./events/catalog";
import { crudEventSource } from "./events/catalog";
import { API_WITHOUT_LISTENERS, Events } from "./events/hub";
import { ProcessRole } from "./role";
import type { PayloadOf } from "./events/listener";
import { runInTransaction } from "./events/transaction";
import { columnValue, idSchema as columnIdSchema } from "./crud/codec";
import { DuplicateNameError, NotFound } from "./errors";
import { installPlugin, segmentClaimant } from "./plugin";
import type { ResourcePlugin } from "./plugin";
import type { ResourcePluginAPI } from "./plugin-types";
import type { RateLimits } from "./rate-limit";
import { kebabCase } from "./routes";
import type { Reveal } from "./sensitive";
import type { AnyService, Service } from "./service";
import { useFeature } from "./features";

/** A child table: rows that belong to one row of their resource. */
export interface ResourceChild<TTable = any> {
  table: TTable;
  /** The child's column that holds the parent row's id. */
  parent: Column;
  /** The child's id column. Defaults to its single primary key. */
  id?: Column;
}

/** The declaration of a resource: a table and its entity. */
export interface ResourceConfig<TTable = any> {
  /** Its route segment: `/api/<service>/<name>`, and the prefix of the actions plugins add (`<name>.list`). */
  name: string;
  table: TTable;
  /** The id column (default: the table's single primary key). */
  id?: Column;
  /**
   * Child tables of this resource, by name. A command can load them with its
   * row (`load: { children: ["items"] }`) and insert, update and delete their
   * rows in the same transaction.
   */
  children?: Record<string, ResourceChild>;
}

/** The part of a `ResourceConfig` the resource's type depends on. */
export type ResourceTypeOptions = Pick<
  ResourceConfig,
  "name" | "id" | "children"
>;

export type PrimaryColumn<T> = T extends { _: { columns: infer C } }
  ? {
      [K in keyof C]: C[K] extends { _: { isPrimaryKey: true } } ? C[K] : never;
    }[keyof C]
  : Column;
export type ResourceIdentity<T, O> = O & {
  id: O extends { id: infer I extends Column } ? I : PrimaryColumn<T>;
};

type RowOf<T> = T extends { $inferSelect: infer S } ? S : any;
type InsertOf<T> = T extends { $inferInsert: infer S } ? S : any;

/**
 * Which rows a record action may load when its resource has no `crud`:
 * `"public"` loads any row by id, `scope` adds a SQL condition (such as the
 * caller's tenant). It applies whatever `crud` the resource has.
 */
export type ResourceActionAccess<TCtx = any> =
  | "public"
  | ({
      scope: (args: { ctx: TCtx }) => AnyHandled<SQL | undefined>;
    } & Ignored<"recordAccess">);

/** A record action's input: its own fields and the `id` from the path. */
export type ResourceActionInput<
  TIn extends AnySchema | undefined,
  TRecord extends boolean,
> = TRecord extends true
  ? (TIn extends AnySchema ? TIn["Type"] : {}) & { id: string | number }
  : InputOf<TIn>;

type IdField = { readonly id: Schema.Codec<string | number> };
/** The schema of a record action's input: its own, with the `id`. */
export type WithId<TIn> =
  TIn extends Schema.Struct<infer F>
    ? Schema.Struct<F & IdField>
    : Schema.Struct<IdField>;
type ActionInputSchema<
  TIn extends AnySchema | undefined,
  TRecord extends boolean,
> = TRecord extends true ? WithId<TIn> : TIn;

/** `resource.action(config)`: an action owned by a resource. */
export interface ResourceActionConfig<
  TIn extends AnySchema | undefined,
  TOut extends AnySchema | undefined,
  TErrors extends ErrorClasses,
  TCtx,
  TRow,
  TRecord extends boolean,
  A,
  E,
  R,
  RA,
  G extends Yielded = never,
  GA extends Yielded = never,
  EG = never,
> {
  readonly name: string;
  readonly description?: string;
  /** POST unless set. GET and DELETE read their input from the query string. */
  readonly method?: HttpMethod;
  /** Under the resource's route. A record action's path needs `:id`. */
  readonly path?: string;
  readonly tags?: readonly string[];
  readonly input?: TIn;
  readonly output?: TOut;
  readonly errors?: TErrors;
  /** Rejects an extra key at the root of the input (the default); `false` drops it, `"deep"` rejects at every depth. */
  readonly strict?: boolean | "deep";
  /** The status of a successful call: 200 unless set. A 2xx. */
  readonly status?: number;
  readonly dashboard?: boolean;
  /**
   * `true` makes it a record action at `/:id/<name>`: `id` joins the input,
   * the row loads through its `access`, and a missing or hidden row answers
   * 404 before `execute` runs.
   */
  readonly record?: TRecord;
  /** For a record action: which rows it may load. */
  readonly access?: ResourceActionAccess<TCtx>;
  readonly rateLimit?: RateLimits<ResourceActionInput<TIn, TRecord>, TCtx>;
  readonly reveal?: Reveal<ResourceActionInput<TIn, TRecord>, TCtx>;
  /**
   * Recorded in the audit log, with the resource and, for a record action, the
   * `id`, when the service has an audit table and the action's HTTP method is
   * not `GET`. `false` leaves it out.
   */
  readonly audit?:
    | false
    | AuditOptions<
        ResourceActionInput<TIn, TRecord>,
        TOut extends AnySchema ? TOut["Type"] : any
      >;
  /** Fails to refuse the call (`Forbidden`, `Unauthorized`); runs after the middleware, before the row loads. */
  readonly guard?: (params: {
    input: ResourceActionInput<TIn, TRecord>;
    ctx: TCtx;
  }) => Guarded<EG, RA, GA> & ErrorCheck<EG | Effect.Error<GA>, TErrors>;
  /** Skips the service's middleware: see `ActionConfigBase.public`. */
  readonly public?: boolean;
  readonly execute: (params: {
    input: ResourceActionInput<TIn, TRecord>;
    ctx: TCtx;
    /** The loaded row of a record action; `undefined` otherwise. */
    row: TRecord extends true ? TRow : undefined;
  }) => Handled<ResultOf<TOut, A>, E, R, G> &
    ErrorCheck<E | Effect.Error<G>, TErrors>;
}

type ChildNames<TOptions> = TOptions extends {
  children: infer C extends Record<string, ResourceChild>;
}
  ? keyof C & string
  : never;

/** The child tables of a resource, by name. */
export type CommandChildren<TOptions> = TOptions extends {
  children: infer C extends Record<string, ResourceChild>;
}
  ? { [K in keyof C]: C[K]["table"] }
  : {};

/** The row `decide` receives: the resource's row with the children it loads. */
export type CommandRow<
  TTable,
  TOptions,
  TLoaded extends string,
> = RowOf<TTable> & {
  [K in TLoaded & keyof CommandChildren<TOptions>]: RowOf<
    CommandChildren<TOptions>[K]
  >[];
};

/** The changes to one child table. Updates and deletes name rows by child id. */
export interface ChildChanges<TChild = any> {
  /** New rows. Their parent column is set to the parent's id. */
  insert?: Partial<InsertOf<TChild>>[];
  /** Partial rows, each with the child id; only rows of this parent change. */
  update?: Partial<RowOf<TChild>>[];
  /** Child ids to delete; only rows of this parent are deleted. */
  delete?: (string | number)[];
}

/** What `decide` returns when the command goes ahead. */
export interface CommandDecision<
  TRow = any,
  TChildren = {},
  TEvents extends Record<string, EventRef> = Record<string, EventRef>,
> {
  /** Columns of the parent row to change. */
  set?: Partial<Omit<TRow, keyof TChildren>>;
  /** Inserts, updates and deletes per child table. */
  children?: { [K in keyof TChildren]?: ChildChanges<TChildren[K]> };
  /** Events to record with the write, by catalog name and payload. */
  emit?: { [K in keyof TEvents]?: PayloadOf<TEvents[K]> };
}

/** What `decide` returns to reject the command: a declared error or a standard one. Nothing is written. */
export type CommandRejection<TErrors extends ErrorClasses> =
  | InstanceType<TErrors[number]>
  | StandardError;

/** `resource.command(name, config)`. */
export interface CommandConfig<
  TIn extends AnySchema | undefined,
  TOut extends AnySchema | undefined,
  TErrors extends ErrorClasses,
  TCtx,
  TRow,
  TChildren,
  TEvents extends Record<string, EventRef>,
  TLoad extends readonly string[],
  RA,
  GA extends Yielded = never,
  EG = never,
> {
  readonly description?: string;
  readonly tags?: readonly string[];
  /** The command's own input; `id` from the path joins it. */
  readonly input?: TIn;
  /**
   * The reply: the updated row (with loaded children), cut down to this
   * schema's properties. Without it the reply is `{ id }`.
   */
  readonly output?: TOut;
  readonly reveal?: Reveal<ResourceActionInput<TIn, true>, TCtx>;
  readonly errors?: TErrors;
  /** Which child tables to load with the row, by their name on the resource. */
  readonly load?: { children?: TLoad };
  /** Which rows the command may load. */
  readonly access?: ResourceActionAccess<TCtx>;
  readonly rateLimit?: RateLimits<ResourceActionInput<TIn, true>, TCtx>;
  /**
   * Recorded in the audit log, with the resource and the record's `id`, in the
   * command's transaction, when the service has an audit table. `false` leaves
   * it out.
   */
  readonly audit?:
    | false
    | AuditOptions<
        ResourceActionInput<TIn, true>,
        TOut extends AnySchema ? TOut["Type"] : { id: string | number }
      >;
  /** Fails to refuse the call (`Forbidden`, `Unauthorized`); runs after the middleware, before the row loads. */
  readonly guard?: (params: {
    input: ResourceActionInput<TIn, true>;
    ctx: TCtx;
  }) => Guarded<EG, RA, GA> & ErrorCheck<EG | Effect.Error<GA>, TErrors>;
  /** Skips the service's middleware: see `ActionConfigBase.public`. */
  readonly public?: boolean;
  /**
   * The rules: a pure function of the loaded row and the input. Return an
   * error (`new OutOfStock()`) to reject (nothing is written), or the changes to make.
   */
  readonly decide: (
    row: TRow,
    input: ResourceActionInput<TIn, true>,
  ) => CommandDecision<TRow, TChildren, TEvents> | CommandRejection<TErrors>;
}

/** A command: an action with its `decide`, callable without a database. */
export type Command<
  TIn extends AnySchema | undefined,
  TOut extends AnySchema | undefined,
  TErrors extends ErrorClasses,
  A,
  R,
  TRow,
  TChildren,
  TEvents extends Record<string, EventRef>,
> = Action<
  WithId<TIn>,
  TOut extends AnySchema ? TOut : Schema.Struct<IdField>,
  TErrors,
  A,
  R
> & {
  /**
   * Run the rules alone: for unit tests that need no database.
   */
  decide(
    row: TRow,
    input: ResourceActionInput<TIn, true>,
  ): CommandDecision<TRow, TChildren, TEvents> | CommandRejection<TErrors>;
};

/**
 * A plugin host over a table. Plugins add actions to it, and
 * `action` and `command` declare its own.
 */
export interface Resource<
  TTable = any,
  TCtx = any,
  TOptions = {},
  TEvents extends Record<string, EventRef> = Record<string, EventRef>,
  TRequirement = never,
> {
  /** Installs a plugin on the resource. It returns the resource, with the API the plugin contributed. */
  use<
    P extends ResourcePlugin<
      Service<any, TCtx, any, any, any, any, any>,
      this,
      any
    >,
  >(
    plugin: P,
  ): this & ResourcePluginAPI<P, TTable, TCtx, this>;
  readonly name: string;
  readonly serviceName: string;
  readonly table: TTable;
  readonly id: TOptions extends { id: infer I extends Column } ? I : Column;
  readonly idField: string;
  readonly config: ResourceConfig<TTable> & TOptions;
  /**
   * Declare an action owned by this resource, registered as
   * `<resource>.<name>`. It mounts at `/<service>/<resource>/<name>`, or at
   * `/<service>/<resource>/:id/<name>` with `record: true`.
   */
  action<
    TIn extends AnySchema | undefined = undefined,
    TOut extends AnySchema | undefined = undefined,
    const TErrors extends ErrorClasses = readonly [],
    const TRecord extends boolean = false,
    A = never,
    E = never,
    R = never,
    RA = never,
    G extends Yielded = never,
    GA extends Yielded = never,
    EG = never,
  >(
    config: ResourceActionConfig<
      TIn,
      TOut,
      TErrors,
      TCtx,
      RowOf<TTable>,
      TRecord,
      A,
      E,
      R,
      RA,
      G,
      GA,
      EG
    >,
  ): Action<
    ActionInputSchema<TIn, TRecord>,
    TOut,
    TErrors,
    A,
    R | RA | Effect.Services<G | GA> | TRequirement
  >;
  /**
   * Declare a command: a record action whose body is the pure `decide`. Brick
   * loads the row (and the child rows it asks for) in a transaction, runs
   * `decide`, applies the changes it returns, records the events it emits in
   * the same transaction, and commits. Registered as `<resource>.<name>` at
   * `POST /<service>/<resource>/:id/<name>`.
   */
  command<
    TIn extends AnySchema | undefined = undefined,
    const TErrors extends ErrorClasses = readonly [],
    const TLoad extends readonly ChildNames<TOptions>[] = [],
    TOut extends AnySchema | undefined = undefined,
    RA = never,
    GA extends Yielded = never,
    EG = never,
  >(
    name: string,
    config: CommandConfig<
      TIn,
      TOut,
      TErrors,
      TCtx,
      CommandRow<TTable, TOptions, TLoad[number]>,
      CommandChildren<TOptions>,
      TEvents,
      TLoad,
      RA,
      GA,
      EG
    >,
  ): Command<
    TIn,
    TOut,
    TErrors,
    never,
    RA | Effect.Services<GA> | TRequirement,
    CommandRow<TTable, TOptions, TLoad[number]>,
    CommandChildren<TOptions>,
    TEvents
  >;
}

/** Any resource, whatever its table. */
export type AnyResource = Resource<any, any, any, any, any>;

/** The schema of a resource's `:id` in a body: a number for a number column, else a string. */
export const idSchema = (column: Column): AnySchema =>
  columnIdSchema(column, false);

/**
 * Load the row a record action (or command) works on, through its `access`.
 *
 * @param args - `id`, the call's `ctx`, `access`, and `db` (a transaction) in
 * place of `ctx.db`. With `lock`, Postgres holds the row until that transaction
 * ends, so what you decide from it still holds when you write.
 * @returns The row, or `undefined` when it is missing or hidden.
 * @throws (as a defect) When `access` is missing, or holds an option that is ignored there, such as `guard`.
 */
export const loadRecord = (
  resource: AnyResource,
  args: {
    id: unknown;
    ctx: any;
    db?: any;
    access?: ResourceActionAccess | undefined;
    lock?: boolean;
  },
): Effect.Effect<Record<string, unknown> | undefined, unknown, any> =>
  Effect.gen(function* () {
    if (!args.access)
      return yield* Effect.die(
        new Error(
          `Resource '${resource.name}' has no access rule for loading records: set \`access\` on the record action`,
        ),
      );
    if (args.access !== "public")
      refuseIgnored(
        "recordAccess",
        `loadRecord on resource '${resource.name}', in \`access\``,
        args.access,
      );
    const db = args.db ?? args.ctx?.db;
    // An id its column can't hold names no row.
    const id = columnValue(resource.id, args.id);
    if (id === undefined) return undefined;
    if (!db)
      return yield* Effect.die(
        new Error("Record actions require a configured database"),
      );
    const scope =
      args.access === "public"
        ? undefined
        : yield* args.access.scope({ ctx: args.ctx });
    const query = db
      .select()
      .from(resource.table)
      .where(and(scope, eq(resource.id, id)))
      .limit(1);
    // SQLite has one writer and no row locks.
    const rows: Record<string, unknown>[] = yield* args.lock &&
    typeof query.for === "function"
      ? query.for("no key update")
      : query;
    return rows[0];
  });

/**
 * Startup check: a record action needs its own `access`.
 *
 * @throws When one has none.
 */
export function checkRecordAccess(service: AnyService): void {
  for (const action of service.listActions()) {
    const info = actionMeta(action).resourceAction;
    if (info?.record && info.access === undefined)
      throw new Error(
        `Record action '${info.resource}.${info.name}' needs \`access\` ("public" or { scope })`,
      );
  }
}

export function primaryColumn(table: unknown): Column | undefined {
  const primary = Object.values(getTableColumns(table as Table)).filter(
    (column) => column.primary,
  );
  return primary.length === 1 ? primary[0] : undefined;
}

export function fieldOf(table: unknown, column: Column): string | undefined {
  return Object.entries(getTableColumns(table as Table)).find(
    ([, own]) => own === column,
  )?.[0];
}

interface ChildInfo {
  table: any;
  parent: Column;
  parentField: string;
  id: Column;
  idField: string;
}

function childInfo(
  resource: AnyResource,
  name: string,
  where: string,
): ChildInfo {
  const children = resource.config.children as
    | Record<string, ResourceChild>
    | undefined;
  const child =
    children && Object.hasOwn(children, name) ? children[name] : undefined;
  if (!child)
    throw new Error(
      `${where}: resource '${resource.name}' has no child table '${name}'`,
    );
  const parentField = fieldOf(child.table, child.parent);
  const id = child.id ?? primaryColumn(child.table);
  const idField = id && fieldOf(child.table, id);
  if (!parentField || !id || !idField)
    throw new Error(
      `Resource '${resource.name}' child '${name}' needs a parent column and an id column of its table`,
    );
  return { table: child.table, parent: child.parent, parentField, id, idField };
}

const notFound = (resource: AnyResource, id: unknown) =>
  new NotFound({ message: `${resource.name} '${String(id)}' not found` });

type CommandRun = (args: {
  input: any;
  ctx: any;
  /** The command's `access`, with a generator `scope` already run as an Effect. */
  access: ResourceActionAccess | undefined;
}) => Effect.Effect<unknown, unknown, any>;

function defineResourceAction(
  service: AnyService,
  resource: AnyResource,
  config: any,
  /** A command's body: it loads the row itself, in its transaction. */
  command?: CommandRun,
): AnyAction {
  const {
    record = false,
    access: declaredAccess,
    execute: declared,
    ...rest
  } = config;
  if (!config.name || /[./]/.test(config.name))
    throw new Error(`Invalid resource action name '${config.name}'`);
  const name = `${resource.name}.${config.name}`;
  // A generator callback runs as `Effect.fn("<service>.<resource>.<action>")`.
  const span = `${service.name}.${name}`;
  const execute = declared && handler(span, declared);
  const access: ResourceActionAccess | undefined =
    declaredAccess && typeof declaredAccess === "object"
      ? { scope: handler(`${span}.scope`, declaredAccess.scope) }
      : declaredAccess;
  const segment = kebabCase(config.name);
  // A plugin route on this resource (crud's `/count`) owns its first segment.
  const claimant = segmentClaimant(service, resource, segment);
  if (claimant)
    throw new DuplicateNameError(
      `Brick: duplicate name "${name}" in service "${service.name}": "${segment}" is a ${claimant} route`,
    );
  const existing = service.getAction(name);
  if (existing && actionMeta(existing).route)
    throw new DuplicateNameError(
      `Brick: duplicate name "${name}" in service "${service.name}"`,
    );
  if (!record && access !== undefined)
    throw new Error(`Only record actions take \`access\` ('${name}')`);
  const what = command ? "Command" : record ? "Record action" : "Action";
  const owner = `${what} '${name}' in service '${service.name}'`;
  if (!command)
    refuseIgnored(record ? "recordAction" : "action", owner, config);
  refuseInherited(owner, config, [
    "guard",
    "rateLimit",
    "dashboard",
    "output",
    "checkInput",
  ]);
  if (declaredAccess && declaredAccess !== "public")
    refuseIgnored("recordAccess", `${owner}, in \`access\``, declaredAccess);
  if (record && config.path !== undefined && !/\/:id(\/|$)/.test(config.path))
    throw new Error(`Record action '${name}' needs ':id' in its path`);
  let input = config.input as AnySchema | undefined;
  if (record) {
    if (input !== undefined && !("fields" in input))
      throw new Error(`Record action '${name}' input must be a Schema.Struct`);
    input = Schema.Struct({
      ...(input as Schema.Struct<Schema.Struct.Fields> | undefined)?.fields,
      id: columnIdSchema(resource.id, true),
    }) as AnySchema;
  }
  // The audit row says which resource and, for a record action, which record.
  const audit =
    config.audit === false
      ? false
      : {
          resource: resource.name,
          ...(record && { record: ({ input }: any) => input.id }),
          ...config.audit,
        };
  const action = service.action({
    ...rest,
    name,
    input,
    audit,
    execute: ({ input, ctx }: any) =>
      command
        ? command({ input, ctx, access })
        : Effect.gen(function* () {
            const row = record
              ? yield* loadRecord(resource, { id: input.id, ctx, access })
              : undefined;
            if (record && row === undefined)
              return yield* notFound(resource, input.id);
            return yield* execute({ input, ctx, row });
          }),
  });
  actionMeta(action).resourceAction = {
    resource: resource.name,
    name: config.name,
    record,
    ...(access === undefined ? {} : { access }),
  };
  return action;
}

function defineCommand(
  service: AnyService,
  resource: AnyResource,
  name: string,
  config: any,
): AnyAction {
  const where = `Command '${resource.name}.${name}'`;
  refuseIgnored("command", `${where} in service '${service.name}'`, config);
  if (isAuditTable(resource.table))
    throw new Error(
      `${where} is over the audit table, so it could rewrite audit rows. The audit log takes no commands.`,
    );
  if (typeof config.decide !== "function")
    throw new Error(`${where} needs a decide function`);
  const loaded = ((config.load?.children ?? []) as string[]).map((child) => ({
    name: child,
    ...childInfo(resource, child, where),
  }));
  const columns = getTableColumns(resource.table);
  for (const { name: child } of loaded)
    if (Object.hasOwn(columns, child))
      throw new Error(
        `${where} loads the child '${child}', which is also a column of '${resource.name}', so the rows would replace its value`,
      );
  const decide = (row: any, input: any) => config.decide(row, input);

  const run: CommandRun = ({ input, ctx, access }) =>
    Effect.gen(function* () {
      const db = ctx.db;
      if (!db)
        return yield* Effect.die(
          new Error(`${where} requires a configured database`),
        );
      const hub = Option.getOrUndefined(yield* Effect.serviceOption(Events));
      const body = (
        tx: any,
        record?: (
          name: string,
          payload: unknown,
          options?: { encoded?: boolean },
        ) => Effect.Effect<void>,
      ) =>
        Effect.gen(function* () {
          const row = yield* loadRecord(resource, {
            id: input.id,
            ctx,
            db: tx,
            access,
            // Two commands on one row take turns: the second decides on what the first wrote.
            lock: true,
          });
          if (row === undefined) return yield* notFound(resource, input.id);
          const id = row[resource.idField];
          for (const child of loaded)
            row[child.name] = yield* tx
              .select()
              .from(child.table)
              .where(eq(child.parent, id));

          const decision = decide(row, input);
          if (decision instanceof Error) return yield* Effect.fail(decision);
          const { set, children, emit } = (decision ?? {}) as {
            set?: Record<string, unknown>;
            children?: Record<
              string,
              {
                insert?: Record<string, unknown>[];
                update?: Record<string, unknown>[];
                delete?: unknown[];
              }
            >;
            emit?: Record<string, unknown>;
          };
          // Every event is checked before anything is written.
          const declared = service.events as Record<string, EventRef>;
          const emits: (readonly [string, unknown])[] = [];
          for (const [key, payload] of Object.entries(emit ?? {})) {
            if (payload === undefined) continue;
            const ref = Object.hasOwn(declared, key)
              ? declared[key]
              : undefined;
            if (!ref)
              return yield* Effect.die(
                new Error(
                  `${where} emits '${key}', which is not in the event catalog of service '${service.name}'`,
                ),
              );
            emits.push([ref.name, yield* encodePayload(ref, payload)]);
          }
          if (emits.length && !record) {
            const role = yield* Effect.serviceOption(ProcessRole);
            return yield* Effect.die(
              new Error(
                `${where} emits events, but ${!hub && Option.contains(role, "api") ? API_WITHOUT_LISTENERS : `service '${service.name}' records none: give its database an outbox table`}`,
              ),
            );
          }

          if (set && Object.keys(set).length)
            yield* tx
              .update(resource.table)
              .set(set)
              .where(eq(resource.id, id));
          for (const [childName, changes] of Object.entries(children ?? {})) {
            if (!changes) continue;
            const child = childInfo(resource, childName, where);
            const own = eq(child.parent, id);
            if (changes.insert?.length)
              yield* tx.insert(child.table).values(
                changes.insert.map((item) => ({
                  ...item,
                  [child.parentField]: id,
                })),
              );
            for (const item of changes.update ?? []) {
              const { [child.idField]: childId, ...values } = item;
              if (childId === undefined)
                return yield* Effect.die(
                  new Error(
                    `${where}: an update of child '${childName}' needs its '${child.idField}'`,
                  ),
                );
              if (Object.keys(values).length)
                yield* tx
                  .update(child.table)
                  .set(values)
                  .where(and(eq(child.id, childId), own));
            }
            if (changes.delete?.length)
              yield* tx
                .delete(child.table)
                .where(and(inArray(child.id, changes.delete as any[]), own));
          }
          for (const [eventName, payload] of emits)
            yield* record!(eventName, payload, { encoded: true });

          let reply: unknown = { id };
          if (config.output) {
            const [updated]: Record<string, unknown>[] = yield* (
              tx
                .select()
                .from(resource.table)
                // `set` may have changed the id.
                .where(eq(resource.id, set?.[resource.idField] ?? id))
                .limit(1)
            );
            for (const child of loaded)
              updated![child.name] = yield* tx
                .select()
                .from(child.table)
                .where(eq(child.parent, id));
            reply = updated;
          }
          if (isInlineAudit(ctx))
            yield* recordInline(ctx, tx, {
              action: `${resource.name}.${name}`,
              resource: config.audit?.resource ?? resource.name,
              recordId: config.audit?.record
                ? config.audit.record({ input, result: reply })
                : input.id,
            });
          return reply;
        });
      return yield* hub?.records(db)
        ? hub.transaction(
            db,
            {
              traceId: ctx.traceId,
              source: crudEventSource(service.name, resource.name),
            },
            body,
          )
        : runInTransaction(db, (tx) => body(tx));
    });

  const action = defineResourceAction(
    service,
    resource,
    {
      name,
      record: true,
      description: config.description,
      tags: config.tags,
      input: config.input,
      output:
        config.output ??
        Schema.Struct({ id: columnIdSchema(resource.id, false) }),
      reveal: config.reveal,
      errors: config.errors,
      ...(config.access === undefined ? {} : { access: config.access }),
      ...(config.guard ? { guard: config.guard } : {}),
      ...(config.public ? { public: true } : {}),
      ...(config.rateLimit ? { rateLimit: config.rateLimit } : {}),
      audit:
        config.audit === false ? false : inlineAuditOptions(config.audit ?? {}),
    },
    run,
  );
  return Object.assign(action, { decide });
}

/** Makes the resource that `service.resource` keeps. */
export function makeResource<
  TTable = any,
  TCtx = any,
  const O extends ResourceTypeOptions = ResourceTypeOptions,
>(
  service: AnyService,
  config: ResourceConfig<TTable> & O,
): Resource<TTable, TCtx, ResourceIdentity<TTable, O>> {
  const id: Column | undefined = config.id ?? primaryColumn(config.table);
  const idField = id && fieldOf(config.table, id);
  if (!id || !idField)
    throw new Error(
      `Resource '${config.name}' requires an id column belonging to its table`,
    );
  if (
    !config.name ||
    config.name.includes("/") ||
    ["__proto__", "constructor", "prototype"].includes(config.name)
  )
    throw new Error(`Invalid resource name '${config.name}'`);
  const owner = `Resource '${config.name}' in service '${service.name}'`;
  refuseIgnored("resource", owner, config);
  refuseIgnoredIn("child", `${owner}, child`, config.children ?? {});
  const resource = {
    name: config.name,
    serviceName: service.name,
    table: config.table,
    id,
    idField,
    config: Object.freeze({ ...config, id }),
    use: (plugin: ResourcePlugin<any, any, any>) => {
      useFeature("plugins");
      return typeof BRICK_WITHOUT_PLUGINS !== "undefined"
        ? undefined
        : installPlugin(service, resource as never, plugin);
    },
    action: (actionConfig: unknown) =>
      defineResourceAction(service, resource as never, actionConfig),
    command: (name: string, commandConfig: unknown) =>
      defineCommand(service, resource as never, name, commandConfig),
  };
  return resource as never;
}
