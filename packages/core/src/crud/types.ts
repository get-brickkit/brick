import type { Effect } from "effect";
import type { AnyGuarded } from "../guard";
import type { AnyHandled } from "../handler";
import type {
  Column,
  GetColumnData,
  InferInsertModel,
  InferSelectModel,
  SQL,
  Table,
} from "drizzle-orm";
import type { AnyAction, AnySchema } from "../action";
import type { CallContext } from "../context";
import type { PluginRoutes } from "../plugin-types";
import type { InfrastructureError, StandardError } from "../errors";
import type { TransactionOf } from "../events/transaction";
import type { Clean } from "../middleware";
import type { RateLimits } from "../rate-limit";
import type { PrimaryColumn } from "../resource";
import type { OPERATORS } from "./where";

export type FilterOperator = keyof typeof OPERATORS;

/** One column of the table, and what a caller may do with it. Nothing is allowed until it says so. */
export interface ColumnFieldPolicy<TCtx = any> {
  read?: boolean;
  create?: boolean;
  update?: boolean;
  filter?: readonly FilterOperator[];
  sort?: boolean;
  /** The JSON value of the field. It replaces the schema the column gives. */
  schema?: AnySchema;
  resolve?: never;
  /** Replaces the value a caller reads, per row. */
  scrub?: (args: { value: any; ctx: TCtx }) => AnyHandled<unknown>;
}

/** A field with no column: computed for the authorized rows, and read only when `include` asks. */
export interface DerivedFieldPolicy<TCtx = any> {
  read: true;
  schema: AnySchema;
  /** One value per authorized parent row, in the same order. */
  resolve: (args: {
    rows: readonly Readonly<Record<string, unknown>>[];
    ctx: TCtx;
  }) => AnyHandled<readonly unknown[]>;
  create?: false;
  update?: false;
  filter?: readonly [];
  sort?: false;
  scrub?: ColumnFieldPolicy<TCtx>["scrub"];
}

export type FieldPolicy<TCtx = any> =
  | ColumnFieldPolicy<TCtx>
  | DerivedFieldPolicy<TCtx>;
export type Fields<TCtx = any> = Readonly<Record<string, FieldPolicy<TCtx>>>;

export type Operation =
  | "list"
  | "get"
  | "create"
  | "update"
  | "delete"
  | "findOne"
  | "count"
  | "exists";
/** Batch writes. Off unless `operations` sets them to `true`. */
export type BulkOperation = "bulkCreate" | "bulkUpdate" | "bulkDelete";
export type Operations =
  | false
  | Partial<Record<Operation | BulkOperation, boolean>>;

/** The table of a resource, as hooks see it. */
export interface CrudResource {
  readonly name: string;
  readonly table: Table;
  readonly id: Column;
  readonly idField: string;
}

/** What every hook receives. Exported so that `declaration: true` can write the type of an exported resource. */
export interface HookBase<TCtx> {
  ctx: TCtx;
  /** The write's open transaction, typed as the service's database: write other tables through it. */
  tx: TCtx extends { db: infer TDb } ? TransactionOf<TDb> : any;
  resource: CrudResource;
}

/** The row a hook receives: every column, as the database returns it. */
type HookRow<T extends Table> = Table extends T
  ? Record<string, unknown>
  : Row<T>;
/** The id of a row, as the database returns it. */
type RowId<T extends Table, TId> = Table extends T
  ? unknown
  : GetColumnData<
      Extract<TId extends Column ? TId : PrimaryColumn<T>, Column>,
      "raw"
    >;
/** The id the caller sent: a bigint id is a string. */
type HookId<T extends Table, TId> = JsonOf<RowId<T, TId>>;
/** A field the caller sent, as JSON. A hook may replace it with the column's own value, such as a `Date`. */
type SentValue<
  T extends Table,
  F,
  P extends string,
  K extends WriteKeys<T, F, P>,
> =
  | WriteRow<T, F, P>[K]
  // A nullable or defaulted column may be left out, whatever its `schema` says.
  | ({} extends Pick<Insert<T>, K> ? undefined : never)
  | (unknown extends Insert<T>[K] ? never : Insert<T>[K]);
/** What a write is about to store: the fields the caller may send, and any other column for the hook to set. */
type HookData<
  T extends Table,
  F,
  P extends "create" | "update",
> = Table extends T
  ? Record<string, unknown>
  : {
      [K in Exclude<keyof Insert<T>, WriteKeys<T, F, P>>]?:
        | Insert<T>[K]
        | JsonOf<Insert<T>[K]>
        | SQL;
    } & {
      [K in WriteKeys<T, F, P>]: SentValue<T, F, P, K>;
    };

