import { Effect, Schema } from "effect";
import { getTableColumns, type Column, type Table } from "drizzle-orm";
import { setActionAccess } from "../access";
import { HOOK_NAMES } from "../plugin-hooks";
import { refuseIgnored, refuseIgnoredIn, refuseInherited } from "../guard";
import type { AnySchema } from "../action";
import { actionMeta, type PluginRouteBinding } from "../action-meta";
import { inlineAuditOptions, isAuditTable } from "../audit";
import {
  claimSegment,
  copyControls,
  recordInstall,
  validatePath,
} from "../plugin";
import { getHostHooks } from "../plugin-hooks";
import { fieldOf, primaryColumn } from "../resource";
import { hasSensitive } from "../sensitive";
import type { AnyMiddleware, Needed, Supplied } from "../middleware";
import type { RateLimits } from "../rate-limit";
import type { Service } from "../service";
import { checkJsonSchema, columnSchema, idSchema, isSortable } from "./codec";
import { bulkOperations, operations } from "./perform";
import type {
  BulkOperation,
  CrudAPI,
  CrudAccess,
  CrudHooks,
  CrudOptions,
  CrudRateLimits,
  CrudRequirements,
  Fields,
  IdOf,
  Operation,
  Operations,
} from "./types";
import {
  MAX_WHERE_DEPTH,
  checkFilters,
  whereDepthExceeded,
  whereSchema,
} from "./where";

export type * from "./types";

const methods: Record<
  Operation | BulkOperation,
  { method: "GET" | "POST" | "PATCH" | "DELETE"; path: string }
> = {
  list: { method: "POST", path: "/query" },
  get: { method: "GET", path: "/:id" },
  create: { method: "POST", path: "/" },
  update: { method: "PATCH", path: "/:id" },
  delete: { method: "DELETE", path: "/:id" },
  findOne: { method: "POST", path: "/find-one" },
  count: { method: "POST", path: "/count" },
  exists: { method: "POST", path: "/exists" },
  bulkCreate: { method: "POST", path: "/bulk-create" },
  bulkUpdate: { method: "POST", path: "/bulk-update" },
  bulkDelete: { method: "POST", path: "/bulk-delete" },
};

const CRUD_PLUGIN = "@brickkit/core/crud";

/** The limits each operation of a resource carries: the one `rateLimit` for all, or the map's entry for each. */
function rateLimitsByOperation(
  resource: string,
  rateLimit: CrudRateLimits | undefined,
): Partial<Record<Operation | BulkOperation, RateLimits>> {
  if (rateLimit === undefined) return {};
  if (Array.isArray(rateLimit) || "per" in rateLimit)
    return Object.fromEntries(
      Object.keys(methods).map((operation) => [operation, rateLimit]),
    );
  if (!Object.keys(rateLimit).length)
    throw new Error(
      `CRUD resource '${resource}': rateLimit names no operation, so it would limit nothing`,
    );
  for (const key of Object.keys(rateLimit))
    if (!(key in methods))
      throw new Error(
        `CRUD resource '${resource}': rateLimit names an unknown operation '${key}'`,
      );
  return rateLimit as Partial<Record<Operation | BulkOperation, RateLimits>>;
}

const writes = new Set<Operation | BulkOperation>([
  "create",
  "update",
  "delete",
  "bulkCreate",
  "bulkUpdate",
  "bulkDelete",
]);
const literals = (keys: string[]): AnySchema =>
  keys.length ? Schema.Literals(keys) : Schema.Never;
const optional = (schema: AnySchema): AnySchema => Schema.optional(schema);
const struct = (fields: Record<string, AnySchema>): AnySchema =>
  Schema.Struct(fields as Schema.Struct.Fields) as unknown as AnySchema;
/** `Schema.Struct({})` accepts any value but null and undefined, even when extra keys are errors. */
const noFields = Schema.Record(
  Schema.String,
  Schema.Never.annotate({ message: "Unexpected property" }),
) as AnySchema;