/** What `afterCommit` receives for each written row. */
export type CrudCommitArgs<TCtx, T extends Table = Table, TId = undefined> = {
  ctx: TCtx;
} & (
  | { operation: "create" | "update"; id: RowId<T, TId>; row: HookRow<T> }
  | { operation: "delete"; id: HookId<T, TId>; row?: undefined }
);

type HookResult<R> = AnyHandled<unknown> | Effect.Effect<unknown, any, R>;

/**
 * Write hooks run inside the operation's transaction, once per row (bulk
 * operations included): a hook that fails rolls the whole operation back.
 * `afterCommit` runs after the commit, for side effects that must not happen
 * when the write is undone; a failure of it is logged, not returned.
 *
 * `crud` types `data`, `row` and `id` from the resource's table and `fields`.
 * `data` also takes the columns that no caller may write, such as an owner.
 * When a `scrub` or `resolve` of `fields` takes a parameter, TypeScript types
 * the hooks before it knows `fields`: every column of `data` is then optional.
 */
export interface CrudHooks<
  TCtx = any,
  T extends Table = Table,
  F = any,
  TId = undefined,
> {
  beforeCreate?: (
    args: HookBase<TCtx> & { data: HookData<T, F, "create"> },
  ) => HookResult<any>;
  afterCreate?: (args: HookBase<TCtx> & { row: HookRow<T> }) => HookResult<any>;
  beforeUpdate?: (
    args: HookBase<TCtx> & {
      id: HookId<T, TId>;
      data: Partial<HookData<T, F, "update">>;
    },
  ) => HookResult<any>;
  afterUpdate?: (
    args: HookBase<TCtx> & { id: HookId<T, TId>; row: HookRow<T> },
  ) => HookResult<any>;
  beforeDelete?: (
    args: HookBase<TCtx> & { id: HookId<T, TId> },
  ) => HookResult<any>;
  afterDelete?: (
    args: HookBase<TCtx> & { id: HookId<T, TId> },
  ) => HookResult<any>;
  afterCommit?: (args: CrudCommitArgs<TCtx, T, TId>) => HookResult<any>;
}

type Keys<F, P extends string> = {
  [K in keyof F]: F[K] extends Record<P, true> ? K : never;
}[keyof F];
type IncludeKeys<F> = {
  [K in keyof F]: F[K] extends {
    resolve: (...args: any[]) => any;
    schema: AnySchema;
  }
    ? K
    : never;
}[keyof F];
type AllowedOps<F, K extends keyof F> = F[K] extends {
  filter: readonly (infer O)[];
}
  ? O
  : never;

type Row<T extends Table> = InferSelectModel<T>;
type Insert<T extends Table> = InferInsertModel<T>;
type JsonOf<V> = V extends Date ? string : V extends bigint ? string : V;
type ReadKeys<T extends Table, F> = Extract<Keys<F, "read">, keyof Row<T>>;
type FieldValue<T extends Table, F, K extends keyof F> = F[K] extends {
  schema: infer S extends AnySchema;
}
  ? S["Type"]
  : F[K] extends { scrub: (...args: any[]) => infer Ret }
    ? ValueOf<Ret>
    : K extends keyof Row<T>
      ? JsonOf<Row<T>[K]>
      : never;

/** A row as `read: true` fields show it. */
export type ReadRow<T extends Table, F> = {
  [K in ReadKeys<T, F>]: FieldValue<T, F, K>;
};
type IncludedRow<T extends Table, F, I> = I extends readonly (infer K)[]
  ? { [P in Extract<K, IncludeKeys<F> & keyof F>]: FieldValue<T, F, P> }
  : {};
type WriteKeys<T extends Table, F, P extends string> = Extract<
  Keys<F, P>,
  keyof Insert<T>
>;
type WriteRow<T extends Table, F, P extends string> = {
  [K in WriteKeys<T, F, P>]: K extends keyof F
    ? F[K] extends { schema: infer S extends AnySchema }
      ? S["Type"]
      : JsonOf<Insert<T>[K]>
    : never;
};
type Operand<V, O extends FilterOperator> = {
  none: {};
  one: { value: NonNullable<V> };
  list: { value: readonly NonNullable<V>[] };
  pair: { value: readonly [NonNullable<V>, NonNullable<V>] };
}[(typeof OPERATORS)[O]["operand"]];
type Leaf<F, V> = {
  [K in Extract<keyof F, keyof V>]: {
    [O in Extract<AllowedOps<F, K>, FilterOperator>]: {
      field: K;
      op: O;
    } & Operand<V[K], O>;
  }[Extract<AllowedOps<F, K>, FilterOperator>];
}[Extract<keyof F, keyof V>];
type FilterWhere<F, V> =
  | Leaf<F, V>
  | { and: readonly FilterWhere<F, V>[] }
  | { or: readonly FilterWhere<F, V>[] };
export type Where<T extends Table, F> = FilterWhere<F, Row<T>>;

export interface Query<
  T extends Table,
  F,
  S extends readonly ReadKeys<T, F>[] | undefined = undefined,
  I extends readonly IncludeKeys<F>[] | undefined = undefined,
> {
  select?: S;
  include?: I;
  where?: Where<T, F>;
  orderBy?: readonly {
    field: Extract<Keys<F, "sort">, keyof Row<T>>;
    direction: "asc" | "desc";
  }[];
  limit?: number;
  offset?: number;
  includeTotal?: boolean;
}
/** `list` input: a query, plus keyset pagination. */
export type ListQuery<
  T extends Table,
  F,
  S extends readonly ReadKeys<T, F>[] | undefined = undefined,
  I extends readonly IncludeKeys<F>[] | undefined = undefined,
> = Query<T, F, S, I> & {
  /** `null` for the first page, then the previous page's `nextCursor`. */
  cursor?: string | null;
};
type KindQuery<T extends Table, F, S, I, Kind> = Kind extends "list"
  ? ListQuery<
      T,
      F,
      Extract<S, readonly ReadKeys<T, F>[] | undefined>,
      Extract<I, readonly IncludeKeys<F>[] | undefined>
    >
  : Query<
      T,
      F,
      Extract<S, readonly ReadKeys<T, F>[] | undefined>,
      Extract<I, readonly IncludeKeys<F>[] | undefined>
    >;

type AuthorizeKeys<F, P extends string> = string extends keyof F
  ? keyof F
  : Keys<F, P>;
type AuthorizeValues<F> = {
  [K in keyof F]: F[K] extends { schema: infer S extends AnySchema }
    ? S["Type"]
    : unknown;
};
type AuthorizeWrite<F, P extends string> = {
  [K in Extract<AuthorizeKeys<F, P>, keyof F>]?: AuthorizeValues<F>[K];
};
type AuthorizeQuery<F> = {
  select?: readonly Exclude<AuthorizeKeys<F, "read">, IncludeKeys<F>>[];
  include?: readonly IncludeKeys<F>[];
  where?: string extends keyof F
    ? FilterWhere<
        Record<string, { filter: readonly FilterOperator[] }>,
        Record<string, unknown>
      >
    : FilterWhere<F, AuthorizeValues<F>>;
  orderBy?: readonly {
    field: AuthorizeKeys<F, "sort">;
    direction: "asc" | "desc";
  }[];
  limit?: number;
  offset?: number;
  includeTotal?: boolean;
};
/** Validated authorization inputs, indexed by CRUD operation. */
export type CrudInputs<F extends Fields = Fields> = {
  list: { [K in keyof AuthorizeQuery<F>]: AuthorizeQuery<F>[K] } & {
    cursor?: string | null;
  };
  findOne: { [K in keyof AuthorizeQuery<F>]: AuthorizeQuery<F>[K] };
  get: {
    id: unknown;
    select?: readonly Exclude<AuthorizeKeys<F, "read">, IncludeKeys<F>>[];
    include?: readonly IncludeKeys<F>[];
  };
  create: AuthorizeWrite<F, "create">;
  update: { id: unknown; data: AuthorizeWrite<F, "update"> };
  delete: { id: unknown };
  count: { where?: AuthorizeQuery<F>["where"] };
  exists: { where?: AuthorizeQuery<F>["where"] };
};
/** Narrow operation and input together in a `guard` callback. */
export type CrudGuardArgs<F extends Fields = Fields, TCtx = any> = {
  [K in Operation]: {
    operation: K;
    input: CrudInputs<F>[K];
    ctx: TCtx;
  };
}[Operation];

/** Who may do what: `"public"`, or `guard` (a call is refused unless it succeeds: fail with `Forbidden` or `Unauthorized`) and `scope` (the rows a call can see). Both may read the service's middleware, such as `yield* Actor`. */
export interface CrudAccess<F extends Fields = Fields, TCtx = any> {
  guard?: (args: CrudGuardArgs<F, TCtx>) => AnyGuarded;
  /** A condition every statement of the call carries. A create takes none. */
  scope?: (args: {
    operation: Operation;
    ctx: TCtx;
  }) => AnyHandled<SQL | undefined>;
}

/**
 * The `rateLimit` of `crud()`: one limit or a list for every operation, or a
 * map from operation name to its own limits. An operation the map leaves out
 * is not limited. Each operation counts its own calls.
 */