/**
 * Give a table its CRUD actions on a service: `list`, `get`, `create`,
 * `update`, `delete`, `findOne`, `count` and `exists`, with validated input and
 * output, filters and sorting, paging, and access rules. The actions are named
 * `<name>.<operation>` and routed under `/<service>/<name>`:
 * `POST /query`, `GET /:id`, `POST /`, `PATCH /:id`, `DELETE /:id`,
 * `POST /find-one`, `/count` and `/exists`, and `POST /bulk-create`,
 * `/bulk-update` and `/bulk-delete` when `operations` turns them on.
 *
 * It denies by default: `access` is required. A column is hidden from reads,
 * writes and filters until its `fields` entry allows it.
 *
 * @param service - A service with a database.
 * @param options - `fields` (per column: `read`, `create`, `update`, `filter`
 * operators, `sort`, and `schema`, `scrub` and `resolve`), `access` (`"public"`,
 * or `{ guard, scope }`), `operations` to switch some off, `hooks` around
 * writes, and `defaultLimit`, `maxLimit` and `maxBatchSize`.
 * @returns The actions, which run in-process with `action.run`.
 * @throws When a field is unknown, a filter does not fit its column, or the
 * resource has no id column.
 * @example
 * export const page = crud(pages, {
 *   name: "page",
 *   table: tables.pages,
 *   access: "public",
 *   fields: {
 *     id: { read: true, filter: ["eq", "in"] },
 *     title: { read: true, create: true, update: true, sort: true },
 *   },
 * });
 * const created = yield* page.create.run({ title: "Hello" });
 */
export function crud<
  TCtx extends { db: any },
  TReq,
  TMiddleware extends readonly AnyMiddleware[],
  T extends Table,
  const F extends Fields<TCtx>,
  // No defaults on these two: one would stand in for the constraint that types the callbacks.
  A extends CrudAccess<F, TCtx>,
  H extends CrudHooks<TCtx, T, F, TId>,
  const O extends Operations = {},
  TId extends Column | undefined = undefined,
>(
  service: Service<string, TCtx, TReq, any, TMiddleware, any, any>,
  options: CrudOptions<T, TCtx, F, O, A, H, TId>,
): CrudAPI<
  T,
  F,
  O,
  IdOf<TId>,
  | TReq
  | Supplied<TMiddleware>
  | Needed<TMiddleware>
  | CrudRequirements<F, A, H>,
  H