export type CrudRateLimits<TCtx = any> =
  | RateLimits<any, TCtx>
  | { readonly [K in Operation | BulkOperation]?: RateLimits<any, TCtx> };

export interface CrudOptions<
  T extends Table,
  TCtx,
  F extends Fields<TCtx>,
  O extends Operations,
  A extends CrudAccess<F, TCtx>,
  H extends CrudHooks<TCtx, T, F, TId>,
  TId extends Column | undefined,
> {
  /** The resource's name: its routes are under `/<service>/<name>` and its actions are `<name>.<operation>`. */
  name: string;
  table: T;
  /** The id column (default: the table's only primary key). */
  id?: TId;
  fields: F;
  /** Switch operations off, or the batch ones on. `false` creates nothing. */
  operations?: O;
  defaultLimit?: number;
  maxLimit?: number;
  /** Most items one bulk call accepts. Default 100. */
  maxBatchSize?: number;
  /** Deny by default: `"public"`, or a `guard` that allows. */
  access: "public" | A;
  /**
   * At most `max` calls per `windowMs`, per key, counted in the service's or the
   * app's key-value storage, as an action's `rateLimit`. A list or one limit
   * applies to every operation; `{ create: { per: "ip", max: 10, windowMs: 60_000 } }`
   * limits only the operations it names.
   */
  rateLimit?: CrudRateLimits<TCtx>;
  hooks?: H;
  /**
   * Move or switch off routes, by operation name: `{ list: { path: "/search" },
   * delete: false }`. `false` switches them all off. A route that is off still
   * has its action, callable in-process. A route may also change `scope`:
   * `"service"` mounts it under the service, `"app"` under the app prefix.
   */
  routes?: PluginRoutes;
  /**
   * Whether a create, update or delete records a `<name>.create`, `.update` or
   * `.delete` event in the same transaction, when the database has an outbox
   * table and a listener wants it. Default true.
   */
  events?: boolean;
}

type NotAny<R> = 0 extends 1 & R ? never : R;
/** What an Effect, or a generator that yields Effects, succeeds with. */
type ValueOf<Ret> =
  Ret extends Effect.Effect<infer V, any, any>
    ? V
    : Ret extends Generator<any, infer V, any>
      ? V
      : never;
/** The services a callback needs. A callback that was not given reads as `any` (the constraint), which needs none. */
type Req<T> = T extends (...args: any[]) => infer Ret
  ? Ret extends Effect.Effect<any, any, infer R>
    ? NotAny<R>
    : Ret extends Generator<
          infer Y extends Effect.Effect<any, any, any>,
          any,
          any
        >
      ? NotAny<Effect.Services<Y>>
      : never
  : never;
type CallbackReq<T> = {
  [K in keyof T]-?: Req<NonNullable<T[K]>>;
}[keyof T];
type FieldReq<F> = {
  [K in keyof F]:
    | (F[K] extends { scrub: infer S } ? Req<S> : never)
    | (F[K] extends { resolve: infer S } ? Req<S> : never);
}[keyof F];
/** The services the callbacks of the options need. */
export type CrudRequirements<F, A, H> =
  | FieldReq<F>
  | (A extends object ? CallbackReq<A> : never)
  | (H extends object ? CallbackReq<H> : never);

type Failure = StandardError;
/** What a hook fails with besides the standard errors: its tagged error classes. A type does not show `httpApiStatus`, so a class without one, which answers as a 500, is listed too. */
type HookError<Ret> =
  Ret extends Effect.Effect<any, infer E, any>
    ? Exclude<
        Extract<NotAny<E>, Error & { readonly _tag: string }>,
        StandardError | InfrastructureError
      >
    : Ret extends Generator<
          infer Y extends Effect.Effect<any, any, any>,
          any,
          any
        >
      ? HookError<Y>
      : never;
/** The errors of the hooks that run in an operation's transaction. */
type HookErrors<H, P extends "Create" | "Update" | "Delete"> = {
  [K in keyof H]-?: K extends `before${P}` | `after${P}`
    ? NonNullable<H[K]> extends (...args: any[]) => infer Ret
      ? HookError<Ret>
      : never
    : never;
}[keyof H];
type CrudCall<I, O, R, E = never> = Omit<
  AnyAction,
  "run" | "execute" | "~requires"