> {
  const { name, table, access } = options;
  if (!name || name.includes("/") || name.includes("."))
    throw new Error(`Invalid resource name '${name}'`);
  const owner = `CRUD resource '${name}' in service '${service.name}'`;
  refuseIgnored("crud", owner, options);
  if (access && access !== "public") {
    refuseIgnored("crudAccess", `${owner}, in \`access\``, access);
    // One guard decides for every operation. Own keys only: a class may have a `get` method.
    for (const operation of Object.keys(methods))
      if (
        Object.hasOwn(access, operation) &&
        (access as Record<string, unknown>)[operation] != null
      )
        throw new Error(
          `${owner}, in \`access\`: \`${operation}\` would be ignored here. \`access\` has one \`guard\` for all operations: refuse the caller there when \`operation\` is "${operation}". To close it to everyone, write operations: { ${operation}: false } beside \`access\`.`,
        );
  }
  for (const map of ["operations", "hooks", "routes"] as const)
    if (options[map])
      refuseIgnored("crudOperation", `${owner}, in \`${map}\``, options[map]);
  refuseIgnoredIn(
    "crudOperation",
    `${owner}, in \`operations\`, operation`,
    options.operations || {},
  );
  refuseInherited(`${owner}, in \`hooks\``, options.hooks ?? {}, HOOK_NAMES);
  for (const [key, policy] of Object.entries(options.fields))
    refuseIgnored("crudField", `${owner}, field '${key}'`, policy);
  if (options.operations === false) return {} as any;
  const columns: Record<string, Column> = getTableColumns(table);
  const idColumn: Column | undefined = options.id ?? primaryColumn(table);
  const idField = idColumn && fieldOf(table, idColumn);
  if (!idColumn || !idField)
    throw new Error(
      `Resource '${name}' requires an id column belonging to its table`,
    );
  const fields: Fields = options.fields;
  const schemas: Record<string, AnySchema> = {};
  const readable = Object.keys(fields).filter(
    (key) => fields[key]!.read && !fields[key]!.resolve,
  );
  const includable = Object.keys(fields).filter((key) => fields[key]!.resolve);
  for (const [key, policy] of Object.entries(fields)) {
    if (policy.resolve) {
      if (
        !policy.read ||
        !policy.schema ||
        policy.create ||
        policy.update ||
        policy.sort ||
        policy.filter?.length
      )
        throw new Error(
          `Derived CRUD field '${key}' requires read/schema and cannot enable writes, filters or sorting`,
        );
      if (Object.hasOwn(columns, key))
        throw new Error(
          `Derived CRUD field '${key}' cannot replace a table column`,
        );
      schemas[key] = policy.schema;
      checkJsonSchema(policy.schema);
      continue;
    }
    if (!Object.hasOwn(columns, key))
      throw new Error(
        `Unknown CRUD field '${key}' on '${name}': the table has ${Object.keys(columns).join(", ")}. A field that is no column needs \`resolve\`.`,
      );
    const column = columns[key]!;
    schemas[key] = policy.schema ?? columnSchema(column);
    checkJsonSchema(schemas[key]);
    if (column === idColumn && policy.update)
      throw new Error("CRUD primary key cannot be updated");
    checkFilters(key, column, policy.filter ?? []);
    if (policy.sort && !isSortable(column))
      throw new Error(`Sorting is unsupported for '${key}'`);
    // Which filters match, or the order of the rows, would tell the value that `scrub` hides.
    if (policy.scrub && (policy.sort || policy.filter?.length))
      throw new Error(
        `CRUD field '${key}' on '${name}' in service '${service.name}' has \`scrub\` and cannot have \`${policy.sort ? "sort" : "filter"}\`; drop it`,
      );
  }
  // A Sensitive value never reaches a reader, so it cannot be read; and a filter
  // or a sort on it would tell it by guessing, whatever the output removes.
  for (const [key, policy] of Object.entries(fields)) {
    if (!hasSensitive(schemas[key])) continue;
    if (policy.resolve)
      throw new Error(
        `Derived CRUD field '${key}' on '${name}' in service '${service.name}' cannot be Sensitive: a derived field is always read`,
      );
    const option = policy.read
      ? "read: true"
      : policy.filter?.length
        ? "filter"
        : policy.sort
          ? "sort"
          : undefined;
    if (option)
      throw new Error(
        `CRUD field '${key}' on '${name}' in service '${service.name}' is Sensitive and cannot have \`${option}\`; drop it`,
      );
  }
  const defaultLimit = options.defaultLimit ?? 20;
  const maxLimit = options.maxLimit ?? 100;
  if (
    !Number.isInteger(defaultLimit) ||
    defaultLimit < 1 ||
    !Number.isInteger(maxLimit) ||
    maxLimit < defaultLimit
  )
    throw new Error("Invalid CRUD pagination limits");
  const maxBatchSize = options.maxBatchSize ?? 100;
  if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1)
    throw new Error("Invalid CRUD maxBatchSize");

  const batch = (item: AnySchema, unique = false): AnySchema =>
    Schema.Array(item).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(maxBatchSize),
      ...(unique ? [Schema.isUnique()] : []),
    );
  const where = whereSchema(name, fields, schemas);
  const selection = optional(
    Schema.Array(literals(readable)).check(
      Schema.isMinLength(1),
      Schema.isUnique(),
    ),
  );
  const includes = optional(
    Schema.Array(literals(includable)).check(Schema.isUnique()),
  );
  const queryProperties = {
    select: selection,
    include: includes,
    where: optional(where),
    orderBy: optional(
      Schema.Array(
        struct({
          field: literals(
            Object.keys(fields).filter((key) => fields[key]!.sort),
          ),
          direction: Schema.Literals(["asc", "desc"]),
        }),
      ).check(Schema.isMaxLength(20)),
    ),
    limit: optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxLimit })),
    ),
    offset: optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    includeTotal: optional(Schema.Boolean),
  };
  // The contract row (OpenAPI, generated client, MCP) requires every
  // readable column and leaves only `resolve` fields optional, while the
  // runtime check takes every field as optional, since `select` returns subsets.
  const rowOf = (loose: boolean) =>
    struct(
      Object.fromEntries(
        [...readable, ...includable].map((key) => {
          const schema =
            fields[key]!.schema ??
            (fields[key]!.scrub ? Schema.Unknown : schemas[key]!);
          return [
            key,
            loose || fields[key]!.resolve ? optional(schema) : schema,
          ];
        }),
      ),
    );
  const writeSchema = (kind: "create" | "update") => {
    const writable = Object.entries(fields).filter(
      ([, policy]) => policy[kind],
    );
    if (!writable.length) return noFields;
    return struct(
      Object.fromEntries(
        writable.map(([key]) => [
          key,
          kind === "update" ||
          columns[key]!.hasDefault ||
          !columns[key]!.notNull
            ? optional(schemas[key]!)
            : schemas[key]!,
        ]),
      ),
    );
  };
  const createSchema = writeSchema("create");
  const updateSchema = writeSchema("update");
  const pathId = idSchema(idColumn, true);
  const bodyId = idSchema(idColumn, false);
  const inputs: Record<Operation | BulkOperation, AnySchema> = {
    list: struct({
      ...queryProperties,
      // `null` starts keyset pagination; a `nextCursor` continues it.
      // No length limit, as for filter values: it holds the sort values of a row.
      cursor: optional(Schema.NullOr(Schema.String)),
    }),
    findOne: struct(queryProperties),
    get: struct({ id: pathId, select: selection, include: includes }),
    create: createSchema,
    update: struct({ id: pathId, data: updateSchema }),
    delete: struct({ id: pathId }),
    count: struct({ where: optional(where) }),
    exists: struct({ where: optional(where) }),
    bulkCreate: struct({ items: batch(createSchema) }),
    bulkUpdate: struct({
      items: batch(struct({ id: bodyId, data: updateSchema })),
    }),
    bulkDelete: struct({ ids: batch(bodyId, true) }),
  };
  const outputsFor = (
    rowSchema: AnySchema,
  ): Record<Operation | BulkOperation, AnySchema> => ({
    list: struct({
      items: Schema.Array(rowSchema),
      total: optional(Schema.Int),
      limit: Schema.Int,
      offset: Schema.Int,
      nextCursor: optional(Schema.NullOr(Schema.String)),
    }),
    findOne: Schema.NullOr(rowSchema),
    get: rowSchema,
    create: rowSchema,
    update: rowSchema,
    delete: struct({ success: Schema.Literal(true) }),
    count: struct({ count: Schema.Int }),
    exists: struct({ exists: Schema.Boolean }),
    bulkCreate: struct({ items: Schema.Array(rowSchema) }),
    bulkUpdate: struct({ items: Schema.Array(rowSchema) }),
    bulkDelete: struct({ count: Schema.Int }),
  });
  const outputs = outputsFor(rowOf(false));
  const runtimeOutputs = outputsFor(rowOf(true));

  // Plugin hooks, on the service too, are given a real resource.
  const resource =
    service.getResource(name) ??
    service.resource({ name, table, id: idColumn });
  const { perform, performBulk, guard } = operations({
    service,
    events: options.events !== false,
    access: access as "public" | CrudAccess,
    hooks: (options.hooks ?? {}) as CrudHooks,
    resource: { name, table, id: idColumn, idField },
    fields,
    columns,
    readable,
    defaultLimit,
    engine: service.database?.engine,
    hostHooks: () =>
      [resource, service].flatMap((host) => {
        const hooks = getHostHooks(host);
        return hooks ? [{ hooks, resource }] : [];
      }),
  });
  const controls = copyControls(
    options.routes,
    "crudRoute",
    `${owner}, in \`routes\`, operation`,
    Object.keys(methods),
  );
  // Every operation's segment, switched off or not, so turning one on cannot clash with a resource action.
  for (const { path } of Object.values(methods))
    if (/^\/[a-z-]+$/.test(path))
      claimSegment(service, resource, path.slice(1), CRUD_PLUGIN);
  const limits = rateLimitsByOperation(name, options.rateLimit);
  const api: Record<string, unknown> = {};
  const switches: Partial<Record<Operation | BulkOperation, boolean>> =
    options.operations || {};
  const enabled = (
    Object.keys(methods) as (Operation | BulkOperation)[]
  ).filter((operation) =>
    operation in bulkOperations
      ? switches[operation] === true
      : switches[operation] !== false,
  );
  // Nothing but Brick inserts into the audit table.
  if (isAuditTable(table) && enabled.some((operation) => writes.has(operation)))
    throw new Error(
      `CRUD resource '${name}' is over the audit table, so its writes would let callers forge or delete audit rows. Make it read-only: operations: { create: false, update: false, delete: false }`,
    );
  for (const operation of enabled) {
    const bulk = operation in bulkOperations;
    const { method, path } = methods[operation];
    const control = controls === false ? false : controls?.[operation];
    const mounted = (control && control.path) || path;
    validatePath(mounted);
    const scope = (control && control.scope) || "resource";
    const segment = mounted.split("/")[1];
    if (scope === "resource" && segment && !segment.startsWith(":"))
      claimSegment(service, resource, segment, CRUD_PLUGIN);
    const binding: PluginRouteBinding = {
      plugin: CRUD_PLUGIN,
      service: service.name,
      resource: name,
      path: mounted,
      method,
      scope,
      enabled: control !== false,
      clientPath: [service.name, name, operation],
    };
    const action = service.action({
      name: `${name}.${operation}`,
      method,
      input: inputs[operation],
      output: outputs[operation],
      runtimeOutput: runtimeOutputs[operation],
      // A CRUD input closes every object: `where`, `data` and the filters inside them.
      strict: "deep",
      // A query is not a change, so it leaves no audit row; a write names its resource and record.
      audit: writes.has(operation)
        ? inlineAuditOptions({ resource: name })
        : false,
      ...(limits[operation] && { rateLimit: limits[operation] }),
      // Rejects an over-nested `where` before decoding recurses into it.
      checkInput: (input: unknown) =>
        whereDepthExceeded(input)
          ? [
              {
                path: "where",
                message: `Filter nesting exceeds ${MAX_WHERE_DEPTH} levels`,
              },
            ]
          : undefined,
      // A batch guards each of its items as the single operation.
      ...(access === "public"
        ? { public: true }
        : {
            guard: ({ input, ctx }: any) =>
              bulk ? Effect.void : guard(operation as Operation, input, ctx),
          }),
      execute: ({ input, ctx }: any) =>
        bulk
          ? performBulk(operation as BulkOperation, input, ctx)
          : perform(operation as Operation, input, ctx),
    } as any);
    actionMeta(action).route = binding;
    // A create never runs row-scoped (a non-empty create scope is refused), so it reports authorized rather than scoped.
    const hasScope =
      typeof access === "object" &&
      typeof access.scope === "function" &&
      operation !== "create" &&
      operation !== "bulkCreate";
    setActionAccess(action, {
      hasAuthorize: access !== "public",
      hasScope,
      policy:
        access === "public" ? "public" : hasScope ? "scoped" : "authorized",
    });
    api[operation] = action;
  }
  if (controls)
    for (const key of Object.keys(controls))
      if (!Object.hasOwn(api, key))
        throw new Error(
          `Plugin '${CRUD_PLUGIN}' has an override for an unknown route`,
        );
  recordInstall(service, resource, CRUD_PLUGIN);
  return api as any;
}