> & {
  readonly "~requires"?: R;
  run(input: I, ctx?: CallContext): Effect.Effect<O, Failure | E, Clean<R>>;
  execute(params: {
    input?: I;
    ctx?: CallContext;
    wire?: "json" | "query";
  }): Effect.Effect<O, Failure | E, Clean<R>>;
};
type ListResult<R> = {
  items: R[];
  total?: number;
  limit: number;
  offset: number;
  nextCursor?: string | null;
};
type QueryResult<Kind, R> = Kind extends "list" ? ListResult<R> : R | null;
type Selected<
  T extends Table,
  F,
  S,
  I = undefined,
> = (S extends readonly (infer K)[]
  ? Pick<ReadRow<T, F>, Extract<K, keyof ReadRow<T, F>>>
  : ReadRow<T, F>) &
  IncludedRow<T, F, I>;

/** `list` and `findOne`: `select` and `include` narrow the rows they return. */
export interface QueryAction<
  T extends Table,
  F,
  Kind extends "list" | "findOne",
  R,
> extends Omit<AnyAction, "run" | "execute" | "~requires"> {
  readonly "~requires"?: R;
  run<
    const S extends readonly ReadKeys<T, F>[] | undefined = undefined,
    const I extends readonly IncludeKeys<F>[] | undefined = undefined,
  >(
    input: KindQuery<T, F, S, I, Kind>,
    ctx?: CallContext,
  ): Effect.Effect<QueryResult<Kind, Selected<T, F, S, I>>, Failure, Clean<R>>;
  execute<
    const S extends readonly ReadKeys<T, F>[] | undefined = undefined,
    const I extends readonly IncludeKeys<F>[] | undefined = undefined,
  >(params: {
    input?: KindQuery<T, F, S, I, Kind>;
    ctx?: CallContext;
    wire?: "json" | "query";
  }): Effect.Effect<QueryResult<Kind, Selected<T, F, S, I>>, Failure, Clean<R>>;
}

export interface GetAction<T extends Table, F, ID, R> extends Omit<
  AnyAction,
  "run" | "execute" | "~requires"
> {
  readonly "~requires"?: R;
  run<
    const S extends readonly ReadKeys<T, F>[] | undefined = undefined,
    const I extends readonly IncludeKeys<F>[] | undefined = undefined,
  >(
    input: { id: ID; select?: S; include?: I },
    ctx?: CallContext,
  ): Effect.Effect<Selected<T, F, S, I>, Failure, Clean<R>>;
  execute<
    const S extends readonly ReadKeys<T, F>[] | undefined = undefined,
    const I extends readonly IncludeKeys<F>[] | undefined = undefined,
  >(params: {
    input?: { id: ID; select?: S; include?: I };
    ctx?: CallContext;
    wire?: "json" | "query";
  }): Effect.Effect<Selected<T, F, S, I>, Failure, Clean<R>>;
}

type AllAPI<T extends Table, F, ID, R, H> = {
  list: QueryAction<T, F, "list", R>;
  findOne: QueryAction<T, F, "findOne", R>;
  get: GetAction<T, F, ID, R>;
  create: CrudCall<
    WriteRow<T, F, "create">,
    ReadRow<T, F>,
    R,
    HookErrors<H, "Create">
  >;
  update: CrudCall<
    { id: ID; data: Partial<WriteRow<T, F, "update">> },
    ReadRow<T, F>,
    R,
    HookErrors<H, "Update">
  >;
  delete: CrudCall<{ id: ID }, { success: true }, R, HookErrors<H, "Delete">>;
  count: CrudCall<{ where?: Where<T, F> }, { count: number }, R>;
  exists: CrudCall<{ where?: Where<T, F> }, { exists: boolean }, R>;
  bulkCreate: CrudCall<
    { items: WriteRow<T, F, "create">[] },
    { items: ReadRow<T, F>[] },
    R,
    HookErrors<H, "Create">
  >;
  bulkUpdate: CrudCall<
    { items: { id: ID; data: Partial<WriteRow<T, F, "update">> }[] },
    { items: ReadRow<T, F>[] },
    R,
    HookErrors<H, "Update">
  >;
  bulkDelete: CrudCall<
    { ids: ID[] },
    { count: number },
    R,
    HookErrors<H, "Delete">
  >;
};

/** The actions `crud` declares: those `operations` leaves on, batch ones only when asked for. */
export type CrudAPI<T extends Table, F, O, ID, R, H = {}> = [O] extends [false]
  ? {}
  : Pick<
      AllAPI<T, F, ID, R, H>,
      | { [K in Operation]: O extends Record<K, false> ? never : K }[Operation]
      | {
          [K in BulkOperation]: O extends Record<K, true> ? K : never;
        }[BulkOperation]
    >;

export type IdOf<TId> = TId extends Column
  ? GetColumnData<TId, "raw">
  : string | number;
